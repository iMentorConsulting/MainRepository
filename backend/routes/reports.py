from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session
from sqlalchemy import func
from database import get_db
from models import Booking, Unit, Expense, Loan
import expense_alloc as _alloc
from auth_utils import get_tenant
from typing import Optional
from datetime import date, timedelta
from calendar import monthrange

router = APIRouter(prefix="/reports", tags=["reports"])


def _scope_unit_ids(db, tenant: str, unit_ids: Optional[str], property_id: Optional[int]) -> Optional[str]:
    """An explicit unit selection wins; otherwise a property narrows reports to its units."""
    if unit_ids or not property_id:
        return unit_ids
    from routes.properties import property_unit_ids
    ids = property_unit_ids(db, tenant, property_id)
    return ",".join(str(i) for i in ids) if ids else "0"


def _loan_installment_sum(loans, from_date, to_date):
    """Return total loan installments active during the date range."""
    total = 0.0
    d = from_date.replace(day=1)
    while d <= to_date:
        _, last = monthrange(d.year, d.month)
        month_end = date(d.year, d.month, last)
        for loan in loans:
            if loan.start_date <= month_end and (loan.end_date is None or loan.end_date >= d):
                total += loan.monthly_installment
        d = date(d.year + 1, 1, 1) if d.month == 12 else date(d.year, d.month + 1, 1)
    return round(total, 2)


@router.get("/dashboard")
def dashboard_stats(db: Session = Depends(get_db), tenant: str = Depends(get_tenant)):
    today = date.today()

    arrivals_today = db.query(Booking).filter(
        Booking.tenant == tenant,
        Booking.check_in == today,
        Booking.status.in_(["confirmed", "pending"]),
    ).count()

    departures_today = db.query(Booking).filter(
        Booking.tenant == tenant,
        Booking.check_out == today,
        Booking.status == "confirmed",
    ).count()

    currently_occupied = db.query(Booking).filter(
        Booking.tenant == tenant,
        Booking.check_in <= today,
        Booking.check_out > today,
        Booking.status == "confirmed",
    ).count()

    total_units = db.query(Unit).filter(Unit.tenant == tenant, Unit.is_active == True).count()
    occupancy_rate = round(currently_occupied / total_units * 100, 1) if total_units else 0

    month_start = today.replace(day=1)
    monthly_revenue = (
        db.query(func.sum(Booking.total_price))
        .filter(
            Booking.tenant == tenant,
            Booking.check_in >= month_start,
            Booking.check_in <= today,
            Booking.status == "confirmed",
        )
        .scalar() or 0.0
    )

    upcoming = db.query(Booking).filter(
        Booking.tenant == tenant,
        Booking.check_in > today,
        Booking.status.in_(["confirmed", "pending"]),
    ).count()

    return {
        "today": today.isoformat(),
        "arrivals_today": arrivals_today,
        "departures_today": departures_today,
        "currently_occupied": currently_occupied,
        "total_units": total_units,
        "occupancy_rate": occupancy_rate,
        "upcoming_bookings": upcoming,
        "monthly_revenue": round(float(monthly_revenue), 2),
    }


