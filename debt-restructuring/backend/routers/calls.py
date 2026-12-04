"""Incoming-call recognition for the softphone (PhonerLite) pop-up script.

A small AutoHotkey script on each consultant's PC posts the ringing number here with a personal key and gets
back, in one fast round trip, who the caller is: cases (paying clients) first, then leads, with ready links.
Every ring is logged as a call event.

Rules: the last 10 digits are compared; a DEAL lead is dropped when the client has a case (go straight to the
case); unknown numbers can be turned into a lead with one call.
"""
import hmac
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel
from sqlalchemy import or_
from sqlalchemy.orm import Session

from auth_utils import get_current_user
from database import get_db
from models import AppConfig, CallEvent, Case, Lead, phone_last10

router = APIRouter(prefix="/calls", tags=["calls"])

KEY_PREFIX = "call_key_"
EMPLOYEES = ["STELLA", "VALLIA", "SOFIA", "HARIS"]
ATHENS = ZoneInfo("Europe/Athens")


def _front() -> str:
    return os.getenv("FRONTEND_URL", "https://portal.i-mentor.gr").rstrip("/")


def _employee_from_key(db: Session, key: Optional[str]) -> str:
    key = (key or "").strip()
    if len(key) < 20:
        raise HTTPException(status_code=401, detail="Μη έγκυρο κλειδί")
    for row in db.query(AppConfig).filter(AppConfig.key.like(KEY_PREFIX + "%")).all():
        if row.value and hmac.compare_digest(row.value, key):
            return row.key[len(KEY_PREFIX):]
    raise HTTPException(status_code=401, detail="Μη έγκυρο κλειδί")


def _clean(v) -> str:
    return re.sub(r"[\t\r\n]+", " ", str(v or "")).strip()


def lookup(db: Session, number: str) -> dict:
    """Who is this number?  -> {number, key, cases:[...], leads:[...], primary}"""
    key = phone_last10(number)
    out = {"number": number, "key": key, "cases": [], "leads": [], "primary": None}
    if not key:
        return out

    leads = (db.query(Lead).filter(or_(Lead.phone10 == key, Lead.phone2_10 == key))
             .order_by(Lead.id.desc()).limit(10).all())
    linked = {l.linked_case_id for l in leads if l.linked_case_id}
    conds = [Case.client_phone10 == key]
    if linked:
        conds.append(Case.id.in_(linked))
    cases = db.query(Case).filter(or_(*conds)).order_by(Case.updated_at.desc()).limit(6).all()

    if cases:                       # paying client -> a DEAL lead is just the same person, skip it
        leads = [l for l in leads if (l.status or "").upper() != "DEAL"]

    front = _front()
    for c in cases:
        out["cases"].append({
            "type": "case", "id": c.id, "name": c.client_name or "", "program": c.service_type or "",
            "status": c.contact_stage or c.status or "", "agent": c.employee or "", "url": f"{front}/cases/{c.id}",
        })
    open_first = sorted(leads, key=lambda l: ((l.status or "").upper() in ("CANCEL", "DEAL"), -l.id))
    for l in open_first:
        out["leads"].append({
            "type": "lead", "id": l.id, "name": l.name or "", "program": l.service_type or "",
            "status": l.status or "", "agent": l.assigned_to or "",
            "url": f"{front}/leads?client={l.id}&open={l.id}&section=communication",
        })
    out["primary"] = (out["cases"] or out["leads"] or [None])[0]
    return out


def _process(db: Session, employee: str, number: str, direction: str = "in") -> dict:
    res = lookup(db, number)
    key = res["key"] or re.sub(r"\D", "", number)[-10:]
    # the script can fire twice for one ring -> log once per employee+number per 30 s
    recent = (db.query(CallEvent.id).filter(
        CallEvent.employee == employee, CallEvent.number10 == key,
        CallEvent.created_at >= datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(seconds=30)).first())
    if not recent:
        pr = res["primary"]
        db.add(CallEvent(
            employee=employee, number=number[:60], number10=key, direction="out" if direction == "out" else "in",
            source="softphone", matched=(pr["type"] if pr else "none"),
            case_id=pr["id"] if pr and pr["type"] == "case" else None,
            lead_id=(res["leads"][0]["id"] if res["leads"] else None)))
        db.commit()
    res["user"] = employee
    return res


class Incoming(BaseModel):
    number: str
    direction: Optional[str] = "in"


