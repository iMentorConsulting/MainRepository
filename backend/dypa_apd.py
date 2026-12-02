"""ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ: αιτήματα προς το λογιστικό γραφείο για Αναλυτικές ΑΠΔ + αποδεικτικά υποβολής.

Μετά το τέλος κάθε διμήνου (από την ημ/νία πρόσληψης) ζητάμε από το λογιστικό γραφείο, την 15η του
επόμενου μήνα, τις Αναλυτικές ΑΠΔ και τα αποδεικτικά υποβολής. Το γραφείο τα ανεβάζει από ασφαλή σελίδα
(χωρίς login) ή τα στέλνει με email. Η αυτόματη αποστολή είναι ΑΝΕΝΕΡΓΗ μέχρι να την ενεργοποιήσει admin."""
import calendar
import hashlib
import hmac
import html
import json
import logging
import os
from datetime import date, datetime, timedelta

import pytz
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from sqlalchemy import text as sqlt
from sqlalchemy.orm import Session

from auth_cases import SECRET, get_current_user
from database import get_db
from models_cases import CMAppSetting, CMCase, CMCaseDypaHiring, CMDocument, CMDypaApdRequest

_log = logging.getLogger(__name__)
ATHENS = pytz.timezone("Europe/Athens")
PROGRAM = "ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ"
SETTING_KEY = "dypa_apd_settings"
DEFAULTS = {
    "enabled": False,        # master switch — OFF until an admin turns it on
    "reminder_days": 5,      # days between reminders
    "max_sends": 3,          # first request + reminders
    "max_late_days": 45,     # never auto-send for a period due longer ago than this (use manual send)
    "window_start": 10,
    "window_end": 19,
}

router = APIRouter(prefix="/api/cm/dypa-apd", tags=["dypa-apd"])
router_public = APIRouter(prefix="/api/public/dypa-apd", tags=["dypa-apd-public"])


# ── settings ─────────────────────────────────────────────────────────────────

def get_settings(db: Session) -> dict:
    row = db.query(CMAppSetting).filter(CMAppSetting.key == SETTING_KEY).first()
    out = dict(DEFAULTS)
    if row:
        try:
            out.update(json.loads(row.value) or {})
        except Exception:
            pass
    return out


def save_settings(db: Session, data: dict) -> dict:
    cur = get_settings(db)
    cur.update({k: v for k, v in data.items() if k in DEFAULTS})
    row = db.query(CMAppSetting).filter(CMAppSetting.key == SETTING_KEY).first()
    if row is None:
        db.add(CMAppSetting(key=SETTING_KEY, value=json.dumps(cur)))
    else:
        row.value = json.dumps(cur)
    db.commit()
    return cur


# ── periods ──────────────────────────────────────────────────────────────────

def add_months(d: date, n: int) -> date:
    m = d.month - 1 + n
    y = d.year + m // 12
    m = m % 12 + 1
    return date(y, m, min(d.day, calendar.monthrange(y, m)[1]))


def month_end(d: date) -> date:
    return date(d.year, d.month, calendar.monthrange(d.year, d.month)[1])


def program_end(hiring: date, months: int) -> date:
    return add_months(hiring, months) - timedelta(days=1)


def build_periods(hiring: date, months: int = 12) -> list[tuple[date, date]]:
    """Bi-monthly periods aligned to calendar months (ΑΠΔ are submitted per month).

    Hire 19/12/2025 → 19/12–31/01, 01/02–31/03, 01/04–31/05, … (last one capped at programme end).
    Hire on the 1st → 01/12–31/01, 01/02–31/03, …"""
    out, start, k = [], hiring, 1
    stop = program_end(hiring, months)
    while start <= stop and k <= 12:
        anchor = (add_months(hiring, 2 * k) if hiring.day == 1 else add_months(hiring, 2 * k - 1)) - timedelta(days=1)
        end = min(month_end(anchor), stop)
        out.append((start, end))
        start, k = end + timedelta(days=1), k + 1
    return out


def period_bounds(hiring: date, k: int, months: int = 12) -> tuple[date, date]:
    return build_periods(hiring, months)[k - 1]


def due_date(end: date) -> date:
    """15th of the month following the end of the bi-month."""
    return add_months(date(end.year, end.month, 1), 1).replace(day=15)