@router.get("/occupancy")
def occupancy_report(
    from_date: date = Query(...),
    to_date: date = Query(...),
    unit_id: Optional[int] = None,
    unit_ids: Optional[str] = None,
    property_id: Optional[int] = None,
    db: Session = Depends(get_db),
    tenant: str = Depends(get_tenant),
):
    unit_ids = _scope_unit_ids(db, tenant, unit_ids, property_id)
    total_days = (to_date - from_date).days
    if total_days <= 0:
        return {"error": "Μη έγκυρο εύρος ημερομηνιών"}

    units_q = db.query(Unit).filter(Unit.tenant == tenant, Unit.is_active == True)
    if unit_ids:
        ids = [int(i) for i in unit_ids.split(',') if i.strip()]
        if ids:
            units_q = units_q.filter(Unit.id.in_(ids))
    elif unit_id:
        units_q = units_q.filter(Unit.id == unit_id)
    units = units_q.order_by(Unit.name).all()

    results = []
    for u in units:
        bkgs = db.query(Booking).filter(
            Booking.unit_id == u.id,
            Booking.tenant == tenant,
            Booking.status == "confirmed",
            Booking.check_out > from_date,
            Booking.check_in < to_date,
        ).all()

        occupied = 0
        rev = 0.0
        net = 0.0
        for b in bkgs:
            b_start = max(b.check_in, from_date)
            b_end = min(b.check_out, to_date)
            occupied += (b_end - b_start).days
            rev += b.total_price
            net += b.total_price - b.commission

        results.append({
            "unit_id": u.id,
            "unit_name": u.name,
            "unit_type": u.type,
            "total_days": total_days,
            "occupied_days": occupied,
            "free_days": total_days - occupied,
            "occupancy_rate": round(occupied / total_days * 100, 1),
            "total_revenue": round(rev, 2),
            "net_revenue": round(net, 2),
            "bookings_count": len(bkgs),
        })

    # --- Per-unit expense and loan attribution ---
    all_expenses = _alloc.overlapping(db.query(Expense).filter(Expense.tenant == tenant), Expense,
                                      from_date, to_date).all()
    exp_by_unit: dict = {}
    exp_by_type: dict = {}
    exp_unassigned = 0.0
    for e in all_expenses:
        amt = _alloc.share(e, from_date, to_date)  # only the part relating to the report period
        if e.unit_id:
            exp_by_unit[e.unit_id] = exp_by_unit.get(e.unit_id, 0.0) + amt
        elif e.unit_type:
            exp_by_type[e.unit_type] = exp_by_type.get(e.unit_type, 0.0) + amt
        else:
            exp_unassigned += amt

    all_loans = db.query(Loan).filter(Loan.tenant == tenant).all()
    loans_by_unit: dict = {}
    loans_by_type: dict = {}
    for loan in all_loans:
        if loan.unit_id:
            loans_by_unit.setdefault(loan.unit_id, []).append(loan)
        elif loan.unit_type:
            loans_by_type.setdefault(loan.unit_type, []).append(loan)

    # Count active units per type so type costs are split equally
    units_per_type: dict = {}
    for r in results:
        t = r["unit_type"]
        if t:
            units_per_type[t] = units_per_type.get(t, 0) + 1

    for r in results:
        uid = r["unit_id"]
        utype = r["unit_type"]
        n = units_per_type.get(utype, 1) or 1
        # Direct unit costs
        ue = round(exp_by_unit.get(uid, 0.0), 2)
        ul = _loan_installment_sum(loans_by_unit.get(uid, []), from_date, to_date)
        # Prorated type costs (equal share per unit of that type)
        tes = round(exp_by_type.get(utype, 0.0) / n, 2) if utype else 0.0
        tls = round(_loan_installment_sum(loans_by_type.get(utype, []), from_date, to_date) / n, 2) if utype else 0.0
        r["unit_expenses"] = round(ue + tes, 2)
        r["unit_loan_payments"] = round(ul + tls, 2)
        r["unit_profit"] = round(r["net_revenue"] - r["unit_expenses"] - r["unit_loan_payments"], 2)
        r["direct_expenses"] = ue
        r["shared_expense_share"] = tes
        r["direct_loans"] = ul
        r["shared_loan_share"] = tls

    total_expenses_all = round(sum(e.amount for e in all_expenses), 2)
    total_loans_all = _loan_installment_sum(all_loans, from_date, to_date)

    avg_occ = round(sum(r["occupancy_rate"] for r in results) / len(results), 1) if results else 0
    return {
        "from_date": from_date.isoformat(),
        "to_date": to_date.isoformat(),
        "units": results,
        "summary": {
            "total_units": len(results),
            "avg_occupancy_rate": avg_occ,
            "total_revenue": round(sum(r["total_revenue"] for r in results), 2),
            "total_net_revenue": round(sum(r["net_revenue"] for r in results), 2),
            "total_expenses": total_expenses_all,
            "total_loan_payments": total_loans_all,
            "unassigned_expenses": round(exp_unassigned, 2),
        },
    }


@router.get("/by-channel")
def by_channel(
    from_date: date = Query(...),
    to_date: date = Query(...),
    unit_ids: Optional[str] = None,
    property_id: Optional[int] = None,
    db: Session = Depends(get_db),
    tenant: str = Depends(get_tenant),
):
    unit_ids = _scope_unit_ids(db, tenant, unit_ids, property_id)
    bkgs_q = db.query(Booking).filter(
        Booking.tenant == tenant,
        Booking.status == "confirmed",
        Booking.check_in >= from_date,
        Booking.check_in < to_date,
    )
    if unit_ids:
        ids = [int(i) for i in unit_ids.split(',') if i.strip()]
        if ids:
            bkgs_q = bkgs_q.filter(Booking.unit_id.in_(ids))
    bookings = bkgs_q.all()

    channels: dict = {}
    for b in bookings:
        ch = b.channel
        if ch not in channels:
            channels[ch] = {"channel": ch, "bookings_count": 0, "total_nights": 0, "total_revenue": 0.0, "total_commission": 0.0, "net_revenue": 0.0}
        nights = (b.check_out - b.check_in).days
        channels[ch]["bookings_count"] += 1
        channels[ch]["total_nights"] += nights
        channels[ch]["total_revenue"] += b.total_price
        channels[ch]["total_commission"] += b.commission
        channels[ch]["net_revenue"] += b.total_price - b.commission

    data = []
    for c in channels.values():
        c["total_revenue"] = round(c["total_revenue"], 2)
        c["total_commission"] = round(c["total_commission"], 2)
        c["net_revenue"] = round(c["net_revenue"], 2)
        data.append(c)

    return {
        "from_date": from_date.isoformat(),
        "to_date": to_date.isoformat(),
        "channels": data,
        "total_bookings": len(bookings),
        "total_revenue": round(sum(b.total_price for b in bookings), 2),
        "total_net_revenue": round(sum(b.total_price - b.commission for b in bookings), 2),
    }


