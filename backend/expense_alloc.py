"""
Expense allocation by the period an expense relates to.

A bill is issued on `date` but may cover another period (an August electricity bill issued in October,
or 28/07–28/08). When `period_from`/`period_to` are set, reports count the expense in that period,
split by days; otherwise it counts on its issue date, as before.
"""
from datetime import date, timedelta

from sqlalchemy import and_, or_


def period_of(e) -> tuple:
    """(first, last) day the expense relates to, inclusive."""
    if getattr(e, "period_from", None) and getattr(e, "period_to", None):
        return e.period_from, e.period_to
    return e.date, e.date


def share(e, start: date, end: date) -> float:
    """Part of the expense that falls in [start, end] (inclusive), proportional to days."""
    a, b = period_of(e)
    lo, hi = max(a, start), min(b, end)
    if lo > hi:
        return 0.0
    return e.amount * ((hi - lo).days + 1) / ((b - a).days + 1)


def overlapping(query, model, start: date, end: date):
    """Filter a query to expenses whose period (or issue date, if none) touches [start, end]."""
    return query.filter(or_(
        and_(model.period_from.isnot(None), model.period_to.isnot(None),
             model.period_from <= end, model.period_to >= start),
        and_(or_(model.period_from.is_(None), model.period_to.is_(None)),
             model.date >= start, model.date <= end),
    ))


def by_key(e, start: date, end: date, key_fn) -> dict:
    """{key: amount} spreading the expense over its days within [start, end], grouped by key_fn(day)."""
    a, b = period_of(e)
    total_days = (b - a).days + 1
    out: dict = {}
    d = max(a, start)
    last = min(b, end)
    per_day = e.amount / total_days
    while d <= last:
        k = key_fn(d)
        out[k] = out.get(k, 0.0) + per_day
        d += timedelta(days=1)
    return out