MONTHS = ["Ιανουάριο", "Φεβρουάριο", "Μάρτιο", "Απρίλιο", "Μάιο", "Ιούνιο",
          "Ιούλιο", "Αύγουστο", "Σεπτέμβριο", "Οκτώβριο", "Νοέμβριο", "Δεκέμβριο"]


def _fmt(d: date) -> str:
    return d.strftime("%d/%m/%Y")


def _n_periods(rec: CMCaseDypaHiring) -> int:
    return len(build_periods(rec.hiring_date, rec.program_duration_months or 12)) if rec.hiring_date else 0


def _bounds(rec: CMCaseDypaHiring, k: int) -> tuple[date, date]:
    return period_bounds(rec.hiring_date, k, rec.program_duration_months or 12)


# ── signed public link ───────────────────────────────────────────────────────

def _sig(case_id: int, k: int) -> str:
    return hmac.new(SECRET.encode(), f"apd:{case_id}:{k}".encode(), hashlib.sha256).hexdigest()[:24]


def upload_url(case_id: int, k: int) -> str:
    base = os.getenv("SELF_PUBLIC_BASE_URL", "https://consult.i-mentor.gr").rstrip("/")
    return f"{base}/api/public/dypa-apd/{case_id}/{k}/{_sig(case_id, k)}"


# ── emails ───────────────────────────────────────────────────────────────────

def _wrap(inner: str) -> str:
    base = os.getenv("PORTAL_BASE_URL", "").rstrip("/")
    logo = (f'<a href="https://www.i-mentor.gr" style="display:block;text-decoration:none;border:0;">'
            f'<img src="{base}/logo-white.png" alt="iMentor Consulting" style="height:60px;width:auto;display:block;margin:0 auto;" /></a>'
            if base else '<h2 style="color:#fff;margin:0;font-family:Arial,sans-serif;">iMentor Consulting</h2>')
    return f"""<html><body style="font-family:Arial,sans-serif;padding:20px;color:#333;">
<div style="max-width:620px;margin:0 auto;">
<div style="background:#1e3a5f;padding:20px 25px;border-radius:8px 8px 0 0;text-align:center;">{logo}</div>
<div style="background:#f9f9f9;padding:25px;border:1px solid #ddd;border-top:none;border-radius:0 0 8px 8px;line-height:1.55;font-size:14px;">
{inner}
<hr style="margin:20px 0;border:none;border-top:1px solid #eee;"/>
<p style="font-size:12px;color:#999;">iMentor Consulting · info@i-mentor.gr</p>
</div></div></body></html>"""


def _details_block(case, rec, k, start, end) -> str:
    emp = html.escape(rec.employee_name or "—")
    hired = _fmt(rec.hiring_date) if rec.hiring_date else "—"
    return (f'<table style="border-collapse:collapse;font-size:14px;margin:10px 0;">'
            f'<tr><td style="padding:3px 14px 3px 0;color:#666;">Εργοδότης</td><td><b>{html.escape(case.client_name or "")}</b>'
            f'{" · ΑΦΜ " + html.escape(case.afm) if case.afm else ""}</td></tr>'
            f'<tr><td style="padding:3px 14px 3px 0;color:#666;">Εργαζόμενος/-η</td><td><b>{emp}</b></td></tr>'
            f'<tr><td style="padding:3px 14px 3px 0;color:#666;">Ημερομηνία πρόσληψης</td><td><b>{hired}</b></td></tr>'
            f'<tr><td style="padding:3px 14px 3px 0;color:#666;">Δίμηνο</td><td><b>{k}ο δίμηνο: {_fmt(start)} – {_fmt(end)}</b></td></tr>'
            f'</table>')


