"""Automatic message rules: "N minutes/hours/days after a lead is created, if it is still in one of
these statuses and belongs to one of these programs, send this HTML email and/or Viber".

Safety: a rule only touches leads created after it was activated (active_from), never sends later than
delay + max_overdue_days, at most once per lead, respects opt-out, optional send window and daily cap.
"""
import logging
import re
from datetime import datetime, timedelta
from typing import List, Optional

import html as _html
import pytz
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session

from auth_cases import get_current_user
from database import get_db
from followup import _in_window, unsubscribe_url
from followup_settings import get_settings as get_followup_settings
from models_cases import (CMAutoMessageLog, CMAutoMessageRule, CMLead, CMLeadComment,
                          CMLeadNotificationLog, CMUser, LEAD_STATUSES)

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/cm/auto-messages", tags=["auto-messages"])
ATHENS = pytz.timezone("Europe/Athens")
MAX_PER_RUN = 25
PROGRAMS = ["ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ", "ΕΣΠΑ", "ΔΥΠΑ", "ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ", "ΑΝΑΚΑΙΝΙΖΩ", "LEADER"]


# ── rendering ─────────────────────────────────────────────────────────────────

def _values(db: Session, lead: CMLead) -> dict:
    from routes.cm_leads_ermis import _greeting_name, _consultant_short
    name = (lead.name or "").strip()
    return {
        "name": _greeting_name(db, lead),
        "first_name": name.split()[0] if name.split() else "",
        "program": lead.program_title or lead.program or "",
        "consultant": (_consultant_short(lead.assigned_name) or "ένας σύμβουλός μας") if lead.assigned_name else "ένας σύμβουλός μας",
        "phone": "2810 363007",
        "afm": lead.afm or "",
    }


def _fill(template: str, values: dict, escape: bool) -> str:
    def rep(m):
        v = str(values.get(m.group(1).strip().lower(), ""))
        return _html.escape(v) if escape else v
    return re.sub(r"\{\{\s*([a-zA-Z_]+)\s*\}\}", rep, template or "")


def _clean_html(raw: str) -> str:
    raw = re.sub(r"(?is)<script.*?>.*?</script>", "", raw or "")
    raw = re.sub(r"(?i)\son\w+\s*=\s*(\"[^\"]*\"|'[^']*')", "", raw)      # inline event handlers
    return raw


def _wrap(body_html: str, lead: CMLead) -> str:
    unsub = unsubscribe_url(lead.id) if lead.id else "#"
    return f"""<html><body style="margin:0;background:#f3f4f6;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
<div style="max-width:600px;margin:0 auto;">
  <div style="background:#1e3a5f;padding:22px 24px;border-radius:10px 10px 0 0;text-align:center;">
    <a href="https://www.i-mentor.gr" target="_blank" style="display:block;text-decoration:none;border:0;"><img src="https://i-mentor.gr/wp-content/uploads/2026/06/logo-white-transparent.png" alt="i-Mentor Consulting" width="300" style="width:300px;max-width:90%;height:auto;display:block;margin:0 auto;border:0;" /></a>
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 10px 10px;padding:26px 24px;font-size:15px;line-height:1.6;">
    {body_html}
    <hr style="border:none;border-top:1px solid #eee;margin:22px 0 14px;">
    <p style="font-size:12px;color:#9ca3af;margin:0;text-align:center;line-height:1.6;">
      i-Mentor Consulting · <a href="https://www.i-mentor.gr" style="color:#6b7280;text-decoration:none;">www.i-mentor.gr</a> ·
      <a href="tel:+302810363007" style="color:#6b7280;text-decoration:none;">2810 363007</a><br>
      <a href="{unsub}" style="color:#9ca3af;">Δεν θέλω άλλες ενημερώσεις</a>
    </p>
  </div>
</div></body></html>"""


