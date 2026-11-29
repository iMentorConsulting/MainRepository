"""Automated follow-up sequence for leads nobody has called yet.

 • up to 3 gentle messages (Viber / email) pointing to the free ΕΡΜΗΣ check and the
   consultant's appointment link, spaced by days;
 • hottest leads (highest score) are served first;
 • master switch OFF by default, daily cap, Athens send window, Sunday off;
 • every message has an opt-out link; opted-out leads are never contacted again.
"""
import hashlib
import hmac
import logging
import os
from datetime import datetime, timedelta, date

import pytz
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session

from auth_cases import get_current_user, SECRET
from database import get_db
from followup_settings import DEFAULTS, booking_url_for, get_settings, save_settings
from models_cases import CMLead, CMLeadComment, CMLeadNotificationLog, CMUser

log = logging.getLogger(__name__)
ATHENS = pytz.timezone("Europe/Athens")
MAX_STEPS = 3
BATCH = 15          # leads per scheduler run (every 10 min)

router_admin = APIRouter(prefix="/api/cm/followup", tags=["followup"])
router_public = APIRouter(prefix="/api/public/followup", tags=["followup-public"])


# ── opt-out ───────────────────────────────────────────────────────────────────

def _sig(lead_id: int) -> str:
    return hmac.new(SECRET.encode(), f"unsub:{lead_id}".encode(), hashlib.sha256).hexdigest()[:20]


def unsubscribe_url(lead_id: int) -> str:
    base = os.getenv("SELF_PUBLIC_BASE_URL", "https://consult.i-mentor.gr").rstrip("/")
    return f"{base}/api/public/followup/unsubscribe/{lead_id}/{_sig(lead_id)}"


@router_public.get("/unsubscribe/{lead_id}/{sig}", response_class=HTMLResponse)
def unsubscribe(lead_id: int, sig: str, db: Session = Depends(get_db)):
    if not hmac.compare_digest(sig, _sig(lead_id)):
        raise HTTPException(status_code=404, detail="Μη έγκυρος σύνδεσμος")
    lead = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if lead:
        lead.do_not_contact = True
        db.add(CMLeadComment(lead_id=lead.id, author_name="Follow-up",
                             content="Ο πελάτης ζήτησε διακοπή αυτόματων μηνυμάτων (opt-out)."))
        db.commit()
    return HTMLResponse(
        '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
        '<body style="font-family:Arial,sans-serif;text-align:center;padding:60px 20px;color:#1f2937;">'
        '<h2>✅ Εγγραφή διακόπηκε</h2>'
        '<p>Δεν θα λάβετε ξανά αυτόματα μηνύματα από την i-Mentor Consulting.</p>'
        '<p style="color:#6b7280;">Για οτιδήποτε χρειαστείτε: 2810 363007 · info@i-mentor.gr</p></body></html>'
    )


# ── message builders ──────────────────────────────────────────────────────────

def _prog_label(lead) -> str:
    p = lead.program_title or lead.service_type or lead.program
    return f"«{p}»" if p else "το πρόγραμμα που σας ενδιαφέρει"


def _build_viber(db, lead, step: int, settings: dict) -> str:
    from routes.cm_leads_ermis import _greeting_name, _consultant_short
    greet = _greeting_name(db, lead)
    prog = _prog_label(lead)
    chat = lead.ermis_chat_url
    book = booking_url_for(db, lead, settings)
    who = _consultant_short(lead.assigned_name) if lead.assigned_name else ""
    lines = []
    if step == 0:
        lines.append(f"Γεια σας {greet}! 👋 Σας γράφει η i-Mentor Consulting για το πρόγραμμα {prog}.\n")
        lines.append("Σε 2 λεπτά μπορείτε να δείτε ΔΩΡΕΑΝ αν είστε επιλέξιμοι, να κάνετε όποια ερώτηση έχετε και να μάθετε το κόστος της αίτησης:")
    elif step == 1:
        lines.append(f"{greet}, μια υπενθύμιση για το πρόγραμμα {prog} 🙂\n")
        lines.append("Ο δωρεάν έλεγχος επιλεξιμότητας διαρκεί μόλις 2 λεπτά:")
    else:
        lines.append(f"{greet}, να κλείσουμε τον φάκελό σας για το πρόγραμμα {prog};\n")
        lines.append("Αν ενδιαφέρεστε ακόμα, συνεχίστε από εδώ (2 λεπτά, δωρεάν):")
    if chat:
        lines.append(f"👉 {chat}")
    if book:
        lines.append(f"\n📅 Ή κλείστε ραντεβού με {('τον σύμβουλο ' + who) if who else 'τον σύμβουλό μας'}: {book}")
    lines.append("\n📞 2810 363007")
    lines.append(f"\nΔεν θέλετε ενημερώσεις; {unsubscribe_url(lead.id)}")
    return "\n".join(lines)


