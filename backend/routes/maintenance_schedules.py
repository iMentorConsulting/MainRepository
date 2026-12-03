"""Recurring maintenance: schedules, history of completions and e-mail reminders."""
import calendar
from datetime import date, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session, joinedload

from auth_utils import get_tenant
from database import get_db
from models import Expense, GuestPortalSettings, MaintenanceLog, MaintenanceSchedule, Unit

router = APIRouter(prefix="/maintenance/schedules", tags=["maintenance-schedules"])

UNITS = {"day": "ημέρες", "week": "εβδομάδες", "month": "μήνες", "year": "έτη"}
UNIT_ONE = {"day": "ημέρα", "week": "εβδομάδα", "month": "μήνα", "year": "χρόνο"}
OVERDUE_REPEAT_DAYS = 7


def add_interval(d: date, value: int, unit: str) -> date:
    if unit == "day":
        return d + timedelta(days=value)
    if unit == "week":
        return d + timedelta(weeks=value)
    months = value * (12 if unit == "year" else 1)
    y, m = divmod(d.month - 1 + months, 12)
    year, month = d.year + y, m + 1
    return date(year, month, min(d.day, calendar.monthrange(year, month)[1]))


def frequency_label(s: MaintenanceSchedule) -> str:
    v, u = s.frequency_value, s.frequency_unit
    if v == 1:
        return {"day": "Καθημερινά", "week": "Κάθε εβδομάδα", "month": "Κάθε μήνα", "year": "Κάθε χρόνο"}.get(u, u)
    return f"Κάθε {v} {UNITS.get(u, u)}"


def _state(s: MaintenanceSchedule, today: date) -> tuple:
    days_left = (s.next_due - today).days
    if not s.is_active:
        return days_left, "inactive"
    if days_left < 0:
        return days_left, "overdue"
    if days_left == 0:
        return days_left, "due"
    if days_left <= (s.remind_days_before or 0):
        return days_left, "soon"
    return days_left, "ok"


def _serialize(s: MaintenanceSchedule, last: Optional[MaintenanceLog], count: int) -> dict:
    days_left, state = _state(s, date.today())
    return {
        "id": s.id, "unit_id": s.unit_id, "unit_name": s.unit.name if s.unit else "Όλες οι μονάδες",
        "title": s.title, "category": s.category, "description": s.description or "",
        "frequency_value": s.frequency_value, "frequency_unit": s.frequency_unit,
        "frequency_label": frequency_label(s), "next_due": s.next_due.isoformat(),
        "remind_days_before": s.remind_days_before, "assignee": s.assignee or "",
        "notify_email": s.notify_email or "", "is_active": s.is_active,
        "days_left": days_left, "state": state,
        "last_done": last.done_date.isoformat() if last else None,
        "last_done_by": (last.done_by or "") if last else "",
        "times_done": count,
    }


class ScheduleIn(BaseModel):
    unit_id: Optional[int] = None
    title: str
    category: str = "Γενικά"
    description: Optional[str] = None
    frequency_value: int = 1
    frequency_unit: str = "month"
    next_due: date
    remind_days_before: int = 7
    assignee: Optional[str] = None
    notify_email: Optional[str] = None
    is_active: bool = True


def _validate(data: ScheduleIn) -> dict:
    if data.frequency_unit not in UNITS:
        raise HTTPException(400, "Μη έγκυρη μονάδα συχνότητας")
    if not 1 <= data.frequency_value <= 365:
        raise HTTPException(400, "Η συχνότητα πρέπει να είναι από 1 έως 365")
    if not 0 <= data.remind_days_before <= 365:
        raise HTTPException(400, "Οι ημέρες υπενθύμισης πρέπει να είναι από 0 έως 365")
    if not data.title.strip():
        raise HTTPException(400, "Δώστε τίτλο")
    return data.model_dump()


def _get(db: Session, tenant: str, sid: int) -> MaintenanceSchedule:
    s = db.query(MaintenanceSchedule).filter(MaintenanceSchedule.id == sid,
                                             MaintenanceSchedule.tenant == tenant).first()
    if not s:
        raise HTTPException(404, "Η συντήρηση δεν βρέθηκε")
    return s


@router.get("")
def list_schedules(db: Session = Depends(get_db), tenant: str = Depends(get_tenant)):
    rows = db.query(MaintenanceSchedule).options(joinedload(MaintenanceSchedule.unit)).filter(
        MaintenanceSchedule.tenant == tenant).all()
    out = []
    for s in rows:
        logs = db.query(MaintenanceLog).filter(MaintenanceLog.schedule_id == s.id) \
            .order_by(MaintenanceLog.done_date.desc(), MaintenanceLog.id.desc())
        out.append(_serialize(s, logs.first(), logs.count()))
    order = {"overdue": 0, "due": 1, "soon": 2, "ok": 3, "inactive": 4}
    return sorted(out, key=lambda r: (order[r["state"]], r["next_due"]))