def build_accountant_email(case, rec, k, reminder: bool) -> tuple[str, str]:
    start, end = _bounds(rec, k)
    link = upload_url(case.id, k)
    who = html.escape(rec.accountant_name or "")
    greet = f"Αγαπητέ/ή {who}," if who else "Αγαπητοί συνεργάτες,"
    subj = (f"{'Υπενθύμιση: ' if reminder else ''}ΔΥΠΑ – Αναλυτικές ΑΠΔ {k}ου διμήνου – "
            f"{case.client_name}")
    inner = f"""<p>{greet}</p>
<p>Είμαστε η <b>I Mentor Συμβουλευτική</b> και υλοποιούμε το πρόγραμμα <b>ΔΥΠΑ</b> (πρόσληψη προσωπικού) για τον πελάτη σας
<b>{html.escape(case.client_name or '')}</b>.</p>
<p>Έχει ολοκληρωθεί το {k}ο δίμηνο του προγράμματος και, για την υποβολή στη ΔΥΠΑ, χρειαζόμαστε:</p>
<ul>
<li><b>Αναλυτικές Περιοδικές Δηλώσεις (ΑΠΔ)</b>, όπου να φαίνονται <b>όλοι οι εργαζόμενοι</b>, για τους μήνες του διμήνου</li>
<li>τα <b>αποδεικτικά υποβολής</b> των ΑΠΔ</li>
</ul>
{_details_block(case, rec, k, start, end)}
<p><b>Πώς να μας τα στείλετε</b> (ό,τι σας είναι ευκολότερο):</p>
<p style="text-align:center;margin:18px 0;"><a href="{link}" style="background:#1e3a5f;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:bold;display:inline-block;">⬆ Ανέβασμα αρχείων (PDF)</a></p>
<p>ή απαντώντας σε αυτό το email με τα αρχεία συνημμένα.</p>
<p>Ευχαριστούμε πολύ για τη συνεργασία!</p>"""
    return subj, _wrap(inner)


def build_client_email(case, rec, k) -> tuple[str, str]:
    start, end = _bounds(rec, k)
    acc = html.escape(rec.accountant_name or "το λογιστικό σας γραφείο")
    subj = f"ΔΥΠΑ – Ολοκληρώθηκε το {k}ο δίμηνο – {case.client_name}"
    inner = f"""<p>Αγαπητέ/ή πελάτη,</p>
<p>Ολοκληρώθηκε το <b>{k}ο δίμηνο</b> ({_fmt(start)} – {_fmt(end)}) του προγράμματος ΔΥΠΑ για την επιχείρησή σας.</p>
<p>Για να υποβάλουμε το αίτημα πληρωμής στη ΔΥΠΑ χρειαζόμαστε τις <b>Αναλυτικές ΑΠΔ</b> (με όλους τους εργαζόμενους) και τα
<b>αποδεικτικά υποβολής</b> από το λογιστικό σας γραφείο. Έχουμε ήδη επικοινωνήσει με {acc} και τους ζητήσαμε να μας τα στείλουν.</p>
<p>Αν θέλετε να επιταχύνετε τη διαδικασία, μπορείτε να τους υπενθυμίσετε να τα στείλουν στο <b>info@i-mentor.gr</b>.</p>
{_details_block(case, rec, k, start, end)}
<p>Ευχαριστούμε,<br>I Mentor Συμβουλευτική</p>"""
    return subj, _wrap(inner)


def _send(to: str, subject: str, html_body: str) -> tuple[bool, str]:
    from routes.cm_notifications import _send_email
    return _send_email(to, subject, "", html_override=html_body)


# ── core ─────────────────────────────────────────────────────────────────────

def _get_req(db: Session, case_id: int, k: int) -> CMDypaApdRequest:
    r = (db.query(CMDypaApdRequest)
         .filter(CMDypaApdRequest.case_id == case_id, CMDypaApdRequest.period_no == k).first())
    if not r:
        r = CMDypaApdRequest(case_id=case_id, period_no=k, status="pending", send_count=0)
        db.add(r)
        db.flush()
    return r