def _button(url: str, text: str, primary: bool = True) -> str:
    if primary:
        style = ("background:#16a34a;color:#ffffff;border:2px solid #16a34a;"
                 "box-shadow:0 4px 12px rgba(22,163,74,0.30);")
    else:
        style = "background:#ffffff;color:#1e3a5f;border:2px solid #1e3a5f;"
    return (f'<div style="text-align:center;margin:0 0 14px;"><a href="{url}" style="{style}text-decoration:none;'
            f'padding:15px 32px;border-radius:50px;font-weight:bold;font-size:16px;display:inline-block;">{text}</a></div>')


def _build_email(db, lead, step: int, settings: dict):
    """(subject, html)"""
    from routes.cm_leads_ermis import (_greeting_name, _consultant_block_html,
                                       _build_ermis_email_html)
    greet = _greeting_name(db, lead)
    prog = _prog_label(lead)
    chat = lead.ermis_chat_url
    book = booking_url_for(db, lead, settings)

    if step == 1:
        subject = f"Για το πρόγραμμα {prog} — τα επόμενα βήματα"
        intro = (f'<p style="margin:0 0 12px;font-size:15px;">Θέλουμε να βεβαιωθούμε ότι δεν χάνετε την ευκαιρία '
                 f'για το πρόγραμμα <b style="color:#1e3a5f;">{prog}</b>.</p>')
        steps = (
            '<div style="background:#f0f7ff;border-radius:8px;padding:16px 18px;margin:0 0 20px;">'
            '<p style="margin:0 0 10px;font-size:15px;"><b>Πώς προχωράμε — απλά:</b></p>'
            '<p style="margin:0 0 6px;color:#374151;">1️⃣ <b>Δωρεάν έλεγχος επιλεξιμότητας</b> (2 λεπτά)</p>'
            '<p style="margin:0 0 6px;color:#374151;">2️⃣ Συζήτηση με τον σύμβουλό μας για τις ερωτήσεις σας και το <b>κόστος της αίτησης</b></p>'
            '<p style="margin:0;color:#374151;">3️⃣ Την υποβολή της αίτησης αναλαμβάνουμε εμείς</p></div>'
        )
    else:
        subject = f"Να κλείσουμε τον φάκελό σας για {prog};"
        intro = (f'<p style="margin:0 0 12px;font-size:15px;">Δεν έχουμε ακούσει νέα σας για το πρόγραμμα '
                 f'<b style="color:#1e3a5f;">{prog}</b>.</p>'
                 '<p style="margin:0 0 18px;font-size:15px;">Αν ενδιαφέρεστε ακόμα, μπορείτε να συνεχίσετε με ένα κλικ. '
                 'Αν όχι, δεν θα σας ενοχλήσουμε ξανά.</p>')
        steps = ""
    buttons = ""
    if chat:
        buttons += _button(chat, "✅ Ξεκινήστε ΔΩΡΕΑΝ τον έλεγχο επιλεξιμότητας", True)
    if book:
        buttons += _button(book, "📅 Κλείστε ραντεβού με τον σύμβουλο", False)
    optout = (f'<p style="font-size:11px;color:#9ca3af;text-align:center;margin:18px 0 0;">'
              f'<a href="{unsubscribe_url(lead.id)}" style="color:#9ca3af;">Δεν θέλω άλλες ενημερώσεις</a></p>')
    body = intro + steps + buttons + optout
    html = _build_ermis_email_html(greet, body, _consultant_block_html(lead.assigned_name, ""))
    return subject, html


# ── eligibility / scheduling ──────────────────────────────────────────────────

