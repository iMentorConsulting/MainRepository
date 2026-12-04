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
from datetime import date, datetime, timedelta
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
            "score": l.score,
            "agent": ((l.assigned_agent.full_name if getattr(l, "assigned_agent", None) else None) or l.assigned_name),
            "afm": l.afm,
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
        if direction != "out" and res["leads"]:
            # a client who just phoned us is engaged → pauses automatic messages/follow-ups
            db.query(CMLead).filter(CMLead.id.in_([l["id"] for l in res["leads"]])) \
              .update({"last_inbound_at": datetime.utcnow()}, synchronize_session=False)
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


# ── client call history + notes (CM UI) ──────────────────────────────────────

OUTCOMES = ["interested", "docs", "meeting", "no_answer", "thinking", "not_interested"]


def _client_scope(db: Session, lead: Optional[CMLead] = None, case: Optional[CMCase] = None):
    """Everything that belongs to the same client: phone keys, lead ids, case ids."""
    keys, afms = set(), set()
    lead_ids, case_ids = set(), set()
    if lead:
        from inbox import client_leads
        for l in client_leads(db, lead):
            lead_ids.add(l.id)
            for ph in (l.phone, l.phone2):
                if _last10(ph):
                    keys.add(_last10(ph))
            if l.afm:
                afms.add(l.afm)
    if case:
        case_ids.add(case.id)
        if _last10(case.phone):
            keys.add(_last10(case.phone))
        if case.afm:
            afms.add(case.afm)
        conds = []
        if keys:
            conds += [_pn(CMLead.phone).in_(keys), _pn(CMLead.phone2).in_(keys)]
        if afms:
            conds.append(CMLead.afm.in_(afms))
        if conds:
            for l in db.query(CMLead).filter(or_(*conds)).limit(30).all():
                lead_ids.add(l.id)
    # cases of the same client
    cconds = []
    if keys:
        cconds.append(_pn(CMCase.phone).in_(keys))
    if afms:
        cconds.append(CMCase.afm.in_(afms))
    if cconds:
        for c in db.query(CMCase).filter(or_(*cconds)).limit(30).all():
            case_ids.add(c.id)
    return keys, lead_ids, case_ids


def _event_dict(e: CMCallEvent, names: dict, me: int) -> dict:
    return {
        "id": e.id, "at": e.created_at.isoformat() + "Z", "number": e.number, "direction": e.direction or "in",
        "source": e.source, "matched": e.matched, "lead_id": e.lead_id, "case_id": e.case_id,
        "answered": e.answered, "duration_sec": e.duration_sec,
        "outcome": e.outcome, "note": e.note or "", "noted_by": e.noted_by,
        "noted_at": e.noted_at.isoformat() + "Z" if e.noted_at else None,
        "next_action_date": e.next_action_date.isoformat() if e.next_action_date else None,
        "handled_by": names.get(e.user_id), "mine": e.user_id == me,
    }


def _history(db: Session, keys, lead_ids, case_ids, me: int) -> list:
    conds = []
    if keys:
        conds.append(CMCallEvent.number10.in_(keys))
    if lead_ids:
        conds.append(CMCallEvent.lead_id.in_(lead_ids))
    if case_ids:
        conds.append(CMCallEvent.case_id.in_(case_ids))
    if not conds:
        return []
    rows = db.query(CMCallEvent).filter(or_(*conds)).order_by(CMCallEvent.created_at.desc()).limit(200).all()
    uids = {r.user_id for r in rows if r.user_id}
    names = {u.id: u.full_name for u in db.query(CMUser).filter(CMUser.id.in_(uids)).all()} if uids else {}
    # the office line rings on several PCs at once → one logged row per consultant.
    # Merge rows of the same number+direction within 3 minutes into ONE call.
    groups = []
    for r in rows:  # newest first
        for g in groups:
            if (g[0].number10 == r.number10 and (g[0].direction or "in") == (r.direction or "in")
                    and r.source == g[0].source and abs((g[-1].created_at - r.created_at).total_seconds()) <= 180):
                g.append(r)
                break
        else:
            groups.append([r])
    out = []
    for g in groups:
        rep = next((x for x in g if (x.note or "").strip()), None) or next((x for x in g if x.answered), None) or g[-1]
        d = _event_dict(rep, names, me)
        d["ring_users"] = sorted({names.get(x.user_id) for x in g if names.get(x.user_id)})
        d["merged_ids"] = [x.id for x in g if x.id != rep.id]
        if len(g) > 1:
            d["handled_by"] = None
        out.append(d)
    return out