def send_request(db: Session, case: CMCase, rec: CMCaseDypaHiring, k: int, *, notify_client: bool = True) -> dict:
    """Send (or re-send) the ΑΠΔ request for period k. Returns {ok, detail}."""
    if not rec.hiring_date:
        return {"ok": False, "detail": "Δεν έχει οριστεί ημερομηνία πρόσληψης"}
    if not (rec.accountant_email or "").strip():
        return {"ok": False, "detail": "Δεν έχει οριστεί email λογιστικού γραφείου"}
    if not (1 <= k <= _n_periods(rec)):
        return {"ok": False, "detail": "Μη έγκυρο δίμηνο"}
    req = _get_req(db, case.id, k)
    reminder = (req.send_count or 0) > 0
    subj, body = build_accountant_email(case, rec, k, reminder)
    ok, msg = _send(rec.accountant_email.strip(), subj, body)
    if not ok:
        return {"ok": False, "detail": f"Αποτυχία αποστολής στο λογιστήριο: {msg}"}
    client_note = ""
    if notify_client and not reminder and (case.email or "").strip():
        csub, cbody = build_client_email(case, rec, k)
        cok, cmsg = _send(case.email.strip(), csub, cbody)
        client_note = " + πελάτης" if cok else f" (πελάτης: αποτυχία {cmsg})"
    now = datetime.utcnow()
    req.first_sent_at = req.first_sent_at or now
    req.last_sent_at = now
    req.send_count = (req.send_count or 0) + 1
    db.commit()
    return {"ok": True, "detail": f"Στάλθηκε στο λογιστικό{client_note}"}


def _is_final(case: CMCase) -> bool:
    try:
        from pipelines import TERMINAL_STATUSES
        return case.status in TERMINAL_STATUSES
    except Exception:
        return False


def run_apd_requests(session_factory) -> dict:
    """Scheduler: send requests on/after the 15th following each bi-month; remind every N days."""
    now_a = datetime.now(ATHENS)
    with session_factory() as db:
        st = get_settings(db)
        if not st.get("enabled"):
            return {"sent": 0, "skipped": "disabled"}
        if now_a.weekday() == 6 or not (st["window_start"] <= now_a.hour < st["window_end"]):
            return {"sent": 0, "skipped": "outside window"}
        today = now_a.date()
        sent = 0
        recs = (db.query(CMCaseDypaHiring)
                .filter(CMCaseDypaHiring.hiring_date.isnot(None),
                        CMCaseDypaHiring.accountant_email.isnot(None),
                        CMCaseDypaHiring.auto_apd.isnot(False)).all())
        for rec in recs:
            if sent >= 30:
                break
            case = db.query(CMCase).filter(CMCase.id == rec.case_id).first()
            if not case or case.program_category != PROGRAM or _is_final(case):
                continue
            for k in range(1, _n_periods(rec) + 1):
                _, end = _bounds(rec, k)
                due = due_date(end)
                if today < due or (today - due).days > st["max_late_days"]:
                    continue
                req = _get_req(db, case.id, k)
                if req.status == "received":
                    continue
                cnt = req.send_count or 0
                if cnt >= st["max_sends"]:
                    continue
                if cnt > 0 and req.last_sent_at and (datetime.utcnow() - req.last_sent_at) < timedelta(days=st["reminder_days"]):
                    continue
                try:
                    res = send_request(db, case, rec, k)
                    if res["ok"]:
                        sent += 1
                    else:
                        _log.warning("ΑΠΔ request case %s period %s: %s", case.id, k, res["detail"])
                except Exception as e:
                    db.rollback()
                    _log.warning("ΑΠΔ request error case %s period %s: %s", case.id, k, e)
        db.commit()
        return {"sent": sent}


# ── authenticated API ────────────────────────────────────────────────────────

class ApdSettings(BaseModel):
    enabled: bool | None = None


def _status_of(rec, req, k, today) -> dict:
    start, end = _bounds(rec, k)
    due = due_date(end)
    if req and req.status == "received":
        state = "received"
    elif req and (req.send_count or 0) > 0:
        state = "requested"
    elif today >= due:
        state = "due"
    elif today > end:
        state = "waiting"       # period over, waiting for the 15th
    else:
        state = "future"
    docs = 0
    return {
        "period_no": k, "start": start.isoformat(), "end": end.isoformat(), "due": due.isoformat(),
        "state": state,
        "send_count": (req.send_count if req else 0) or 0,
        "first_sent_at": req.first_sent_at.isoformat() + "Z" if req and req.first_sent_at else None,
        "last_sent_at": req.last_sent_at.isoformat() + "Z" if req and req.last_sent_at else None,
        "received_at": req.received_at.isoformat() + "Z" if req and req.received_at else None,
        "received_via": req.received_via if req else None,
        "upload_url": upload_url(rec.case_id, k),
    }


@router.get("/settings")
def apd_settings(db: Session = Depends(get_db), user=Depends(get_current_user)):
    return get_settings(db)