def _due_filter(settings: dict, now: datetime):
    first = now - timedelta(days=int(settings.get("first_delay_days") or 1))
    gap = now - timedelta(days=int(settings.get("gap_days") or 2))
    conds = [
        CMLead.status == "NEW LEAD",
        CMLead.do_not_contact.isnot(True),
        CMLead.last_inbound_at.is_(None),          # the client already answered somewhere — not an ignored lead
        func.coalesce(CMLead.followup_step, 0) < MAX_STEPS,
        or_(CMLead.phone.isnot(None), CMLead.email.isnot(None)),
        or_(CMLead.ermis_status.is_(None), CMLead.ermis_status != "ineligible"),
        or_(
            and_(func.coalesce(CMLead.followup_step, 0) == 0, CMLead.created_at <= first),
            and_(func.coalesce(CMLead.followup_step, 0) >= 1, CMLead.followup_last_at <= gap),
        ),
    ]
    since = (settings.get("since_date") or "").strip()
    if since:
        try:
            conds.append(CMLead.created_at >= datetime.strptime(since, "%Y-%m-%d"))
        except ValueError:
            pass
    return conds


def _sendable(db, lead, settings) -> bool:
    """Needs something useful to point to (ΕΡΜΗΣ link or booking link)."""
    return bool(lead.ermis_chat_url or booking_url_for(db, lead, settings))


def _athens_now() -> datetime:
    return datetime.now(ATHENS)


def _in_window(settings: dict) -> bool:
    n = _athens_now()
    if n.weekday() == 6:  # Sunday
        return False
    return int(settings["window_start"]) <= n.hour < int(settings["window_end"])


def _sent_today(db) -> int:
    n = _athens_now().replace(hour=0, minute=0, second=0, microsecond=0)
    start_utc = n.astimezone(pytz.utc).replace(tzinfo=None)
    return (db.query(func.count(func.distinct(CMLeadNotificationLog.lead_id)))
            .filter(CMLeadNotificationLog.notification_type == "followup",
                    CMLeadNotificationLog.status == "sent",
                    CMLeadNotificationLog.created_at >= start_utc).scalar() or 0)


def _send_to_lead(db, lead: CMLead, settings: dict) -> dict:
    from routes.cm_notifications import _send_viber, _send_email
    step = lead.followup_step or 0
    want_viber = want_email = False
    if step == 0:
        want_viber, want_email = bool(lead.phone), not lead.phone
    elif step == 1:
        want_email, want_viber = bool(lead.email), not lead.email
    else:
        want_viber, want_email = bool(lead.phone), bool(lead.email)
    sent_channels = []
    name = lead.name or ""
    if want_viber and lead.phone:
        msg = _build_viber(db, lead, step, settings)
        ok, err = _send_viber(lead.phone, msg, name, "Follow-up", lead.service_type or "")
        db.add(CMLeadNotificationLog(lead_id=lead.id, notification_type="followup",
                                     recipient_name=name, recipient_contact=lead.phone,
                                     subject=f"Follow-up #{step + 1} (Viber)", content=msg,
                                     status="sent" if ok else "failed", sent_by="Follow-up"))
        if ok:
            sent_channels.append("Viber")
        else:
            log.warning("[followup] Viber FAILED lead=%s: %s", lead.id, err)
    if want_email and lead.email:
        subject, html = _build_email(db, lead, max(step, 1), settings)
        ok, err = _send_email(lead.email, subject, "", html_override=html)
        db.add(CMLeadNotificationLog(lead_id=lead.id, notification_type="followup",
                                     recipient_name=name, recipient_contact=lead.email,
                                     subject=subject, content=subject,
                                     status="sent" if ok else "failed", sent_by="Follow-up"))
        if ok:
            sent_channels.append("Email")
        else:
            log.warning("[followup] email FAILED lead=%s: %s", lead.id, err)
    lead.followup_last_at = datetime.utcnow()
    if sent_channels:
        lead.followup_step = step + 1
        db.add(CMLeadComment(lead_id=lead.id, author_name="Follow-up",
                             content=f"Αυτόματο follow-up #{step + 1} στάλθηκε ({', '.join(sent_channels)})."))
    db.commit()
    return {"lead_id": lead.id, "step": step + 1, "channels": sent_channels}


def run_followup_batch(session_factory) -> dict:
    """Scheduler entry point (every 10 minutes)."""
    with session_factory() as db:
        st = get_settings(db)
        if not st.get("enabled"):
            return {"skipped": "disabled"}
        if not _in_window(st):
            return {"skipped": "outside send window"}
        remaining = int(st["daily_cap"]) - _sent_today(db)
        if remaining <= 0:
            return {"skipped": "daily cap reached"}
        now = datetime.utcnow()
        cand = (db.query(CMLead).filter(*_due_filter(st, now))
                .order_by(CMLead.score.desc().nullslast(), CMLead.created_at.desc())
                .limit(min(BATCH, remaining) * 3).all())
        results = []
        for lead in cand:
            if len(results) >= min(BATCH, remaining):
                break
            if not _sendable(db, lead, st):
                continue
            try:
                results.append(_send_to_lead(db, lead, st))
            except Exception:
                db.rollback()
                log.exception("[followup] failed for lead %s", lead.id)
        if results:
            log.info("[followup] sent %d follow-ups", len(results))
        return {"sent": len(results)}


