import logging
from datetime import datetime, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from database import get_db
from models_cases import CMLeadAssignmentRule, CMUser, CMLead
from auth_cases import get_current_user

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/cm/lead-assignment", tags=["cm-lead-assignment"])


class RuleIn(BaseModel):
    program_category: Optional[str] = None
    consultant_id: int
    weight: int = 1
    sort_order: int = 0


class RulesBatchIn(BaseModel):
    rules: List[RuleIn]


def pick_consultant_from_rules(
    program_category: Optional[str],
    db: Session,
    canonical_fallback: Optional[str] = None,
) -> Optional[CMUser]:
    """
    Weighted round-robin: find the active rule with the lowest assignment_count/weight ratio.
    Lookup order:
      1. Exact match on program_category
      2. canonical_fallback (e.g. "ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ" when program is "ΤΑΜΕΙΟ ΜΙΚΡΟΠΙΣΤΩΣΕΩΝ"),
         only tried when it differs from program_category
      3. Catch-all rules (program_category IS NULL)
    Returns the CMUser to assign to, and increments that rule's assignment_count.
    Returns None if no rules are configured for this program.
    """
    def _query(cat):
        return (
            db.query(CMLeadAssignmentRule)
            .filter(
                CMLeadAssignmentRule.is_active == True,
                CMLeadAssignmentRule.program_category == cat,
            )
            .all()
        )

    rules = _query(program_category)
    log.info("[auto-assign] exact query program_category=%r → %d rules", program_category, len(rules))
    if not rules and canonical_fallback and canonical_fallback != program_category:
        rules = _query(canonical_fallback)
        log.info("[auto-assign] canonical_fallback=%r → %d rules", canonical_fallback, len(rules))
    if not rules:
        rules = _query(None)
        log.info("[auto-assign] catch-all → %d rules", len(rules))
    if not rules:
        log.warning("[auto-assign] no rules found for program_category=%r", program_category)
        return None

    best = min(rules, key=lambda r: (r.assignment_count / max(r.weight, 1), r.id))
    consultant = db.query(CMUser).filter(CMUser.id == best.consultant_id).first()
    if not consultant:
        log.warning("[auto-assign] rule %s consultant_id=%s not found", best.id, best.consultant_id)
        return None
    best.assignment_count += 1
    log.info("[auto-assign] selected rule id=%s program=%r → consultant %s (count now %s)", best.id, best.program_category, consultant.full_name, best.assignment_count)
    return consultant