def render_email(db: Session, rule: CMAutoMessageRule, lead: CMLead):
    vals = _values(db, lead)
    subject = _fill(rule.email_subject or "i-Mentor Consulting", vals, escape=False)
    body = _fill(_clean_html(rule.email_html or ""), vals, escape=True)
    html = _wrap(body, lead) if rule.use_template else body
    if not rule.use_template:
        html += (f'<p style="font-size:11px;color:#9ca3af;text-align:center;"><a href="{unsubscribe_url(lead.id)}" '
                 f'style="color:#9ca3af;">Δεν θέλω άλλες ενημερώσεις</a></p>') if lead.id else ""
    return subject, html


def render_viber(db: Session, rule: CMAutoMessageRule, lead: CMLead) -> str:
    text = _fill(rule.viber_text or "", _values(db, lead), escape=False).strip()
    if lead.id:
        text += f"\n\nΔεν θέλετε ενημερώσεις; {unsubscribe_url(lead.id)}"
    return text[:1000]


# ── planned send time ─────────────────────────────────────────────────────────

def _planned_time(settings: dict, due_utc: datetime, respect_window: bool) -> datetime:
    """When a message that becomes due at `due_utc` will actually go out (UTC, naive)."""
    if not respect_window:
        return due_utc
    start, end = int(settings["window_start"]), int(settings["window_end"])
    t = pytz.utc.localize(due_utc).astimezone(ATHENS)
    for _ in range(10):
        if t.weekday() == 6 or t.hour < start:
            t = t.replace(hour=start, minute=0, second=0, microsecond=0)
            if t.weekday() == 6:
                t = (t + timedelta(days=1)).replace(hour=start, minute=0)
        elif t.hour >= end:
            t = (t + timedelta(days=1)).replace(hour=start, minute=0, second=0, microsecond=0)
        else:
            break
    return t.astimezone(pytz.utc).replace(tzinfo=None)


# ── engine ────────────────────────────────────────────────────────────────────

def _sent_today(db: Session, rule_id: int) -> int:
    start = ATHENS.localize(datetime.now(ATHENS).replace(tzinfo=None, hour=0, minute=0, second=0, microsecond=0))
    start_utc = start.astimezone(pytz.utc).replace(tzinfo=None)
    return (db.query(func.count(CMAutoMessageLog.id))
            .filter(CMAutoMessageLog.rule_id == rule_id, CMAutoMessageLog.done.is_(True),
                    CMAutoMessageLog.sent_at >= start_utc).scalar() or 0)


def _due_query(db: Session, rule: CMAutoMessageRule, now: datetime):
    delay = timedelta(minutes=int(rule.delay_minutes or 0))
    oldest = now - delay - timedelta(days=int(rule.max_overdue_days or 3))
    if rule.active_from and rule.active_from > oldest:
        oldest = rule.active_from
    done = (db.query(CMAutoMessageLog.id)
            .filter(CMAutoMessageLog.rule_id == rule.id, CMAutoMessageLog.lead_id == CMLead.id,
                    CMAutoMessageLog.done.is_(True)).exists())
    q = db.query(CMLead).filter(
        CMLead.created_at <= now - delay, CMLead.created_at >= oldest,
        CMLead.status.in_(rule.statuses or ["NEW LEAD"]),
        CMLead.do_not_contact.isnot(True), ~done)
    if rule.created_before:
        q = q.filter(CMLead.created_at < rule.created_before)
    if rule.programs:
        q = q.filter(CMLead.program.in_(rule.programs))
    if rule.stop_on_reply:
        q = q.filter(CMLead.last_inbound_at.is_(None))
    if rule.channel == "email":
        q = q.filter(CMLead.email.isnot(None), CMLead.email != "")
    elif rule.channel == "viber":
        q = q.filter(CMLead.phone.isnot(None), CMLead.phone != "")
    else:
        q = q.filter(or_(and_(CMLead.email.isnot(None), CMLead.email != ""),
                         and_(CMLead.phone.isnot(None), CMLead.phone != "")))
    return q