@router.post("", status_code=201)
def create_schedule(data: ScheduleIn, db: Session = Depends(get_db), tenant: str = Depends(get_tenant)):
    s = MaintenanceSchedule(tenant=tenant, **_validate(data))
    db.add(s)
    db.commit()
    return {"id": s.id}


@router.put("/{sid}")
def update_schedule(sid: int, data: ScheduleIn, db: Session = Depends(get_db), tenant: str = Depends(get_tenant)):
    s = _get(db, tenant, sid)
    fields = _validate(data)
    if fields["next_due"] != s.next_due:
        s.last_reminder_due = s.last_reminder_kind = s.last_reminded_on = None
    for k, v in fields.items():
        setattr(s, k, v)
    db.commit()
    return {"ok": True}


@router.delete("/{sid}")
def delete_schedule(sid: int, db: Session = Depends(get_db), tenant: str = Depends(get_tenant)):
    s = _get(db, tenant, sid)
    db.query(MaintenanceLog).filter(MaintenanceLog.schedule_id == s.id).delete()
    db.delete(s)
    db.commit()
    return {"ok": True}


class DoneIn(BaseModel):
    done_date: date
    done_by: Optional[str] = None
    cost: float = 0.0
    notes: Optional[str] = None
    create_expense: bool = False
    next_due: Optional[date] = None  # override of the computed next date


@router.post("/{sid}/done")
def mark_done(sid: int, data: DoneIn, db: Session = Depends(get_db), tenant: str = Depends(get_tenant)):
    s = _get(db, tenant, sid)
    log = MaintenanceLog(tenant=tenant, schedule_id=s.id, unit_id=s.unit_id, done_date=data.done_date,
                         done_by=(data.done_by or "").strip() or None, cost=data.cost or 0.0, notes=data.notes)
    if data.create_expense and data.cost:
        exp = Expense(tenant=tenant, date=data.done_date, category="ΣΥΝΤΗΡΗΣΕΙΣ", item=s.title,
                      vendor=log.done_by, amount=data.cost, unit_id=s.unit_id, notes=data.notes)
        db.add(exp)
        db.flush()
        log.expense_id = exp.id
    db.add(log)
    # Next occurrence counts from the day it was actually done
    s.next_due = data.next_due or add_interval(data.done_date, s.frequency_value, s.frequency_unit)
    s.last_reminder_due = s.last_reminder_kind = s.last_reminded_on = None
    db.commit()
    return {"ok": True, "next_due": s.next_due.isoformat(), "expense_id": log.expense_id}


@router.get("/{sid}/logs")
def schedule_logs(sid: int, db: Session = Depends(get_db), tenant: str = Depends(get_tenant)):
    _get(db, tenant, sid)
    logs = db.query(MaintenanceLog).filter(MaintenanceLog.schedule_id == sid) \
        .order_by(MaintenanceLog.done_date.desc(), MaintenanceLog.id.desc()).all()
    return [{"id": l.id, "done_date": l.done_date.isoformat(), "done_by": l.done_by or "",
             "cost": l.cost or 0, "notes": l.notes or "", "expense_id": l.expense_id} for l in logs]


@router.delete("/logs/{log_id}")
def delete_log(log_id: int, db: Session = Depends(get_db), tenant: str = Depends(get_tenant)):
    l = db.query(MaintenanceLog).filter(MaintenanceLog.id == log_id, MaintenanceLog.tenant == tenant).first()
    if not l:
        raise HTTPException(404, "Η εγγραφή δεν βρέθηκε")
    db.delete(l)
    db.commit()
    return {"ok": True}


@router.post("/remind-now")
def remind_now(db: Session = Depends(get_db), tenant: str = Depends(get_tenant)):
    """Send pending reminders immediately (also a way to check the e-mail settings)."""
    from database import SessionLocal
    return send_reminders(SessionLocal, tenant=tenant)


# ── Reminders ───────────────────────────────────────────────────────────