# ── admin API ─────────────────────────────────────────────────────────────────

def _admin(user: CMUser = Depends(get_current_user)) -> CMUser:
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    return user


class SettingsIn(BaseModel):
    enabled: bool = False
    daily_cap: int = 120
    window_start: int = 10
    window_end: int = 19
    first_delay_days: int = 1
    gap_days: int = 2
    since_date: str = ""
    booking_url: str = ""
    consultant_booking: dict = {}


@router_admin.get("/settings")
def read_settings(_: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    users = db.query(CMUser).filter(CMUser.is_active == True).order_by(CMUser.full_name).all()  # noqa: E712
    return {"settings": get_settings(db), "consultants": [{"id": u.id, "name": u.full_name} for u in users]}


@router_admin.put("/settings")
def write_settings(body: SettingsIn, _: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    d = body.dict()
    d["daily_cap"] = max(1, min(1000, d["daily_cap"]))
    d["window_start"] = max(0, min(23, d["window_start"]))
    d["window_end"] = max(d["window_start"] + 1, min(24, d["window_end"]))
    d["first_delay_days"] = max(0, min(30, d["first_delay_days"]))
    d["gap_days"] = max(1, min(30, d["gap_days"]))
    for k in ("booking_url",):
        v = (d.get(k) or "").strip()
        if v and not v.lower().startswith(("http://", "https://")):
            raise HTTPException(status_code=400, detail="Το link ραντεβού πρέπει να ξεκινά με https://")
        d[k] = v
    cb = {}
    for uid, url in (d.get("consultant_booking") or {}).items():
        url = (url or "").strip()
        if url:
            if not url.lower().startswith(("http://", "https://")):
                raise HTTPException(status_code=400, detail="Τα links ραντεβού πρέπει να ξεκινούν με https://")
            cb[str(uid)] = url
    d["consultant_booking"] = cb
    return save_settings(db, d)


@router_admin.get("/preview")
def preview(_: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    st = get_settings(db)
    rows = (db.query(CMLead).filter(*_due_filter(st, datetime.utcnow())).all())
    by_step = {0: 0, 1: 0, 2: 0}
    hot = 0
    skipped_nothing_to_send = 0
    for l in rows:
        if not _sendable(db, l, st):
            skipped_nothing_to_send += 1
            continue
        by_step[min(l.followup_step or 0, 2)] += 1
        if (l.score or 0) >= 60:
            hot += 1
    total = sum(by_step.values())
    cap = int(st["daily_cap"])
    return {
        "due_now": total, "by_step": by_step, "hot_among_due": hot,
        "skipped_nothing_to_send": skipped_nothing_to_send,
        "sent_today": _sent_today(db), "daily_cap": cap,
        "days_to_clear": (total + cap - 1) // cap if cap else None,
        "in_window_now": _in_window(st), "enabled": bool(st.get("enabled")),
    }


class TestIn(BaseModel):
    step: int = 1   # 1 = email follow-up #2, 2 = final email


@router_admin.post("/test-email")
def test_email(body: TestIn, user: CMUser = Depends(_admin), db: Session = Depends(get_db)):
    """Send a sample follow-up email to the logged-in admin's own address."""
    from routes.cm_notifications import _send_email
    if not user.email:
        raise HTTPException(status_code=400, detail="Ο λογαριασμός σας δεν έχει email")
    st = get_settings(db)
    fake = CMLead(id=0, name="Δοκιμαστικός Πελάτης", program="LEADER", program_title="LEADER Ηρακλείου",
                  assigned_name=user.full_name, assigned_agent_id=user.id,
                  ermis_chat_url="https://logistis.i-mentor.gr/match/test")
    subject, html = _build_email(db, fake, 1 if body.step < 2 else 2, st)
    ok, err = _send_email(user.email, "[ΔΟΚΙΜΗ] " + subject, "", html_override=html)
    if not ok:
        raise HTTPException(status_code=502, detail=f"Αποτυχία αποστολής: {err}")
    return {"sent_to": user.email}