def _same_client_already_done(db: Session, rule: CMAutoMessageRule, lead: CMLead) -> bool:
    """The client (same phone / email / ΑΦΜ) already got this rule through another of their leads."""
    from inbox import client_conditions
    conds = client_conditions(lead)
    if not conds:
        return False
    sibling_ids = [i for (i,) in db.query(CMLead.id).filter(or_(*conds), CMLead.id != lead.id).all()]
    if not sibling_ids:
        return False
    return db.query(CMAutoMessageLog.id).filter(
        CMAutoMessageLog.rule_id == rule.id, CMAutoMessageLog.lead_id.in_(sibling_ids),
        CMAutoMessageLog.done.is_(True), or_(CMAutoMessageLog.sent_email.is_(True), CMAutoMessageLog.sent_viber.is_(True))).first() is not None


def _send_for_lead(db: Session, rule: CMAutoMessageRule, lead: CMLead) -> None:
    from routes.cm_notifications import _send_email, _send_viber
    if _same_client_already_done(db, rule, lead):
        lg0 = CMAutoMessageLog(rule_id=rule.id, lead_id=lead.id, attempts=0, done=True, status="skipped",
                               error="Ο ίδιος πελάτης το έλαβε ήδη από άλλο lead", sent_at=datetime.utcnow())
        db.add(lg0)
        db.commit()
        return
    lg = (db.query(CMAutoMessageLog).filter(CMAutoMessageLog.rule_id == rule.id, CMAutoMessageLog.lead_id == lead.id).first())
    if lg is None:
        lg = CMAutoMessageLog(rule_id=rule.id, lead_id=lead.id, attempts=0)
        db.add(lg)
        db.flush()
    lg.attempts = (lg.attempts or 0) + 1
    want_email = rule.channel in ("email", "both") and bool((lead.email or "").strip())
    want_viber = rule.channel in ("viber", "both") and bool((lead.phone or "").strip())
    errors = []
    if want_email and not lg.sent_email:
        subject, html = render_email(db, rule, lead)
        ok, err = _send_email(lead.email.strip(), subject, "", html_override=html)
        lg.sent_email = bool(ok)
        db.add(CMLeadNotificationLog(lead_id=lead.id, notification_type="auto_rule", recipient_name=lead.name or "",
                                     recipient_contact=lead.email, subject=subject, content=f"[{rule.name}] {subject}",
                                     status="sent" if ok else "failed", sent_by="Αυτόματα μηνύματα"))
        if not ok:
            errors.append(f"email: {err}")
    if want_viber and not lg.sent_viber:
        text = render_viber(db, rule, lead)
        ok, err = _send_viber(lead.phone, text, lead.name or "", "Αυτόματα μηνύματα", lead.service_type or "")
        lg.sent_viber = bool(ok)
        db.add(CMLeadNotificationLog(lead_id=lead.id, notification_type="auto_rule", recipient_name=lead.name or "",
                                     recipient_contact=lead.phone, subject=f"[{rule.name}] Viber", content=text,
                                     status="sent" if ok else "failed", sent_by="Αυτόματα μηνύματα"))
        if not ok:
            errors.append(f"viber: {err}")
    complete = (not want_email or lg.sent_email) and (not want_viber or lg.sent_viber)
    if complete or lg.attempts >= 3:
        lg.done = True
        lg.sent_at = datetime.utcnow()
        lg.status = "sent" if complete else ("partial" if (lg.sent_email or lg.sent_viber) else "failed")
    lg.error = "; ".join(errors)[:900] if errors else None
    if lg.sent_email or lg.sent_viber:
        chans = [c for c, f in (("Email", lg.sent_email), ("Viber", lg.sent_viber)) if f]
        db.add(CMLeadComment(lead_id=lead.id, author_name="Αυτόματα μηνύματα",
                             content=f"Στάλθηκε αυτόματο μήνυμα «{rule.name}» ({', '.join(chans)})."))
    db.commit()