def _reminder_kind(s: MaintenanceSchedule, today: date) -> Optional[str]:
    """'upcoming' once when the reminder window opens, 'due' on the day and weekly while overdue."""
    days_left = (s.next_due - today).days
    same_due = s.last_reminder_due == s.next_due
    if days_left > (s.remind_days_before or 0):
        return None
    if days_left > 0:
        return None if same_due else "upcoming"
    if not same_due or s.last_reminder_kind != "due":
        return "due"
    if s.last_reminded_on and (today - s.last_reminded_on).days >= OVERDUE_REPEAT_DAYS:
        return "due"
    return None


def _email_html(items: list, today: date) -> str:
    rows = "".join(
        f"<tr><td style='padding:6px 8px;border-bottom:1px solid #eee'><strong>{s.title}</strong>"
        f"<br><span style='color:#666;font-size:12px'>{s.unit.name if s.unit else 'Όλες οι μονάδες'} · "
        f"{s.category} · {frequency_label(s)}{' · ' + s.assignee if s.assignee else ''}</span></td>"
        f"<td style='padding:6px 8px;border-bottom:1px solid #eee;white-space:nowrap'>{s.next_due:%d/%m/%Y}</td>"
        f"<td style='padding:6px 8px;border-bottom:1px solid #eee;white-space:nowrap;"
        f"color:{'#b91c1c' if (s.next_due - today).days <= 0 else '#b45309'}'><strong>"
        + (f"Εκπρόθεσμη {abs((s.next_due - today).days)} ημ." if (s.next_due - today).days < 0
           else "Σήμερα" if s.next_due == today else f"Σε {(s.next_due - today).days} ημ.")
        + "</strong></td></tr>"
        for s in items
    )
    return f"""<html><body style="font-family:Arial,sans-serif;color:#222;max-width:680px;margin:auto">
<h2 style="color:#1e3a5f">🔧 Υπενθύμιση τακτικών συντηρήσεων</h2>
<p>Οι παρακάτω συντηρήσεις πλησιάζουν ή έχουν λήξει:</p>
<table cellspacing="0" style="border-collapse:collapse;width:100%;font-size:14px">
<tr style="background:#1e3a5f;color:white"><th style="text-align:left;padding:6px 8px">Συντήρηση</th>
<th style="text-align:left;padding:6px 8px">Ημερομηνία</th><th style="text-align:left;padding:6px 8px">Κατάσταση</th></tr>
{rows}</table>
<p style="color:#666;font-size:13px">Μόλις γίνει μια συντήρηση, πατήστε «Έγινε» στη σελίδα Συντήρηση → Τακτικές
Συντηρήσεις, ώστε να καταγραφεί στο ιστορικό και να οριστεί η επόμενη ημερομηνία.</p>
</body></html>"""


def send_reminders(db_factory, tenant: Optional[str] = None, today: Optional[date] = None) -> dict:
    """One digest e-mail per recipient with the schedules that need a reminder today."""
    from email_utils import send_raw_email
    today = today or date.today()
    db = db_factory()
    sent, errors = 0, []
    try:
        q = db.query(MaintenanceSchedule).options(joinedload(MaintenanceSchedule.unit)) \
            .filter(MaintenanceSchedule.is_active == True)  # noqa: E712
        if tenant:
            q = q.filter(MaintenanceSchedule.tenant == tenant)
        by_tenant: dict = {}
        for s in q.all():
            kind = _reminder_kind(s, today)
            if kind:
                by_tenant.setdefault(s.tenant, []).append((s, kind))
        for t, pending in by_tenant.items():
            settings = db.query(GuestPortalSettings).filter(GuestPortalSettings.tenant == t).first()
            main_to = (settings and (settings.notification_email or settings.manager_email)) or ""
            recipients: dict = {}
            for s, kind in pending:
                for addr in [main_to] + [a.strip() for a in (s.notify_email or "").split(",")]:
                    if addr:
                        recipients.setdefault(addr.lower(), (addr, []))[1].append(s)
            if not recipients:
                errors.append(f"{t}: δεν υπάρχει email παραλήπτη (Guest Portal → Ρυθμίσεις → email ειδοποιήσεων)")
                continue
            delivered = False
            for addr, items in recipients.values():
                try:
                    send_raw_email(addr, f"🔧 Υπενθύμιση συντήρησης: {len(items)} "
                                         f"{'εργασία' if len(items) == 1 else 'εργασίες'}",
                                   _email_html(items, today), settings=settings)
                    sent += 1
                    delivered = True
                except Exception as e:
                    errors.append(f"{addr}: {e}")
            if delivered:
                for s, kind in pending:
                    s.last_reminder_due, s.last_reminder_kind, s.last_reminded_on = s.next_due, kind, today
        db.commit()
    finally:
        db.close()
    return {"sent": sent, "errors": errors}