@router.put("/settings")
def apd_settings_save(body: ApdSettings, db: Session = Depends(get_db), user=Depends(get_current_user)):
    if getattr(user, "role", "") != "admin":
        raise HTTPException(status_code=403, detail="Μόνο διαχειριστής")
    return save_settings(db, body.model_dump(exclude_none=True))


@router.get("/{case_id}")
def apd_periods(case_id: int, db: Session = Depends(get_db), user=Depends(get_current_user)):
    rec = db.query(CMCaseDypaHiring).filter(CMCaseDypaHiring.case_id == case_id).first()
    if not rec or not rec.hiring_date:
        return {"periods": [], "ready": False}
    reqs = {r.period_no: r for r in db.query(CMDypaApdRequest).filter(CMDypaApdRequest.case_id == case_id).all()}
    today = datetime.now(ATHENS).date()
    docs = (db.query(CMDocument.id, CMDocument.name, CMDocument.created_at)
            .filter(CMDocument.case_id == case_id, CMDocument.document_type == "apd_dypa")
            .order_by(CMDocument.created_at).all())
    periods = [_status_of(rec, reqs.get(k), k, today) for k in range(1, _n_periods(rec) + 1)]
    for p in periods:
        p["files"] = [{"id": d.id, "name": d.name} for d in docs if d.name.startswith(f"ΑΠΔ {p['period_no']}ο δίμηνο")]
    return {"periods": periods, "ready": True, "global": get_settings(db)}


@router.post("/{case_id}/{k}/send")
def apd_send(case_id: int, k: int, db: Session = Depends(get_db), user=Depends(get_current_user)):
    case = db.query(CMCase).filter(CMCase.id == case_id).first()
    rec = db.query(CMCaseDypaHiring).filter(CMCaseDypaHiring.case_id == case_id).first()
    if not case or not rec:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκε")
    res = send_request(db, case, rec, k)
    if not res["ok"]:
        raise HTTPException(status_code=400, detail=res["detail"])
    return res


@router.post("/{case_id}/{k}/received")
def apd_mark(case_id: int, k: int, received: bool = True, db: Session = Depends(get_db), user=Depends(get_current_user)):
    req = _get_req(db, case_id, k)
    req.status = "received" if received else "pending"
    req.received_at = datetime.utcnow() if received else None
    req.received_via = "manual" if received else None
    db.commit()
    return {"ok": True}


# ── public upload page (accountant, no login) ────────────────────────────────

def _page(msg_html: str) -> HTMLResponse:
    return HTMLResponse(
        '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        '<title>iMentor – Ανέβασμα ΑΠΔ</title></head>'
        '<body style="font-family:Arial,sans-serif;background:#f3f4f6;margin:0;padding:24px 14px;color:#1f2937;">'
        '<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:26px;box-shadow:0 1px 4px rgba(0,0,0,.1);">'
        '<div style="font-weight:bold;color:#1e3a5f;font-size:18px;margin-bottom:14px;">iMentor Consulting</div>'
        f'{msg_html}</div></body></html>')


def _load_public(db: Session, case_id: int, k: int, sig: str):
    if not hmac.compare_digest(sig, _sig(case_id, k)):
        raise HTTPException(status_code=404, detail="Μη έγκυρος σύνδεσμος")
    case = db.query(CMCase).filter(CMCase.id == case_id).first()
    rec = db.query(CMCaseDypaHiring).filter(CMCaseDypaHiring.case_id == case_id).first()
    if not case or not rec or not rec.hiring_date:
        raise HTTPException(status_code=404, detail="Μη έγκυρος σύνδεσμος")
    return case, rec