def run_auto_messages(session_factory) -> dict:
    """Scheduler entry point (every 5 minutes)."""
    sent = 0
    with session_factory() as db:
        rules = db.query(CMAutoMessageRule).filter(CMAutoMessageRule.enabled.is_(True)).all()
        if not rules:
            return {"sent": 0}
        window_ok = _in_window(get_followup_settings(db))
        for rule in rules:
            if rule.respect_window and not window_ok:
                continue
            remaining = int(rule.daily_cap or 100) - _sent_today(db, rule.id)
            if remaining <= 0:
                continue
            leads = (_due_query(db, rule, datetime.utcnow()).order_by(CMLead.created_at)
                     .limit(min(MAX_PER_RUN, remaining)).all())
            for lead in leads:
                try:
                    _send_for_lead(db, rule, lead)
                    sent += 1
                except Exception:
                    db.rollback()
                    log.exception("[auto-msg] rule %s lead %s failed", rule.id, lead.id)
    return {"sent": sent}


# ── admin API ─────────────────────────────────────────────────────────────────

def _admin(user: CMUser = Depends(get_current_user)) -> CMUser:
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    return user


class RuleIn(BaseModel):
    name: str
    enabled: bool = False
    programs: List[str] = []
    statuses: List[str] = ["NEW LEAD"]
    delay_minutes: int = 1440
    channel: str = "email"
    email_subject: Optional[str] = ""
    email_html: Optional[str] = ""
    use_template: bool = True
    viber_text: Optional[str] = ""
    stop_on_reply: bool = True
    respect_window: bool = True
    max_overdue_days: int = 3
    daily_cap: int = 100
    since_date: Optional[str] = None     # YYYY-MM-DD: also include leads created from that day
    until_date: Optional[str] = None     # YYYY-MM-DD: only leads created BEFORE that day