@router.get("/rules")
def list_rules(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Απαιτούνται δικαιώματα διαχειριστή")
    rules = (
        db.query(CMLeadAssignmentRule)
        .order_by(
            CMLeadAssignmentRule.program_category.nullslast(),
            CMLeadAssignmentRule.sort_order,
            CMLeadAssignmentRule.id,
        )
        .all()
    )
    return [
        {
            "id": r.id,
            "program_category": r.program_category,
            "consultant_id": r.consultant_id,
            "consultant_name": r.consultant.full_name if r.consultant else None,
            "weight": r.weight,
            "is_active": r.is_active,
            "assignment_count": r.assignment_count,
            "sort_order": r.sort_order,
        }
        for r in rules
    ]


@router.put("/rules")
def save_rules(
    body: RulesBatchIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Απαιτούνται δικαιώματα διαχειριστή")

    existing = {
        (r.program_category, r.consultant_id): r.assignment_count
        for r in db.query(CMLeadAssignmentRule).all()
    }

    db.query(CMLeadAssignmentRule).delete()

    for item in body.rules:
        count = existing.get((item.program_category or None, item.consultant_id), 0)
        db.add(CMLeadAssignmentRule(
            program_category=item.program_category or None,
            consultant_id=item.consultant_id,
            weight=max(1, item.weight),
            is_active=True,
            assignment_count=count,
            sort_order=item.sort_order,
        ))

    db.commit()
    return {"saved": len(body.rules)}


@router.post("/reset-counts")
def reset_counts(
    program_category: Optional[str] = None,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Απαιτούνται δικαιώματα διαχειριστή")
    q = db.query(CMLeadAssignmentRule)
    if program_category is not None:
        q = q.filter(CMLeadAssignmentRule.program_category == program_category)
    updated = q.update({"assignment_count": 0})
    db.commit()
    return {"reset": updated}


def _rule_consultants(db: Session) -> dict:
    out: dict = {}
    for r in db.query(CMLeadAssignmentRule).filter(CMLeadAssignmentRule.is_active == True).all():
        out.setdefault(r.program_category, set()).add(r.consultant_id)
    return out


@router.get("/audit")
def audit_assignments(
    days: int = 14,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Leads created in the last N days whose consultant is NOT one of the consultants configured
    for the lead's program (e.g. a ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ lead assigned to a LEADER consultant)."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Απαιτούνται δικαιώματα διαχειριστή")
    since = datetime.utcnow() - timedelta(days=max(1, min(days, 90)))
    by_prog = _rule_consultants(db)
    leads = (db.query(CMLead)
             .filter(CMLead.created_at >= since, CMLead.assigned_agent_id.isnot(None),
                     CMLead.program.isnot(None), CMLead.status.notin_(["CANCEL", "DEAL"]))
             .order_by(CMLead.created_at.desc()).all())
    rows = []
    for l in leads:
        allowed = by_prog.get(l.program)
        if not allowed or l.assigned_agent_id in allowed:
            continue
        names = [u.full_name for u in db.query(CMUser).filter(CMUser.id.in_(allowed)).all()]
        rows.append({
            "id": l.id, "name": l.name, "program": l.program, "program_title": l.program_title,
            "source": l.source, "status": l.status,
            "assigned_name": l.assigned_name, "auto": l.auto_assigned_at is not None,
            "created_at": l.created_at.isoformat() + "Z" if l.created_at else None,
            "should_be": names,
        })
    return {"days": days, "count": len(rows), "leads": rows}


class AuditFix(BaseModel):
    lead_ids: List[int]


@router.post("/audit/fix")
def audit_fix(
    body: AuditFix,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Re-assign the given leads through the rules of their own program (weighted round-robin)."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Απαιτούνται δικαιώματα διαχειριστή")
    from models_cases import CMLeadComment
    fixed = 0
    for lid in body.lead_ids[:300]:
        l = db.query(CMLead).filter(CMLead.id == lid).first()
        if not l or not l.program:
            continue
        old = l.assigned_name
        u = pick_consultant_from_rules(l.program, db)
        if not u:
            continue
        l.assigned_agent_id, l.assigned_name = u.id, u.full_name
        l.auto_assigned_at = datetime.utcnow()
        db.add(CMLeadComment(lead_id=l.id, author_name="Έλεγχος αναθέσεων",
                             content=f"Επανάθεση από {old or '—'} σε {u.full_name} βάσει κανόνα για «{l.program}»."))
        fixed += 1
    db.commit()
    return {"fixed": fixed}


@router.get("/my-notifications")
def my_notifications(
    since: Optional[str] = None,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    since_dt = None
    if since:
        try:
            since_dt = datetime.fromisoformat(since.replace("Z", "+00:00").replace("+00:00", ""))
        except ValueError:
            since_dt = None

    if since_dt is None:
        since_dt = datetime.utcnow() - timedelta(hours=24)

    leads = (
        db.query(CMLead)
        .filter(
            CMLead.assigned_agent_id == current_user.id,
            CMLead.auto_assigned_at != None,
            CMLead.auto_assigned_at >= since_dt,
        )
        .order_by(CMLead.auto_assigned_at.desc())
        .limit(20)
        .all()
    )
    return [
        {
            "id": l.id,
            "name": l.name,
            "program": l.program,
            "program_title": l.program_title,
            "status": l.status,
            "auto_assigned_at": l.auto_assigned_at.isoformat() if l.auto_assigned_at else None,
        }
        for l in leads
    ]
