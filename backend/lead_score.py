"""Lead scoring (0-100): how close a lead is to becoming a paying client.

Pure function + a background recompute used by the scheduler.  The score only decides
the ORDER consultants work leads in — it never blocks or sends anything.
"""
import json
import logging
from datetime import datetime, date
from typing import Optional

log = logging.getLogger(__name__)

HOT_MIN = 60
WARM_MIN = 30


def count_client_messages(transcript: Optional[str]) -> int:
    """How many messages the CLIENT wrote to ΕΡΜΗΣ (0 when they never replied)."""
    if not transcript:
        return 0
    try:
        data = json.loads(transcript)
    except (ValueError, TypeError):
        # plain-text transcript: count lines the client wrote
        up = transcript.upper()
        return up.count("ΠΕΛΑΤΗΣ:") + up.count("USER:")
    if isinstance(data, list):
        return sum(1 for m in data if isinstance(m, dict)
                   and str(m.get("role", "")).lower() in ("user", "client", "customer", "πελάτης"))
    return 0


def compute_score(lead, has_business_profile: bool = False, today: Optional[date] = None,
                  now: Optional[datetime] = None) -> int:
    today = today or date.today()
    now = now or datetime.utcnow()
    status = (lead.status or "NEW LEAD").upper()
    if status in ("CANCEL", "DEAL") or getattr(lead, "do_not_contact", False) and status == "CANCEL":
        return 0
    if (lead.ermis_status or "") == "ineligible":
        return 0

    s = 0
    # ΕΡΜΗΣ engagement — the strongest signal
    est = lead.ermis_status or ""
    msgs = count_client_messages(lead.ermis_transcript)
    if est == "eligible":
        s += 40
    elif est == "in_progress":
        s += 5
    if msgs >= 1:
        s += 20
    if msgs >= 4:
        s += 10

    # data quality / ability to reach & qualify
    if lead.afm:
        s += 8
    if has_business_profile:
        s += 7
    if lead.phone:
        s += 5
    else:
        s -= 10
    if not lead.phone and not lead.email:
        s -= 20

    # pipeline status set by consultants
    s += {"ACTIVE": 20, "HOT": 15, "CALL": 10, "WORKED": 3}.get(status, 0)

    # freshness: new leads are worth calling first
    created = lead.created_at or now
    age_days = max(0, (now - created).days)
    if age_days <= 1:
        s += 10
    elif age_days <= 3:
        s += 6
    elif age_days <= 7:
        s += 2
    elif age_days > 14:
        s -= 10

    # a reminder that is due/overdue means "call now"
    nd = lead.next_call_date
    if nd and nd <= today and status not in ("CANCEL", "DEAL"):
        s += 8

    return max(0, min(100, s))


def score_label(score: Optional[int]) -> str:
    if score is None:
        return ""
    if score >= HOT_MIN:
        return "hot"
    if score >= WARM_MIN:
        return "warm"
    return "cold"


def recompute_all_scores(session_factory, chunk: int = 500) -> int:
    """Recompute `score` for every open lead; returns how many rows changed."""
    from sqlalchemy import update
    from models_cases import CMLead, CMBusinessProfile
    changed = 0
    with session_factory() as db:
        afms = {a for (a,) in db.query(CMBusinessProfile.afm).all() if a}
        last_id = 0
        while True:
            rows = (db.query(CMLead)
                    .filter(CMLead.id > last_id)
                    .order_by(CMLead.id).limit(chunk).all())
            if not rows:
                break
            for l in rows:
                new = compute_score(l, has_business_profile=bool(l.afm and l.afm in afms))
                if new != l.score:
                    # core UPDATE that leaves updated_at untouched
                    db.execute(update(CMLead).where(CMLead.id == l.id)
                               .values(score=new, updated_at=CMLead.updated_at))
                    changed += 1
            db.commit()
            last_id = rows[-1].id
            db.expire_all()
    return changed