@router_public.get("/{case_id}/{k}/{sig}", response_class=HTMLResponse)
def public_form(case_id: int, k: int, sig: str, db: Session = Depends(get_db)):
    case, rec = _load_public(db, case_id, k, sig)
    start, end = _bounds(rec, k)
    return _page(
        f'<h2 style="margin:0 0 8px;font-size:18px;">Αναλυτικές ΑΠΔ – {k}ο δίμηνο</h2>'
        f'<p style="margin:0 0 14px;color:#4b5563;font-size:14px;">Πελάτης: <b>{html.escape(case.client_name or "")}</b><br>'
        f'Δίμηνο: <b>{_fmt(start)} – {_fmt(end)}</b><br>'
        f'Εργαζόμενος/-η: <b>{html.escape(rec.employee_name or "—")}</b></p>'
        '<p style="font-size:14px;">Παρακαλούμε ανεβάστε τις <b>Αναλυτικές ΑΠΔ</b> (με όλους τους εργαζόμενους) και τα '
        '<b>αποδεικτικά υποβολής</b> (PDF ή φωτογραφίες, έως 20MB το καθένα).</p>'
        '<form method="post" enctype="multipart/form-data">'
        '<input type="file" name="files" multiple required accept=".pdf,image/*" style="margin:10px 0;display:block;width:100%;">'
        '<button style="background:#1e3a5f;color:#fff;border:0;border-radius:8px;padding:12px 22px;font-size:15px;font-weight:bold;cursor:pointer;">Αποστολή αρχείων</button>'
        '</form>'
        '<p style="font-size:12px;color:#6b7280;margin-top:16px;">Εναλλακτικά στείλτε τα με email στο info@i-mentor.gr.</p>')


@router_public.post("/{case_id}/{k}/{sig}", response_class=HTMLResponse)
async def public_upload(case_id: int, k: int, sig: str, files: list[UploadFile] = File(...), db: Session = Depends(get_db)):
    case, rec = _load_public(db, case_id, k, sig)
    if len(files) > 12:
        raise HTTPException(status_code=400, detail="Έως 12 αρχεία ανά αποστολή")
    saved = []
    for f in files:
        data = await f.read()
        if not data:
            continue
        if len(data) > 20 * 1024 * 1024:
            return _page(f'<p style="color:#b91c1c;">Το αρχείο «{html.escape(f.filename or "")}» ξεπερνά τα 20MB.</p>')
        name = f"ΑΠΔ {k}ο δίμηνο – {f.filename or 'αρχείο'}"
        drive_id, blob = None, None
        try:
            from drive_storage import upload_case_document
            drive_id = upload_case_document(
                content=data, filename=name, mime_type=f.content_type or "application/octet-stream",
                program_category=case.program_category or "Άλλο", case_id=case.id,
                client_name=case.client_name or "Πελάτης")
        except Exception as exc:
            _log.warning("Drive upload failed for ΑΠΔ case %s: %s", case.id, exc)
            blob = data
        db.execute(sqlt("""
            INSERT INTO cm_documents
                (case_id, name, document_type, status, uploaded_by, uploaded_by_client,
                 file_data, mime_type, drive_file_id, upload_source, created_at)
            VALUES (:case_id, :name, 'apd_dypa', 'pending', :by, TRUE,
                    :file_data, :mime, :drive, 'apd_accountant', NOW())
        """), {"case_id": case.id, "name": name, "by": rec.accountant_name or "Λογιστικό γραφείο",
               "file_data": blob, "mime": f.content_type or "application/octet-stream", "drive": drive_id})
        saved.append(f.filename or "αρχείο")
    if not saved:
        return _page('<p style="color:#b91c1c;">Δεν επιλέχθηκε αρχείο.</p>')
    req = _get_req(db, case.id, k)
    req.status = "received"
    req.received_at = datetime.utcnow()
    req.received_via = "upload"
    db.commit()
    try:
        from routes.cm_notifications import _send_email
        subj = f"ΑΠΔ ΔΥΠΑ {k}ου διμήνου από λογιστή: {case.client_name}"
        body = f"Το λογιστικό γραφείο ανέβασε {len(saved)} αρχείο/-α ΑΠΔ για τον πελάτη {case.client_name} ({k}ο δίμηνο):\n" + "\n".join(saved)
        _send_email("info@i-mentor.gr", subj, body)
        agent = case.assigned_agent.email if getattr(case, "assigned_agent", None) else None
        if agent and agent != "info@i-mentor.gr":
            _send_email(agent, subj, body)
    except Exception:
        pass
    return _page('<h2 style="margin:0 0 8px;color:#047857;">✔ Ευχαριστούμε!</h2>'
                 f'<p style="font-size:14px;">Λάβαμε {len(saved)} αρχείο/-α. Δεν χρειάζεται καμία άλλη ενέργεια.</p>')
