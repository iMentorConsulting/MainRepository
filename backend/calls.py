"""Incoming-call recognition for the softphone pop-up script.

The softphone (PhonerLite) window title gives the caller's number; a tiny script on each consultant's PC
posts it here with a personal key and gets back — in one fast round trip — who the caller is:
paying client (case) first, then leads, with ready-made links.  Every ring is logged as a call event
(later enriched from the hourly calls sheet).

Rules: a DEAL lead is dropped when the client has a case (go straight to the case); the case always
has priority; unknown numbers can be turned into a lead with one call."""
import os
import re
import secrets
from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from auth_cases import get_current_user
from database import get_db
from models_cases import CMCallEvent, CMCase, CMLead, CMLeadComment, CMUser

router = APIRouter(prefix="/api/cm/calls", tags=["calls"])


def _last10(p) -> str:
    d = re.sub(r"\D", "", str(p or ""))
    return d[-10:] if len(d) >= 10 else ""


def _base() -> str:
    return os.getenv("SELF_PUBLIC_BASE_URL", "https://consult.i-mentor.gr").rstrip("/")


def _user_from_key(db: Session, key: Optional[str]) -> CMUser:
    key = (key or "").strip()
    if len(key) < 20:
        raise HTTPException(status_code=401, detail="Μη έγκυρο κλειδί")
    u = db.query(CMUser).filter(CMUser.call_api_key == key, CMUser.is_active.is_(True)).first()
    if not u:
        raise HTTPException(status_code=401, detail="Μη έγκυρο κλειδί")
    return u


def _pn(col):
    return func.right(func.regexp_replace(func.coalesce(col, ""), r"\D", "", "g"), 10)


def lookup(db: Session, number: str) -> dict:
    """Who is this number?  → {number, matches:[...], primary, has_case}"""
    key = _last10(number)
    out = {"number": number, "key": key, "cases": [], "leads": [], "primary": None}
    if not key:
        return out

    leads = (db.query(CMLead).filter(or_(_pn(CMLead.phone) == key, _pn(CMLead.phone2) == key))
             .order_by(CMLead.created_at.desc()).limit(10).all())
    afms = {l.afm for l in leads if l.afm}
    conds = [_pn(CMCase.phone) == key]
    if afms:
        conds.append(CMCase.afm.in_(afms))
    cases = db.query(CMCase).filter(or_(*conds)).order_by(CMCase.updated_at.desc()).limit(6).all()

    if cases:  # paying client → a DEAL lead is just the same person, skip it
        leads = [l for l in leads if l.status != "DEAL"]

    base = _base()
    for c in cases:
        out["cases"].append({
            "type": "case", "id": c.id, "name": c.client_name, "program": c.program_category,
            "service": c.service_type, "status": c.status, "afm": c.afm,
            "agent": c.assigned_agent.full_name if getattr(c, "assigned_agent", None) else None,
            "url": f"{base}/cases/{c.id}",
        })
    open_first = sorted(leads, key=lambda l: (l.status in ("CANCEL", "DEAL"), -(l.created_at.timestamp() if l.created_at else 0)))
    for l in open_first:
        out["leads"].append({
            "type": "lead", "id": l.id, "name": l.name, "program": l.program, "status": l.status,
            "score": l.score, "agent": l.assigned_name, "afm": l.afm,
            "url": f"{base}/leads?open={l.id}",
        })
    out["primary"] = (out["cases"] or out["leads"] or [None])[0]
    return out


class Incoming(BaseModel):
    number: str
    direction: Optional[str] = "in"


def _process(db: Session, user: CMUser, number: str, direction: str = "in") -> dict:
    res = lookup(db, number)
    key = res["key"] or re.sub(r"\D", "", number)[-10:]
    # AHK may fire twice for one ring → log once per user+number per 30 s
    recent = (db.query(CMCallEvent.id)
              .filter(CMCallEvent.user_id == user.id, CMCallEvent.number10 == key,
                      CMCallEvent.created_at >= datetime.utcnow() - timedelta(seconds=30)).first())
    if not recent:
        pr = res["primary"]
        db.add(CMCallEvent(
            user_id=user.id, number=number[:60], number10=key, direction="out" if direction == "out" else "in",
            source="softphone", matched=(pr["type"] if pr else "none"),
            case_id=pr["id"] if pr and pr["type"] == "case" else None,
            lead_id=(res["leads"][0]["id"] if res["leads"] else None)))
        db.commit()
    res["user"] = user.full_name
    return res