@router.get("/financial")
def financial_report(
    from_date: date = Query(...),
    to_date: date = Query(...),
    group_by: str = Query("month"),
    unit_ids: Optional[str] = None,
    property_id: Optional[int] = None,
    db: Session = Depends(get_db),
    tenant: str = Depends(get_tenant),
):
    unit_ids = _scope_unit_ids(db, tenant, unit_ids, property_id)
    bkgs_q = db.query(Booking).filter(
        Booking.tenant == tenant,
        Booking.status == "confirmed",
        Booking.check_in >= from_date,
        Booking.check_in < to_date,
    )
    if unit_ids:
        ids = [int(i) for i in unit_ids.split(',') if i.strip()]
        if ids:
            bkgs_q = bkgs_q.filter(Booking.unit_id.in_(ids))
    bookings = bkgs_q.all()

    groups: dict = {}

    def _add_to_group(key, label, nights_n, revenue, commission, count_booking):
        if key not in groups:
            groups[key] = {"key": key, "label": label, "bookings_count": 0, "nights": 0, "total_revenue": 0.0, "total_commission": 0.0, "net_revenue": 0.0}
        if count_booking:
            groups[key]["bookings_count"] += 1
        groups[key]["nights"] += nights_n
        groups[key]["total_revenue"] += revenue
        groups[key]["total_commission"] += commission
        groups[key]["net_revenue"] += revenue - commission

    for b in bookings:
        total_nights = (b.check_out - b.check_in).days
        if total_nights <= 0:
            continue

        if group_by == "month":
            # Split booking nights (and prorated revenue) across calendar months
            cur = b.check_in
            first = True
            while cur < b.check_out:
                yr, mo = cur.year, cur.month
                next_month = date(yr + 1, 1, 1) if mo == 12 else date(yr, mo + 1, 1)
                seg_end = min(b.check_out, next_month)
                nights_here = (seg_end - cur).days
                frac = nights_here / total_nights
                _add_to_group(
                    cur.strftime("%Y-%m"), cur.strftime("%m/%Y"),
                    nights_here, b.total_price * frac, b.commission * frac,
                    count_booking=first,
                )
                first = False
                cur = seg_end
        elif group_by == "week":
            # Split booking nights across ISO calendar weeks
            cur = b.check_in
            first = True
            while cur < b.check_out:
                # advance to end of this Mon-Sun week
                days_to_monday = (7 - cur.weekday()) % 7 or 7
                next_week = cur + timedelta(days=days_to_monday)
                seg_end = min(b.check_out, next_week)
                nights_here = (seg_end - cur).days
                frac = nights_here / total_nights
                _add_to_group(
                    cur.strftime("%Y-W%W"), f"Εβδ. {cur.strftime('%W')}/{cur.year}",
                    nights_here, b.total_price * frac, b.commission * frac,
                    count_booking=first,
                )
                first = False
                cur = seg_end
        else:
            # Channel grouping — no time split
            _add_to_group(
                b.channel, b.channel,
                total_nights, b.total_price, b.commission,
                count_booking=True,
            )

    data = []
    for g in sorted(groups.values(), key=lambda x: x["key"]):
        g["avg_stay"] = round(g["nights"] / g["bookings_count"], 1) if g["bookings_count"] else 0
        g["total_revenue"] = round(g["total_revenue"], 2)
        g["total_commission"] = round(g["total_commission"], 2)
        g["net_revenue"] = round(g["net_revenue"], 2)
        data.append(g)

    # Include expense totals per period
    last_day = to_date - timedelta(days=1)
    expenses = _alloc.overlapping(db.query(Expense).filter(Expense.tenant == tenant), Expense,
                                  from_date, last_day).all()
    key_fn = ((lambda d: d.strftime("%Y-%m")) if group_by == "month"
              else (lambda d: d.strftime("%Y-W%W")) if group_by == "week" else (lambda d: "all"))
    exp_groups: dict = {}
    for e in expenses:  # spread over the days the expense relates to
        for key, amt in _alloc.by_key(e, from_date, last_day, key_fn).items():
            exp_groups[key] = exp_groups.get(key, 0.0) + amt
    exp_groups = {k: round(v, 2) for k, v in exp_groups.items()}

    for g in data:
        g["total_expenses"] = exp_groups.get(g["key"], 0.0)
        g["profit"] = round(g["net_revenue"] - g["total_expenses"], 2)

    total_expenses = round(sum(exp_groups.values()), 2)
    total_net = round(sum(g["net_revenue"] for g in data), 2)
    units_q = db.query(Unit).filter(Unit.tenant == tenant, Unit.is_active == True)
    if unit_ids:
        ids = [int(i) for i in unit_ids.split(',') if i.strip()]
        if ids:
            units_q = units_q.filter(Unit.id.in_(ids))
    total_units = units_q.count()

    return {
        "from_date": from_date.isoformat(),
        "to_date": to_date.isoformat(),
        "group_by": group_by,
        "total_units": total_units,
        "data": data,
        "totals": {
            "total_revenue": round(sum(g["total_revenue"] for g in data), 2),
            "total_net_revenue": total_net,
            "total_expenses": total_expenses,
            "total_profit": round(total_net - total_expenses, 2),
        },
    }