@router.get("/for-lead/{lead_id}")
def calls_for_lead(lead_id: int, current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    lead = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not lead:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκε")
    keys, lids, cids = _client_scope(db, lead=lead)
    return {"calls": _history(db, keys, lids, cids, current_user.id)}


@router.get("/for-case/{case_id}")
def calls_for_case(case_id: int, current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    case = db.query(CMCase).filter(CMCase.id == case_id).first()
    if not case:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκε")
    keys, lids, cids = _client_scope(db, case=case)
    return {"calls": _history(db, keys, lids, cids, current_user.id)}


class NoteIn(BaseModel):
    note: Optional[str] = None
    outcome: Optional[str] = None
    next_action_date: Optional[str] = None     # YYYY-MM-DD or "" to clear


def _apply_note(db: Session, e: CMCallEvent, body: NoteIn, user: CMUser) -> None:
    first_note = not (e.note or "").strip()
    if body.note is not None:
        e.note = body.note.strip()[:4000] or None
    if body.outcome is not None:
        if body.outcome and body.outcome not in OUTCOMES:
            raise HTTPException(status_code=400, detail="Μη έγκυρο αποτέλεσμα")
        e.outcome = body.outcome or None
    if body.next_action_date is not None:
        try:
            e.next_action_date = date.fromisoformat(body.next_action_date) if body.next_action_date else None
        except ValueError:
            raise HTTPException(status_code=400, detail="Μη έγκυρη ημερομηνία")
        if e.next_action_date and e.lead_id:
            lead = db.query(CMLead).filter(CMLead.id == e.lead_id).first()
            if lead:
                lead.next_call_date = e.next_action_date
    e.noted_by, e.noted_at = user.full_name, datetime.utcnow()
    if first_note and e.note and e.lead_id:
        d = "Εισερχόμενη" if (e.direction or "in") == "in" else "Εξερχόμενη"
        db.add(CMLeadComment(lead_id=e.lead_id, author_name=user.full_name,
                             content=f"📞 {d} κλήση: {e.note}"[:1000]))


@router.put("/event/{event_id}")
def update_event(event_id: int, body: NoteIn, current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    e = db.query(CMCallEvent).filter(CMCallEvent.id == event_id).first()
    if not e:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκε")
    _apply_note(db, e, body, current_user)
    db.commit()
    return {"ok": True}


class ManualIn(NoteIn):
    lead_id: Optional[int] = None
    case_id: Optional[int] = None
    direction: Optional[str] = "in"


@router.post("/manual")
def manual_call(body: ManualIn, current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    """A call that did not pass through the softphone script (mobile, etc.) — logged by hand."""
    number = ""
    lead = case = None
    if body.lead_id:
        lead = db.query(CMLead).filter(CMLead.id == body.lead_id).first()
        number = (lead.phone if lead else "") or ""
    if body.case_id:
        case = db.query(CMCase).filter(CMCase.id == body.case_id).first()
        number = number or ((case.phone if case else "") or "")
    if not lead and not case:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκε")
    e = CMCallEvent(user_id=current_user.id, number=number or "—", number10=_last10(number),
                    direction="out" if body.direction == "out" else "in", source="manual",
                    matched="case" if case else "lead", case_id=case.id if case else None,
                    lead_id=lead.id if lead else None)
    db.add(e)
    db.flush()
    _apply_note(db, e, body, current_user)
    db.commit()
    return {"ok": True, "id": e.id}
