"""Admin: how many leads each consultant processed per day / period.
Processed = comment added, status changed, reminder date changed, or a message sent to the client."""
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from auth_cases import get_current_user
from database import get_db
from models_cases import (CMInboxMessage, CMLead, CMLeadActivity, CMLeadComment,
                          CMLeadNotificationLog, CMUser)

router = APIRouter(prefix="/api/cm/lead-activity", tags=["lead-activity"])
ATH = ZoneInfo("Europe/Athens")
KINDS = ["comment", "status", "reminder", "message"]


def _day(dt: datetime) -> date:
    return dt.replace(tzinfo=timezone.utc).astimezone(ATH).date()


def _range(d_from: Optional[str], d_to: Optional[str]):
    today = datetime.now(ATH).date()
    try:
        a = date.fromisoformat(d_from) if d_from else today
        b = date.fromisoformat(d_to) if d_to else a
    except ValueError:
        raise HTTPException(status_code=400, detail="Μη έγκυρη ημερομηνία")
    if b < a:
        a, b = b, a
    if (b - a).days > 370:
        raise HTTPException(status_code=400, detail="Μέγιστη περίοδος 1 έτος")
    start = datetime.combine(a, datetime.min.time(), tzinfo=ATH).astimezone(timezone.utc).replace(tzinfo=None)
    end = datetime.combine(b + timedelta(days=1), datetime.min.time(), tzinfo=ATH).astimezone(timezone.utc).replace(tzinfo=None)
    return a, b, start, end


def _events(db: Session, start: datetime, end: datetime):
    """→ list of (user_id, lead_id, kind, day, detail)"""
    users = db.query(CMUser).all()
    by_name = {(u.full_name or "").strip().lower(): u.id for u in users}
    ev = []
    for c in (db.query(CMLeadComment.user_id, CMLeadComment.lead_id, CMLeadComment.created_at, CMLeadComment.content)
              .filter(CMLeadComment.created_at >= start, CMLeadComment.created_at < end,
                      CMLeadComment.user_id.isnot(None)).all()):
        ev.append((c.user_id, c.lead_id, "comment", _day(c.created_at), (c.content or "")[:80]))
    for a in (db.query(CMLeadActivity).filter(CMLeadActivity.created_at >= start, CMLeadActivity.created_at < end,
                                              CMLeadActivity.user_id.isnot(None)).all()):
        ev.append((a.user_id, a.lead_id, a.kind, _day(a.created_at), a.detail or ""))
    for m in (db.query(CMInboxMessage.sent_by, CMInboxMessage.lead_id, CMInboxMessage.ts, CMInboxMessage.channel)
              .filter(CMInboxMessage.direction == "out", CMInboxMessage.ts >= start, CMInboxMessage.ts < end,
                      CMInboxMessage.lead_id.isnot(None), CMInboxMessage.sent_by.isnot(None)).all()):
        uid = by_name.get((m.sent_by or "").strip().lower())
        if uid:
            ev.append((uid, m.lead_id, "message", _day(m.ts), m.channel or ""))
    for n in (db.query(CMLeadNotificationLog.sent_by, CMLeadNotificationLog.lead_id, CMLeadNotificationLog.created_at,
                       CMLeadNotificationLog.notification_type)
              .filter(CMLeadNotificationLog.created_at >= start, CMLeadNotificationLog.created_at < end,
                      CMLeadNotificationLog.lead_id.isnot(None), CMLeadNotificationLog.sent_by.isnot(None)).all()):
        uid = by_name.get((n.sent_by or "").strip().lower())
        if uid:
            ev.append((uid, n.lead_id, "message", _day(n.created_at), n.notification_type or ""))
    return users, ev


def _admin(u: CMUser):
    if u.role != "admin":
        raise HTTPException(status_code=403, detail="Απαιτούνται δικαιώματα διαχειριστή")


@router.get("/stats")
def stats(date_from: Optional[str] = None, date_to: Optional[str] = None,
          current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    _admin(current_user)
    a, b, start, end = _range(date_from, date_to)
    users, ev = _events(db, start, end)
    days = [(a + timedelta(days=i)).isoformat() for i in range((b - a).days + 1)]
    per = {u.id: {"leads": set(), "by_day": defaultdict(set), "kinds": defaultdict(int)} for u in users}
    for uid, lid, kind, d, _ in ev:
        if uid not in per:
            continue
        per[uid]["leads"].add(lid)
        per[uid]["by_day"][d.isoformat()].add(lid)
        per[uid]["kinds"][kind] += 1
    all_ids = {lid for p_ in per.values() for lid in p_["leads"]}
    progs = {}
    if all_ids:
        for lid, prog in db.query(CMLead.id, CMLead.program).filter(CMLead.id.in_(list(all_ids))).all():
            progs[lid] = (prog or "").strip() or "Χωρίς πρόγραμμα"
    total_prog = defaultdict(int)
    rows = []
    for u in users:
        if not u.is_active and not per[u.id]["leads"]:
            continue
        p = per[u.id]
        bp = defaultdict(int)
        for lid in p["leads"]:
            bp[progs.get(lid, "Χωρίς πρόγραμμα")] += 1
        rows.append({"user_id": u.id, "name": u.full_name, "leads": len(p["leads"]),
                     "by_program": dict(sorted(bp.items(), key=lambda kv: -kv[1])),
                     "by_day": {d: len(v) for d, v in p["by_day"].items()},
                     "kinds": {k: p["kinds"].get(k, 0) for k in KINDS}})
    rows.sort(key=lambda r: -r["leads"])
    all_leads = {lid for _, lid, *_ in ev}
    if all_leads:
        for lid, prog in db.query(CMLead.id, CMLead.program).filter(CMLead.id.in_(list(all_leads))).all():
            total_prog[(prog or "").strip() or "Χωρίς πρόγραμμα"] += 1
    return {"from": a.isoformat(), "to": b.isoformat(), "days": days, "rows": rows, "unique_leads": len(all_leads),
            "by_program": dict(sorted(total_prog.items(), key=lambda kv: -kv[1])),
            "note": "Οι αλλαγές status/reminder καταγράφονται από την ενεργοποίηση της δυνατότητας και μετά· σχόλια και μηνύματα φαίνονται και για παλαιότερες ημέρες."}


@router.get("/detail")
def detail(user_id: int, date_from: Optional[str] = None, date_to: Optional[str] = None, day: Optional[str] = None,
           current_user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    """Which leads a consultant processed (optionally one day)."""
    _admin(current_user)
    if day:
        date_from = date_to = day
    a, b, start, end = _range(date_from, date_to)
    _, ev = _events(db, start, end)
    agg = defaultdict(lambda: {"kinds": defaultdict(int), "last": None})
    for uid, lid, kind, d, det in ev:
        if uid != user_id:
            continue
        agg[lid]["kinds"][kind] += 1
        agg[lid]["last"] = max(agg[lid]["last"] or d, d)
    leads = {l.id: l for l in db.query(CMLead).filter(CMLead.id.in_(list(agg.keys()))).all()} if agg else {}
    out = []
    for lid, v in agg.items():
        l = leads.get(lid)
        out.append({"lead_id": lid, "name": l.name if l else f"#{lid}", "program": l.program if l else None,
                    "status": l.status if l else None, "kinds": dict(v["kinds"]), "last": v["last"].isoformat()})
    out.sort(key=lambda r: (r["last"], r["lead_id"]), reverse=True)
    return {"leads": out}