@router.post("/incoming")
def incoming(body: Incoming, x_call_key: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    """JSON variant. Called by the softphone script the moment a call rings."""
    return _process(db, _employee_from_key(db, x_call_key), body.number, body.direction or "in")


@router.post("/incoming-text", response_class=PlainTextResponse)
def incoming_text(number: str, x_call_key: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    """Plain text for AutoHotkey. First line OK; then one line per match:
    kind<TAB>id<TAB>name<TAB>program<TAB>status<TAB>agent<TAB>url   (cases first). No match -> only 'OK'."""
    res = _process(db, _employee_from_key(db, x_call_key), number)
    lines = ["OK"]
    for it in res["cases"] + res["leads"]:
        lines.append("\t".join([it["type"], str(it["id"]), _clean(it["name"]), _clean(it.get("program")),
                                _clean(it.get("status")), _clean(it.get("agent")), it["url"]]))
    return "\n".join(lines)


class CreateLead(BaseModel):
    number: str
    name: Optional[str] = None


def _create_lead(db: Session, employee: str, number: str, name: Optional[str]) -> dict:
    key = phone_last10(number)
    if not key:
        raise HTTPException(status_code=400, detail="Μη έγκυρος αριθμός")
    existing = lookup(db, number)
    if existing["leads"] or existing["cases"]:
        return {"created": False, "url": (existing["primary"] or {}).get("url")}
    today = datetime.now(ATHENS)
    lead = Lead(
        name=(name or "").strip() or f"Εισερχόμενη κλήση {key}", phone=key, status="CALL", status_raw="CALL",
        assigned_to=employee, referrer="Εισερχόμενη κλήση", date=today.strftime("%d/%m/%Y"),
        extra_fields={}, app_comments=[{
            "text": f"📞 Δημιουργήθηκε από εισερχόμενη κλήση ({number}) — {employee}.",
            "author": "system", "at": today.replace(tzinfo=None).isoformat()}],
        created_at=today.replace(tzinfo=None), updated_at=today.replace(tzinfo=None))
    db.add(lead)
    db.commit()
    db.refresh(lead)
    try:
        import inbox
        inbox.invalidate_index()
    except Exception:
        pass
    return {"created": True, "lead_id": lead.id,
            "url": f"{_front()}/leads?client={lead.id}&open={lead.id}&section=communication"}


@router.post("/create-lead")
def create_lead(body: CreateLead, x_call_key: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    """Unknown caller -> new lead with this phone, assigned to the person who took the call."""
    return _create_lead(db, _employee_from_key(db, x_call_key), body.number, body.name)


@router.post("/create-lead-text", response_class=PlainTextResponse)
def create_lead_text(number: str, x_call_key: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    return _create_lead(db, _employee_from_key(db, x_call_key), number, None).get("url") or ""


# ── authenticated (app UI) ──────────────────────────────────────────────────────────────

def _public_base(request: Request) -> str:
    env = os.getenv("PUBLIC_API_BASE_URL", "").strip().rstrip("/")
    if env:
        return env
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or ""
    scheme = "http" if host.startswith(("localhost", "127.")) else "https"
    return f"{scheme}://{host}"


def _key_for(db: Session, employee: str, regenerate: bool = False) -> str:
    row = db.get(AppConfig, KEY_PREFIX + employee.upper())
    if row is None:
        row = AppConfig(key=KEY_PREFIX + employee.upper(), value="")
        db.add(row)
    if regenerate or not row.value:
        row.value = secrets.token_urlsafe(24)
        db.commit()
    return row.value


@router.get("/my-key")
def my_key(request: Request, employee: str = Depends(get_current_user), db: Session = Depends(get_db)):
    base = _public_base(request)
    return {"key": _key_for(db, employee), "base": base, "path": "/calls", "endpoint": f"{base}/calls/incoming-text"}


@router.post("/my-key/regenerate")
def regenerate_key(request: Request, employee: str = Depends(get_current_user), db: Session = Depends(get_db)):
    base = _public_base(request)
    return {"key": _key_for(db, employee, regenerate=True), "base": base, "path": "/calls",
            "endpoint": f"{base}/calls/incoming-text"}


@router.get("/lookup")
def lookup_ui(number: str, employee: str = Depends(get_current_user), db: Session = Depends(get_db)):
    """Same recognition for the app (test box)."""
    return lookup(db, number)


@router.get("/recent")
def recent(limit: int = 30, employee: str = Depends(get_current_user), db: Session = Depends(get_db)):
    q = db.query(CallEvent)
    if (employee or "").upper() != "HARIS":
        q = q.filter(CallEvent.employee == employee.upper())
    rows = q.order_by(CallEvent.created_at.desc()).limit(min(limit, 100)).all()
    return [{"id": r.id, "number": r.number, "employee": r.employee, "matched": r.matched, "lead_id": r.lead_id,
             "case_id": r.case_id, "direction": r.direction, "at": r.created_at.isoformat() + "Z"} for r in rows]