def _rule_dict(r: CMAutoMessageRule, db: Session = None) -> dict:
    d = {
        "id": r.id, "name": r.name, "enabled": bool(r.enabled), "programs": r.programs or [],
        "statuses": r.statuses or ["NEW LEAD"], "delay_minutes": r.delay_minutes, "channel": r.channel,
        "email_subject": r.email_subject or "", "email_html": r.email_html or "", "use_template": bool(r.use_template),
        "viber_text": r.viber_text or "", "stop_on_reply": bool(r.stop_on_reply), "respect_window": bool(r.respect_window),
        "max_overdue_days": r.max_overdue_days, "daily_cap": r.daily_cap,
        "active_from": r.active_from.isoformat() + "Z" if r.active_from else None,
        "created_before": r.created_before.isoformat() + "Z" if r.created_before else None,
    }
    now = datetime.utcnow()
    eff = now - timedelta(minutes=int(r.delay_minutes or 0)) - timedelta(days=int(r.max_overdue_days or 3))
    capped = bool(r.active_from and r.active_from < eff)
    d["effective_from"] = (max(eff, r.active_from) if r.active_from else eff).isoformat() + "Z"
    d["limited_by_overdue"] = capped
    if capped:
        d["suggested_overdue_days"] = int((now - r.active_from).days - (int(r.delay_minutes or 0) // 1440)) + 2
    if db is not None:
        d["sent_total"] = (db.query(func.count(CMAutoMessageLog.id))
                           .filter(CMAutoMessageLog.rule_id == r.id, CMAutoMessageLog.done.is_(True)).scalar() or 0)
        d["sent_today"] = _sent_today(db, r.id)
    return d


def _parse_day(v: Optional[str]):
    try:
        return datetime.strptime(v, "%Y-%m-%d") if v else None
    except ValueError:
        return None


def _apply(r: CMAutoMessageRule, b: RuleIn) -> None:
    if b.channel not in ("email", "viber", "both"):
        raise HTTPException(status_code=400, detail="Μη έγκυρο κανάλι")
    bad = [s for s in b.statuses if s not in LEAD_STATUSES]
    if bad or not b.statuses:
        raise HTTPException(status_code=400, detail="Επιλέξτε έγκυρα status")
    r.name = b.name.strip() or "Χωρίς όνομα"
    r.programs = [p for p in b.programs if p in PROGRAMS]
    r.statuses = b.statuses
    r.delay_minutes = max(0, min(int(b.delay_minutes), 60 * 24 * 90))
    r.channel = b.channel
    r.email_subject = (b.email_subject or "")[:300]
    r.email_html = _clean_html(b.email_html or "")
    r.use_template = b.use_template
    r.viber_text = (b.viber_text or "")[:1000]
    r.stop_on_reply = b.stop_on_reply
    r.respect_window = b.respect_window
    r.max_overdue_days = max(0, min(int(b.max_overdue_days), 730))
    r.daily_cap = max(1, min(int(b.daily_cap), 1000))
    if b.channel in ("email", "both") and not (r.email_subject and r.email_html.strip()):
        raise HTTPException(status_code=400, detail="Το email χρειάζεται θέμα και κείμενο")
    if b.channel in ("viber", "both") and not r.viber_text.strip():
        raise HTTPException(status_code=400, detail="Το Viber χρειάζεται κείμενο")


@router.get("")
def list_rules(_: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    rows = db.query(CMAutoMessageRule).order_by(CMAutoMessageRule.id).all()
    return {"rules": [_rule_dict(r, db) for r in rows], "programs": PROGRAMS, "statuses": LEAD_STATUSES}


@router.post("")
def create_rule(body: RuleIn, user: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    r = CMAutoMessageRule(created_by=user.full_name, enabled=False, active_from=datetime.utcnow())
    _apply(r, body)
    if body.since_date:
        try:
            r.active_from = datetime.strptime(body.since_date, "%Y-%m-%d")
        except ValueError:
            pass
    r.created_before = _parse_day(body.until_date)
    r.enabled = bool(body.enabled)
    db.add(r)
    db.commit()
    db.refresh(r)
    return _rule_dict(r, db)


@router.put("/{rule_id}")
def update_rule(rule_id: int, body: RuleIn, _: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    r = db.query(CMAutoMessageRule).filter(CMAutoMessageRule.id == rule_id).first()
    if not r:
        raise HTTPException(status_code=404, detail="Ο κανόνας δεν βρέθηκε")
    was_enabled = bool(r.enabled)
    _apply(r, body)
    if body.since_date:
        try:
            r.active_from = datetime.strptime(body.since_date, "%Y-%m-%d")
        except ValueError:
            pass
    if body.until_date is not None:
        r.created_before = _parse_day(body.until_date)
    r.enabled = bool(body.enabled)
    if r.enabled and not was_enabled and not body.since_date:
        r.active_from = datetime.utcnow()       # re-activation never reaches back to older leads
    db.commit()
    db.refresh(r)
    return _rule_dict(r, db)


@router.post("/{rule_id}/duplicate")
def duplicate_rule(rule_id: int, user: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    r = db.query(CMAutoMessageRule).filter(CMAutoMessageRule.id == rule_id).first()
    if not r:
        raise HTTPException(status_code=404, detail="Ο κανόνας δεν βρέθηκε")
    c = CMAutoMessageRule(
        name=f"{r.name} (αντίγραφο)", enabled=False, programs=r.programs, statuses=r.statuses,
        delay_minutes=r.delay_minutes, channel=r.channel, email_subject=r.email_subject, email_html=r.email_html,
        use_template=r.use_template, viber_text=r.viber_text, stop_on_reply=r.stop_on_reply,
        respect_window=r.respect_window, max_overdue_days=r.max_overdue_days, daily_cap=r.daily_cap,
        active_from=datetime.utcnow(), created_before=None, created_by=user.full_name)
    db.add(c)
    db.commit()
    db.refresh(c)
    return _rule_dict(c, db)


@router.delete("/{rule_id}")
def delete_rule(rule_id: int, _: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    r = db.query(CMAutoMessageRule).filter(CMAutoMessageRule.id == rule_id).first()
    if r:
        db.query(CMAutoMessageLog).filter(CMAutoMessageLog.rule_id == rule_id).delete()
        db.delete(r)
        db.commit()
    return {"ok": True}


@router.get("/{rule_id}/preview")
def preview(rule_id: int, _: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    r = db.query(CMAutoMessageRule).filter(CMAutoMessageRule.id == rule_id).first()
    if not r:
        raise HTTPException(status_code=404, detail="Ο κανόνας δεν βρέθηκε")
    now = datetime.utcnow()
    due = _due_query(db, r, now).count()
    # leads that match but are not due yet (will receive it later)
    delay = timedelta(minutes=int(r.delay_minutes or 0))
    waiting_q = db.query(CMLead).filter(
        CMLead.created_at > now - delay, CMLead.created_at >= (r.active_from or now),
        CMLead.status.in_(r.statuses or ["NEW LEAD"]), CMLead.do_not_contact.isnot(True))
    if r.programs:
        waiting_q = waiting_q.filter(CMLead.program.in_(r.programs))
    recent = (db.query(CMAutoMessageLog, CMLead.name).join(CMLead, CMLead.id == CMAutoMessageLog.lead_id)
              .filter(CMAutoMessageLog.rule_id == r.id).order_by(CMAutoMessageLog.id.desc()).limit(15).all())
    st = get_followup_settings(db)
    cand = _due_query(db, r, now).order_by(CMLead.created_at).limit(15).all() + \
        waiting_q.order_by(CMLead.created_at).limit(15).all()
    upcoming = []
    for l in cand:
        base = max(now, (l.created_at or now) + delay)            # not before it is due, not in the past
        planned = _planned_time(st, base, r.respect_window)
        upcoming.append({"lead_id": l.id, "name": l.name, "program": l.program_title or l.program,
                         "planned_at": planned.isoformat() + "Z"})
    upcoming.sort(key=lambda x: x["planned_at"])
    return {
        "due_now": due, "waiting": waiting_q.count(), "sent_today": _sent_today(db, r.id),
        "in_window_now": _in_window(st), "respect_window": bool(r.respect_window),
        "window": f"{st['window_start']}:00–{st['window_end']}:00",
        "upcoming": upcoming[:15],
        "recent": [{"lead_id": l.lead_id, "name": n, "status": l.status, "email": l.sent_email, "viber": l.sent_viber,
                    "at": (l.sent_at or l.created_at).isoformat() + "Z", "error": l.error} for l, n in recent],
    }


class TestIn(BaseModel):
    channel: str = "email"      # email | viber


@router.post("/{rule_id}/test")
def test_send(rule_id: int, body: TestIn, user: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    """Send the rule's message with sample data to YOUR OWN email / phone only."""
    from routes.cm_notifications import _send_email, _send_viber
    r = db.query(CMAutoMessageRule).filter(CMAutoMessageRule.id == rule_id).first()
    if not r:
        raise HTTPException(status_code=404, detail="Ο κανόνας δεν βρέθηκε")
    fake = CMLead(id=0, name="Δοκιμαστικός Πελάτης", program="ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ", program_title="Ταμείο Μικροπιστώσεων",
                  assigned_name=user.full_name, afm="123456789")
    if body.channel == "email":
        if not user.email:
            raise HTTPException(status_code=400, detail="Ο λογαριασμός σας δεν έχει email")
        subject, html = render_email(db, r, fake)
        ok, err = _send_email(user.email, "[ΔΟΚΙΜΗ] " + subject, "", html_override=html)
        if not ok:
            raise HTTPException(status_code=502, detail=f"Αποτυχία: {err}")
        return {"sent_to": user.email}
    if not user.phone:
        raise HTTPException(status_code=400, detail="Ο λογαριασμός σας δεν έχει τηλέφωνο")
    ok, err = _send_viber(user.phone, "[ΔΟΚΙΜΗ]\n" + render_viber(db, r, fake), user.full_name, "Αυτόματα μηνύματα", "")
    if not ok:
        raise HTTPException(status_code=502, detail=f"Αποτυχία: {err}")
    return {"sent_to": user.phone}