@router.get("/price-analytics")
def price_analytics(
    from_date: date = Query(...),
    to_date: date = Query(...),
    group_by: str = Query("month"),
    unit_ids: Optional[str] = None,
    property_id: Optional[int] = None,
    db: Session = Depends(get_db),
    tenant: str = Depends(get_tenant),
):
    unit_ids = _scope_unit_ids(db, tenant, unit_ids, property_id)
    bkgs_q = db.query(Booking).filter(
        Booking.tenant == tenant,
        Booking.status == "confirmed",
        Booking.check_in >= from_date,
        Booking.check_in < to_date,
    )
    if unit_ids:
        ids = [int(i) for i in unit_ids.split(',') if i.strip()]
        if ids:
            bkgs_q = bkgs_q.filter(Booking.unit_id.in_(ids))
    bookings = bkgs_q.all()

    CHANNEL_LABELS = {
        'booking': 'Booking.com', 'airbnb': 'Airbnb', 'direct': 'Απευθείας',
        'oga': 'ΟΓΑ', 'social_tourism': 'Κοιν.Τουρισμός', 'other': 'Άλλο',
    }

    def _add_price_group(key, label, nights_n, revenue, count_booking):
        if key not in groups:
            groups[key] = {"key": key, "label": label, "bookings_count": 0, "total_nights": 0, "total_revenue": 0.0}
        if count_booking:
            groups[key]["bookings_count"] += 1
        groups[key]["total_nights"] += nights_n
        groups[key]["total_revenue"] += revenue

    groups: dict = {}
    for b in bookings:
        total_nights = (b.check_out - b.check_in).days
        if total_nights <= 0:
            continue

        if group_by == "month":
            cur = b.check_in
            first = True
            while cur < b.check_out:
                yr, mo = cur.year, cur.month
                next_month = date(yr + 1, 1, 1) if mo == 12 else date(yr, mo + 1, 1)
                seg_end = min(b.check_out, next_month)
                nights_here = (seg_end - cur).days
                frac = nights_here / total_nights
                _add_price_group(
                    cur.strftime("%Y-%m"), cur.strftime("%m/%Y"),
                    nights_here, b.total_price * frac, count_booking=first,
                )
                first = False
                cur = seg_end
        elif group_by == "week":
            cur = b.check_in
            first = True
            while cur < b.check_out:
                days_to_monday = (7 - cur.weekday()) % 7 or 7
                next_week = cur + timedelta(days=days_to_monday)
                seg_end = min(b.check_out, next_week)
                nights_here = (seg_end - cur).days
                frac = nights_here / total_nights
                _add_price_group(
                    cur.strftime("%Y-W%W"), f"Εβδ.{cur.strftime('%W')}/{cur.year}",
                    nights_here, b.total_price * frac, count_booking=first,
                )
                first = False
                cur = seg_end
        else:
            key = b.channel
            _add_price_group(
                key, CHANNEL_LABELS.get(key, key),
                total_nights, b.total_price, count_booking=True,
            )

    data = []
    for g in sorted(groups.values(), key=lambda x: x["key"]):
        g["avg_price_per_night"] = round(g["total_revenue"] / g["total_nights"], 2) if g["total_nights"] > 0 else 0
        g["total_revenue"] = round(g["total_revenue"], 2)
        data.append(g)

    total_nights = sum((b.check_out - b.check_in).days for b in bookings if (b.check_out - b.check_in).days > 0)
    total_rev = sum(b.total_price for b in bookings)
    overall = round(total_rev / total_nights, 2) if total_nights > 0 else 0

    return {
        "from_date": from_date.isoformat(),
        "to_date": to_date.isoformat(),
        "group_by": group_by,
        "data": data,
        "overall_avg_price_per_night": overall,
    }