@router.post("/incoming")
def incoming(body: Incoming, x_call_key: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    """Called by the softphone script the moment a call rings.  Returns the match immediately."""
    user = _user_from_key(db, x_call_key)
    return _process(db, user, body.number, body.direction or "in")


def _clean(v) -> str:
    return re.sub(r"[\t\r\n]+", " ", str(v or "")).strip()


@router.post("/incoming-text", response_class=PlainTextResponse)
def incoming_text(number: str, x_call_key: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    """Same as /incoming but as plain text for AutoHotkey (no JSON parsing needed).
    First line OK; then one line per match: kind<TAB>id<TAB>name<TAB>program<TAB>status<TAB>agent<TAB>url
    (cases first).  No matches → only the first line."""
    user = _user_from_key(db, x_call_key)
    res = _process(db, user, number)
    lines = ["OK"]
    for it in res["cases"] + res["leads"]:
        lines.append("\t".join([it["type"], str(it["id"]), _clean(it["name"]), _clean(it.get("program")),
                                _clean(it.get("status")), _clean(it.get("agent")), it["url"]]))
    return "\n".join(lines)


class CreateLead(BaseModel):
    number: str
    name: Optional[str] = None


@router.post("/create-lead")
def create_lead(body: CreateLead, x_call_key: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    """Unknown caller → new lead with this phone, assigned to the person who took the call."""
    user = _user_from_key(db, x_call_key)
    key = _last10(body.number)
    if not key:
        raise HTTPException(status_code=400, detail="Μη έγκυρος αριθμός")
    existing = lookup(db, body.number)
    if existing["leads"] or existing["cases"]:
        return {"created": False, "url": (existing["primary"] or {}).get("url")}
    lead = CMLead(name=(body.name or "").strip() or f"Εισερχόμενη κλήση {key}", phone=key,
                  status="NEW LEAD", source="Εισερχόμενη κλήση",
                  assigned_agent_id=user.id, assigned_name=user.full_name,
                  next_call_date=datetime.utcnow().date())
    db.add(lead)
    db.flush()
    db.add(CMLeadComment(lead_id=lead.id, author_name="Κλήσεις",
                         content=f"Δημιουργήθηκε από εισερχόμενη κλήση ({body.number}) — {user.full_name}."))
    db.commit()
    return {"created": True, "lead_id": lead.id, "url": f"{_base()}/leads?open={lead.id}"}


@router.post("/create-lead-text", response_class=PlainTextResponse)
def create_lead_text(number: str, x_call_key: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    r = create_lead(CreateLead(number=number), x_call_key, db)
    return r.get("url") or ""


# ── authenticated (CM UI) ────────────────────────────────────────────────────

@router.get("/my-key")
def my_key(current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    u = db.query(CMUser).filter(CMUser.id == current_user.id).first()
    if not u.call_api_key:
        u.call_api_key = secrets.token_urlsafe(24)
        db.commit()
    return {"key": u.call_api_key, "endpoint": f"{_base()}/api/cm/calls/incoming"}


@router.post("/my-key/regenerate")
def regenerate_key(current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    u = db.query(CMUser).filter(CMUser.id == current_user.id).first()
    u.call_api_key = secrets.token_urlsafe(24)
    db.commit()
    return {"key": u.call_api_key, "endpoint": f"{_base()}/api/cm/calls/incoming"}


@router.get("/lookup")
def lookup_ui(number: str, current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    """Same recognition for the CM UI (test box / banner)."""
    return lookup(db, number)


@router.get("/recent")
def recent(limit: int = 30, current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    q = db.query(CMCallEvent)
    if current_user.role != "admin":
        q = q.filter(CMCallEvent.user_id == current_user.id)
    rows = q.order_by(CMCallEvent.created_at.desc()).limit(min(limit, 100)).all()
    return [{"id": r.id, "number": r.number, "matched": r.matched, "lead_id": r.lead_id, "case_id": r.case_id,
             "direction": r.direction, "at": r.created_at.isoformat() + "Z"} for r in rows]
