import os
import logging
from datetime import datetime, date
from typing import List, Optional

import requests
from fastapi import APIRouter, Depends, HTTPException, Header
from sqlalchemy.orm import Session
from sqlalchemy import func as sa_func
from pydantic import BaseModel

from database import get_db, fmt_dt
from models_cases import (
    CMCase, CMUser, CMPortalAssignment, CMPortalAssignmentRequest,
    CMBusinessProfile, CMBusinessActivity, CMBusinessMatchedProgram,
    CMLeadComment,
)
from auth_cases import get_current_user

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/cm/portal-integration", tags=["cm-portal-integration"])

PORTAL_CASES_API_URL = os.getenv(
    "LOGISTIS_PORTAL_CASES_URL", "https://logistis.i-mentor.gr/api/external/cases"
)
PORTAL_ASSIGNMENT_REQUEST_URL = os.getenv(
    "LOGISTIS_ASSIGNMENT_REQUEST_URL", "https://logistis.i-mentor.gr/api/external/assignment-requests"
)
BUSINESS_LOOKUP_URL = os.getenv(
    "LOGISTIS_BUSINESSES_URL", "https://logistis.i-mentor.gr/api/external/businesses"
)


def _shared_secret() -> str:
    return os.getenv("IMENTOR_PORTAL_API_KEY", "")


# Map a CM user's full name (e.g. "Στριλιγκά Ελευθερία") to the short consultant
# code used across the leads page (e.g. "ELEFTHERIA"), for consistency.
_FULLNAME_TO_SHORT = {
    "Ελευθερία": "ELEFTHERIA",
    "Χρήστος": "CHRISTOS",
    "Βάλλια": "VALLIA", "Βάλια": "VALLIA",
    "Στέλλα": "STELLA",
    "Σοφία": "SOFIA",
    "Χάρης": "HARIS",
}


def _short_consultant(full_name: Optional[str]) -> Optional[str]:
    if not full_name:
        return full_name
    for greek, code in _FULLNAME_TO_SHORT.items():
        if greek in full_name:
            return code
    return full_name


def _verify_portal_key(x_api_key: Optional[str] = Header(None)):
    expected = _shared_secret()
    if not expected or x_api_key != expected:
        raise HTTPException(status_code=401, detail="Μη έγκυρο API key")


def _assignment_to_dict(a: CMPortalAssignment) -> dict:
    return {
        "id": a.id,
        "case_number": a.case_number,
        "afm": a.afm,
        "onomasia": a.onomasia,
        "phone": a.phone,
        "email": a.email,
        "accountant_office": a.accountant_office,
        "case_type": a.case_type,
        "description": a.description,
        "priority": a.priority,
        "program_title": a.program_title,
        "status": a.status,
        "cm_case_id": a.cm_case_id,
        "created_at": fmt_dt(a.created_at),
    }


_PROGRAM_CATEGORY_MAP = [
    ("ΜΙΚΡΟΠΙΣΤΩΣ", "ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ"),
    ("LEADER",      "LEADER"),
    ("ΕΣΠΑ",        "ΕΣΠΑ"),
    ("ΔΥΠΑ",        "ΔΥΠΑ"),
    ("ΟΑΕΔ",        "ΔΥΠΑ"),
    ("ΑΝΑΚΑΙΝΙΖ",   "ΑΝΑΚΑΙΝΙΖΩ"),
]


def _map_program_category(program_title: Optional[str]) -> str:
    if not program_title:
        return "ΕΣΠΑ"
    import unicodedata as _ud
    # accent-insensitive ("Πρόσληψη" must match "ΠΡΟΣΛΗΨ")
    upper = "".join(c for c in _ud.normalize("NFD", program_title) if _ud.category(c) != "Mn").upper()
    # Hiring programs ("πρόσληψη/πρόσληψης…") have their own category and assignment rule.
    # LEADER titles that merely mention hiring stay LEADER.
    if "ΠΡΟΣΛΗΨ" in upper and "LEADER" not in upper:
        return "ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ"
    for keyword, category in _PROGRAM_CATEGORY_MAP:
        if keyword in upper:
            return category
    return "ΕΣΠΑ"


def _map_service_type(program_title: Optional[str]) -> Optional[str]:
    """Normalize the raw LOGISTIS programTitle to the canonical CM service
    type so it matches the vocabulary used elsewhere (e.g. the finance app
    sync), preventing duplicate-case mismatches on the same AFM + service."""
    if not program_title:
        return program_title
    if "ΜΙΚΡΟΠΙΣΤΩΣ" in program_title.upper():
        return "ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ"
    return program_title


# ── Portal status mapping ────────────────────────────────────────────────────
_CANCELLED_STATUSES = {"ΑΚΥΡΩΣΗ", "ΠΑΡΑΙΤΗΣΗ", "ΑΠΟΡΡΙΨΗ", "ΜΗ ΕΠΙΛΕΞΙΜΟΣ", "ΟΧΙ ΕΝΔΙΑΦΕΡΟΝ"}
_COMPLETED_STATUSES = {"ΟΛΟΚΛΗΡΩΜΕΝΗ ΥΠΟΘΕΣΗ"}


def map_status_to_portal(internal_status: str) -> str:
    if internal_status in _COMPLETED_STATUSES:
        return "COMPLETED"
    if internal_status in _CANCELLED_STATUSES:
        return "CANCELLED"
    return "IN_PROGRESS"


def _result_link(case: CMCase) -> Optional[str]:
    base = os.getenv("PORTAL_BASE_URL", "").rstrip("/")
    if not base:
        return None
    return f"{base}/cases/{case.id}"


def push_portal_status_update(case: CMCase, note: str = None, outcome: str = None) -> dict:
    """Notify the LOGISTIS Portal of a status change for a linked case.
    Safe to call for unlinked cases (no-op) — never raises.
    Returns a dict describing what happened, for diagnostics."""
    if not case.portal_case_number:
        return {"sent": False, "reason": "Η υπόθεση δεν είναι συνδεδεμένη με LOGISTIS (χωρίς portal_case_number)"}
    secret = _shared_secret()
    if not secret:
        return {"sent": False, "reason": "IMENTOR_PORTAL_API_KEY δεν έχει ρυθμιστεί"}
    portal_status = map_status_to_portal(case.status)
    body = {
        "externalRef": str(case.id),
        "status": portal_status,
    }
    if note:
        body["note"] = note
    due_date = getattr(case, "project_deadline", None) or getattr(case, "follow_up_date", None)
    if due_date:
        body["dueDate"] = due_date.isoformat()
    if portal_status == "COMPLETED" and outcome:
        body["outcome"] = outcome
    result_link = _result_link(case)
    if result_link:
        body["resultLink"] = result_link

    try:
        resp = requests.put(
            PORTAL_CASES_API_URL,
            json=body,
            headers={"x-api-key": secret},
            timeout=10,
        )
        if resp.status_code == 404:
            # externalRef not registered on the Portal side yet (e.g. accept call
            # happened before this mapping existed) — re-establish it via the
            # idempotent POST, then retry the status update.
            try:
                relink = requests.post(
                    PORTAL_CASES_API_URL,
                    json={
                        "afm": case.afm,
                        "externalRef": str(case.id),
                        "status": "ACCEPTED",
                        "note": "Επανασύνδεση externalRef από το Case Management",
                        **({"resultLink": result_link} if result_link else {}),
                    },
                    headers={"x-api-key": secret},
                    timeout=10,
                )
                if relink.ok:
                    resp = requests.put(
                        PORTAL_CASES_API_URL,
                        json=body,
                        headers={"x-api-key": secret},
                        timeout=10,
                    )
                else:
                    log.error("LOGISTIS Portal relink failed %s: %s", relink.status_code, relink.text[:300])
                    return {"sent": False, "reason": f"Relink HTTP {relink.status_code}: {relink.text[:300]}", "request": body, "url": PORTAL_CASES_API_URL}
            except Exception as exc:
                return {"sent": False, "reason": f"Relink error: {exc}", "request": body, "url": PORTAL_CASES_API_URL}

        if not resp.ok:
            log.error("LOGISTIS Portal status push failed %s: %s", resp.status_code, resp.text[:300])
            return {"sent": False, "reason": f"HTTP {resp.status_code}: {resp.text[:300]}", "request": body, "url": PORTAL_CASES_API_URL}
        return {"sent": True, "request": body, "url": PORTAL_CASES_API_URL, "response": resp.text[:300]}
    except Exception as exc:
        log.warning("LOGISTIS Portal status push error for case %s: %s", case.id, exc)
        return {"sent": False, "reason": str(exc), "request": body, "url": PORTAL_CASES_API_URL}


# ── Lead status sync (us → LOGISTIS Portal) ─────────────────────────────────

_LEAD_STATUS_TO_PORTAL = {
    "NEW LEAD": "ACCEPTED",
    "WORKED":   "IN_PROGRESS",
    "CALL":     "IN_PROGRESS",
    "HOT":      "IN_PROGRESS",
    "ACTIVE":   "IN_PROGRESS",
    "DEAL":     "COMPLETED",
    "CANCEL":   "CANCELLED",
}


def push_lead_status_to_logistis(lead, consultant_name: str = None) -> dict:
    """Notify LOGISTIS of a lead status change.
    Safe to call for any lead — skips silently when not linked to Logistis.
    Uses externalRef = 'lead-{id}' (registered when the assignment was accepted).
    """
    if not lead.portal_case_number:
        return {"sent": False, "reason": "lead has no portal_case_number"}
    secret = _shared_secret()
    if not secret:
        return {"sent": False, "reason": "IMENTOR_PORTAL_API_KEY not set"}

    portal_status = _LEAD_STATUS_TO_PORTAL.get(lead.status or "", "IN_PROGRESS")
    body: dict = {
        "externalRef": f"lead-{lead.id}",
        "status": portal_status,
        "externalStatus": lead.status or "",
    }
    # Include portal_case_number so Logistis can find old cases without externalRef
    # and auto-register the externalRef for future calls
    if lead.portal_case_number:
        try:
            body["portal_case_number"] = int(lead.portal_case_number)
        except (ValueError, TypeError):
            body["portal_case_number"] = lead.portal_case_number
    if consultant_name:
        body["note"] = f"Κατάσταση άλλαξε σε «{lead.status}» από {consultant_name}"

    try:
        resp = requests.put(
            PORTAL_CASES_API_URL,
            json=body,
            headers={"x-api-key": secret},
            timeout=10,
        )
        if not resp.ok:
            log.error("LOGISTIS lead status sync failed %s: %s | body=%s", resp.status_code, resp.text[:300], body)
            return {"sent": False, "reason": f"HTTP {resp.status_code}", "request": body}
        log.info("LOGISTIS lead status sync OK lead=%s status=%s→%s", lead.id, lead.status, portal_status)
        return {"sent": True, "request": body}
    except Exception as exc:
        log.warning("LOGISTIS lead status sync error lead=%s: %s", lead.id, exc)
        return {"sent": False, "reason": str(exc), "request": body}


# ── Inbound webhook (Portal → us) ────────────────────────────────────────────
class BusinessActivityIn(BaseModel):
    firmActCode: Optional[str] = None
    firmActDescr: Optional[str] = None
    firmActKind: Optional[str] = None


class MatchedProgramIn(BaseModel):
    title: Optional[str] = None
    status: Optional[str] = None


class CaseCreatedWebhook(BaseModel):
    event: str
    caseNumber: int
    afm: Optional[str] = None
    onomasia: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    accountantOffice: Optional[str] = None
    caseType: Optional[str] = None
    description: Optional[str] = None
    priority: Optional[str] = None
    programTitle: Optional[str] = None
    requestRef: Optional[str] = None
    # ΓΕΜΗ: ΕΡΜΗΣ already completed upstream + the exact program title
    ermis_completed: Optional[bool] = False
    program_exact_title: Optional[str] = None
    # Business profile — sourced from the LOGISTIS/ΑΑΔΕ cache, no new lookup
    commercialTitle: Optional[str] = None
    legalStatusDescr: Optional[str] = None
    regdate: Optional[str] = None
    doy: Optional[str] = None
    doyDescr: Optional[str] = None
    postalAddress: Optional[str] = None
    postalAddressNo: Optional[str] = None
    postalZipCode: Optional[str] = None
    postalAreaDescription: Optional[str] = None
    perifereia: Optional[str] = None
    klados: Optional[str] = None
    activities: Optional[List[BusinessActivityIn]] = None
    matchedPrograms: Optional[List[MatchedProgramIn]] = None
    # Optional explicit consultant chosen in LOGISTIS (any of these field names is accepted)
    assignToConsultant: Optional[str] = None
    consultant: Optional[str] = None
    consultantName: Optional[str] = None
    assignedConsultant: Optional[str] = None


class DocumentUploadedWebhook(BaseModel):
    event: str
    caseNumber: Optional[int] = None
    externalRef: Optional[str] = None
    afm: Optional[str] = None
    onomasia: Optional[str] = None
    category: Optional[str] = None
    fileName: Optional[str] = None
    dataUrl: Optional[str] = None
    uploadedByName: Optional[str] = None
    uploadedByRole: Optional[str] = None


class CommunicationLoggedWebhook(BaseModel):
    event: str
    afm: str
    onomasia: Optional[str] = None
    email: Optional[str] = None
    phone: Optional[str] = None
    programTitle: Optional[str] = None
    program_category: Optional[str] = None
    kind: Optional[str] = None
    channel: Optional[str] = None
    subject: Optional[str] = None
    comment: str
    leadStatus: Optional[str] = None
    reminderDate: Optional[str] = None
    sentByName: Optional[str] = None
    assignToConsultant: Optional[str] = None
    loggedAt: Optional[str] = None


class CaseStatusUpdateWebhook(BaseModel):
    event: str
    afm: str
    onomasia: Optional[str] = None
    service: str
    status: str
    comment: Optional[str] = None
    occurredAt: Optional[str] = None


# ── Business profile cache (AFM → ΑΑΔΕ data, sourced from LOGISTIS) ─────────
def _business_profile_to_dict(b: CMBusinessProfile) -> dict:
    return {
        "businessId": b.id,
        "afm": b.afm,
        "onomasia": b.onomasia,
        "commercialTitle": b.commercial_title,
        "legalStatusDescr": b.legal_status_descr,
        "regdate": b.regdate.isoformat() if b.regdate else None,
        "doy": b.doy,
        "doyDescr": b.doy_descr,
        "postalAddress": b.postal_address,
        "postalAddressNo": b.postal_address_no,
        "postalZipCode": b.postal_zip_code,
        "postalAreaDescription": b.postal_area_description,
        "perifereia": b.perifereia,
        "klados": b.klados,
        "activities": [
            {"firmActCode": a.firm_act_code, "firmActDescr": a.firm_act_descr, "firmActKind": a.firm_act_kind}
            for a in b.activities
        ],
        "matchedPrograms": [
            {"title": p.title, "status": p.status} for p in b.matched_programs
        ],
    }


def _upsert_business_profile(db: Session, data: dict) -> Optional[CMBusinessProfile]:
    """Create or update the cached CMBusinessProfile (+ activities/matchedPrograms)
    for an AFM, from either a case.created webhook payload or a
    POST /api/external/businesses response. Never triggers a new ΑΑΔΕ lookup —
    that only ever happens on the LOGISTIS side."""
    afm = (data.get("afm") or "").strip()
    if not afm:
        return None

    profile = db.query(CMBusinessProfile).filter(CMBusinessProfile.afm == afm).first()
    if not profile:
        profile = CMBusinessProfile(afm=afm)
        db.add(profile)

    profile.onomasia = data.get("onomasia") or profile.onomasia
    profile.commercial_title = data.get("commercialTitle") or profile.commercial_title
    profile.legal_status_descr = data.get("legalStatusDescr") or profile.legal_status_descr
    regdate = data.get("regdate")
    if regdate:
        try:
            profile.regdate = datetime.strptime(str(regdate)[:10], "%Y-%m-%d").date()
        except ValueError:
            pass
    profile.doy = data.get("doy") or profile.doy
    profile.doy_descr = data.get("doyDescr") or profile.doy_descr
    profile.postal_address = data.get("postalAddress") or profile.postal_address
    profile.postal_address_no = data.get("postalAddressNo") or profile.postal_address_no
    profile.postal_zip_code = data.get("postalZipCode") or profile.postal_zip_code
    profile.postal_area_description = data.get("postalAreaDescription") or profile.postal_area_description
    profile.perifereia = data.get("perifereia") or profile.perifereia
    profile.klados = data.get("klados") or profile.klados
    profile.updated_at = datetime.utcnow()
    db.flush()

    activities = data.get("activities")
    if activities is not None:
        profile.activities.clear()
        for act in activities:
            kind = act.get("firmActKind")
            profile.activities.append(CMBusinessActivity(
                firm_act_code=act.get("firmActCode"),
                firm_act_descr=act.get("firmActDescr"),
                firm_act_kind=str(kind) if kind is not None else None,
            ))

    matched_programs = data.get("matchedPrograms")
    if matched_programs is not None:
        profile.matched_programs.clear()
        for mp in matched_programs:
            profile.matched_programs.append(CMBusinessMatchedProgram(
                title=mp.get("title"),
                status=mp.get("status"),
            ))

    db.commit()
    db.refresh(profile)
    return profile


def _auto_accept_portal_assignment(assignment, target_user, db: Session, force: bool = False):
    """Auto-accept a CMPortalAssignment using the same logic as the manual accept endpoint."""
    import re as _re2
    from datetime import date as _date
    from models_cases import CMLead
    from routes.cm_leads import (normalize_afm, clean_email, clean_phone,
                                 find_gemi_lead, program_category_from_title,
                                 is_valid_program_title, _GEMI_STATUS_RANK)

    today = _date.today()
    link_tmpl = os.getenv("LOGISTIS_CASE_LINK_TEMPLATE", "https://logistis.i-mentor.gr/cases/{case_number}")
    portal_link = (link_tmpl.replace("{case_number}", str(assignment.case_number))
                   if assignment.case_number is not None else None)
    afm = normalize_afm(assignment.afm)

    _raw_prog_title = (assignment.program_exact_title or "").strip()
    prog_title = _raw_prog_title if is_valid_program_title(_raw_prog_title) else None
    if not prog_title and assignment.description and "—" in assignment.description:
        extracted = assignment.description.split("—", 1)[-1].strip()
        if len(extracted) > 5:
            prog_title = extracted
    if not prog_title and (assignment.program_title or "").strip() and len((assignment.program_title or "").strip()) > 10:
        prog_title = assignment.program_title.strip()
    prog_cat = program_category_from_title(prog_title) or _map_program_category(assignment.program_title)

    _TRANSCRIPT_SEP = "--- ΠΛΗΡΗΣ ΣΥΝΟΜΙΛΙΑ ΕΡΜΗ ---"
    _desc_summary = assignment.description or ""
    _desc_transcript = None
    if assignment.description and _TRANSCRIPT_SEP in assignment.description:
        _parts = assignment.description.split(_TRANSCRIPT_SEP, 1)
        _desc_summary = _parts[0].strip()
        _desc_transcript = _parts[1].strip() if len(_parts) > 1 else None

    existing = find_gemi_lead(db, afm, program_title=prog_title, program_category=prog_cat)
    _matched_existing = False

    if not existing and afm:
        _cands = db.query(CMLead).filter(
            CMLead.afm == afm,
            CMLead.status.notin_(["CANCEL", "DEAL"]),
        ).order_by(CMLead.id.asc()).all()
        if prog_title:
            _pt = prog_title.strip().lower()
            _by_title = [l for l in _cands if (l.program_title or "").strip().lower() == _pt]
            if _by_title:
                existing = max(_by_title, key=lambda l: _GEMI_STATUS_RANK.get(l.status or "", 0))
        if not existing and prog_cat and _cands:
            _by_cat = [l for l in _cands if (l.program or "") == prog_cat]
            if _by_cat:
                existing = max(_by_cat, key=lambda l: _GEMI_STATUS_RANK.get(l.status or "", 0))
        if existing:
            _matched_existing = True

    _notes_upper = (_desc_summary or "").upper()
    if existing:
        lead = existing
        new_status = "HOT" if assignment.ermis_completed else "NEW LEAD"
        if _GEMI_STATUS_RANK.get(lead.status or "", 0) < _GEMI_STATUS_RANK.get(new_status, 0):
            lead.status = new_status
        elif _matched_existing:
            lead.status = new_status
        # An existing lead that already has a consultant keeps them (otherwise every LOGISTIS
        # case.created would silently re-assign leads created by Pabbly/Meta/manual entry).
        # Only an explicit LOGISTIS priority consultant (force) overrides.
        if force or not lead.assigned_agent_id:
            lead.assigned_agent_id = target_user.id
            lead.assigned_name = target_user.full_name
            lead.auto_assigned_at = datetime.utcnow()
        lead.name = lead.name or assignment.onomasia or f"ΓΕΜΗ {afm}"
        lead.phone = lead.phone or clean_phone(assignment.phone)
        lead.email = lead.email or clean_email(assignment.email)
        lead.program = lead.program or prog_cat
        lead.program_title = lead.program_title or prog_title
        lead.service_type = lead.service_type or prog_title or _map_service_type(assignment.program_title) or assignment.case_type
        _all_text = " ".join(filter(None, [lead.notes, _desc_summary])).upper()
        if _re2.search(r'\bFB\b', _all_text):
            lead.source = "Facebook"
        elif _re2.search(r'\bTIKTOK\b', _all_text):
            lead.source = "TikTok"
        elif not _matched_existing:
            lead.source = lead.source or ("LOGISTIS ΓΕΜΗ" if assignment.ermis_completed else "LOGISTIS")
        lead.notes = lead.notes or _desc_summary or None
        lead.ermis_transcript = lead.ermis_transcript or _desc_transcript
        lead.next_call_date = lead.next_call_date or today
        lead.portal_case_number = assignment.case_number
        lead.portal_case_link = portal_link
        lead.accountant_office = assignment.accountant_office or lead.accountant_office
    else:
        lead = CMLead(
            name=assignment.onomasia or assignment.afm or f"Ανάθεση #{assignment.case_number}",
            afm=afm,
            phone=clean_phone(assignment.phone),
            email=clean_email(assignment.email),
            program=prog_cat,
            program_title=prog_title,
            service_type=prog_title or _map_service_type(assignment.program_title) or assignment.case_type,
            status="HOT" if assignment.ermis_completed else "NEW LEAD",
            assigned_agent_id=target_user.id,
            assigned_name=target_user.full_name,
            auto_assigned_at=datetime.utcnow(),
            source=("Facebook" if _re2.search(r'\bFB\b', _notes_upper)
                    else "TikTok" if _re2.search(r'\bTIKTOK\b', _notes_upper)
                    else ("LOGISTIS ΓΕΜΗ" if assignment.ermis_completed else "LOGISTIS")),
            notes=_desc_summary or None,
            ermis_transcript=_desc_transcript,
            next_call_date=today,
            portal_case_number=assignment.case_number,
            portal_case_link=portal_link,
            accountant_office=assignment.accountant_office,
        )
        db.add(lead)

    db.flush()
    try:
        from models_cases import CMLeadComment
        db.add(CMLeadComment(
            lead_id=lead.id, author_name="Αυτόματη ανάθεση",
            content=(f"LOGISTIS case #{assignment.case_number} · πρόγραμμα {prog_cat or '—'} · "
                     + (f"{'υπάρχον lead — ο σύμβουλος διατηρήθηκε: ' if existing and not (force or lead.assigned_name == target_user.full_name) else 'ανατέθηκε στον/στην '}{lead.assigned_name}"))))
    except Exception:
        pass
    assignment.status = "auto-accepted"
    assignment.cm_lead_id = lead.id
    assignment.resolved_at = datetime.utcnow()
    db.commit()

    # Register externalRef with Logistis (same as manual accept_assignment)
    secret = _shared_secret()
    if secret:
        try:
            requests.post(
                PORTAL_CASES_API_URL,
                json={
                    "afm": assignment.afm,
                    "externalRef": f"lead-{lead.id}",
                    "status": "ACCEPTED",
                    "note": f"Αυτόματη ανάθεση lead από το Case Management ({target_user.full_name})",
                },
                headers={"x-api-key": secret},
                timeout=10,
            )
        except Exception as _exc:
            log.warning("LOGISTIS Portal auto-accept push error for lead %s: %s", lead.id, _exc)


# Consultants whose explicit assignment from LOGISTIS must be honoured (it overrides the
# round-robin assignment rules).  Each entry = name tokens that must all appear in the
# name LOGISTIS sends AND in the CM user's full_name (accent/case/order-insensitive).
_PRIORITY_CONSULTANTS = [("ΖΑΧΑΡΙΑΣ", "ΦΑΡΣΑΡΗΣ")]


def _norm_tokens(s: Optional[str]) -> set:
    import unicodedata as _ud
    t = "".join(c for c in _ud.normalize("NFD", s or "") if _ud.category(c) != "Mn").upper()
    return {w for w in t.replace(",", " ").split() if w}


def _find_priority_consultant(db, name: Optional[str]):
    """Return the CMUser for a LOGISTIS-supplied consultant name when it is one of the
    priority consultants; otherwise None (normal assignment rules apply)."""
    toks = _norm_tokens(name)
    if not toks:
        return None
    for pair in _PRIORITY_CONSULTANTS:
        if set(pair) <= toks:
            for u in db.query(CMUser).all():
                if set(pair) <= _norm_tokens(u.full_name):
                    return u
            log.warning("[portal-webhook] priority consultant %r sent by LOGISTIS but no matching CM user", name)
    return None


def _handle_case_created(payload: CaseCreatedWebhook, db: Session) -> dict:
    assignment = CMPortalAssignment(
        case_number=payload.caseNumber,
        afm=payload.afm,
        onomasia=payload.onomasia,
        phone=payload.phone,
        email=payload.email,
        accountant_office=payload.accountantOffice,
        case_type=payload.caseType,
        description=payload.description,
        priority=payload.priority,
        program_title=payload.programTitle,
        ermis_completed=bool(payload.ermis_completed),
        program_exact_title=payload.program_exact_title,
        status="pending",
    )
    db.add(assignment)
    db.commit()
    db.refresh(assignment)

    if payload.afm:
        _upsert_business_profile(db, {
            "afm": payload.afm,
            "onomasia": payload.onomasia,
            "commercialTitle": payload.commercialTitle,
            "legalStatusDescr": payload.legalStatusDescr,
            "regdate": payload.regdate,
            "doy": payload.doy,
            "doyDescr": payload.doyDescr,
            "postalAddress": payload.postalAddress,
            "postalAddressNo": payload.postalAddressNo,
            "postalZipCode": payload.postalZipCode,
            "postalAreaDescription": payload.postalAreaDescription,
            "perifereia": payload.perifereia,
            "klados": payload.klados,
            "activities": [a.dict() for a in payload.activities] if payload.activities is not None else None,
            "matchedPrograms": [p.dict() for p in payload.matchedPrograms] if payload.matchedPrograms is not None else None,
        })

    if payload.requestRef:
        try:
            req = db.query(CMPortalAssignmentRequest).filter(
                CMPortalAssignmentRequest.id == int(payload.requestRef)
            ).first()
        except (TypeError, ValueError):
            req = None
        if req:
            req.status = "fulfilled"
            req.case_number = payload.caseNumber
            req.cm_assignment_id = assignment.id
            db.commit()

    # Explicit consultant from LOGISTIS (priority consultants) beats the assignment rules
    _requested = (payload.assignToConsultant or payload.consultant
                  or payload.consultantName or payload.assignedConsultant)
    try:
        _prio = _find_priority_consultant(db, _requested)
        if _prio:
            _auto_accept_portal_assignment(assignment, _prio, db, force=True)
            log.info("[portal-webhook] case.created assignment_id=%s → explicit consultant %s (from LOGISTIS: %r)",
                     assignment.id, _prio.full_name, _requested)
            return {"message": "OK", "id": assignment.id, "auto_accepted": True,
                    "assigned_to": _prio.full_name}
    except Exception as _exc:
        log.error("[portal-webhook] explicit-consultant assign failed for assignment %s: %s", assignment.id, _exc)

    # Auto-assign: if assignment rules are configured for this program, accept immediately
    _prog_cat_for_assign = _map_program_category(payload.programTitle)
    try:
        from routes.cm_lead_assignment import pick_consultant_from_rules
        auto_consultant = pick_consultant_from_rules(_prog_cat_for_assign, db)
        if auto_consultant:
            _auto_accept_portal_assignment(assignment, auto_consultant, db)
            log.info(
                "[portal-webhook] case.created auto-accepted assignment_id=%s → consultant=%s",
                assignment.id, auto_consultant.full_name,
            )
            return {"message": "OK", "id": assignment.id, "auto_accepted": True,
                    "assigned_to": auto_consultant.full_name}
    except Exception as _exc:
        db.rollback()
        log.exception("[portal-webhook] auto-assign failed for assignment %s (category=%r): %s",
                      assignment.id, _prog_cat_for_assign, _exc)

    return {"message": "OK", "id": assignment.id}


def _handle_document_uploaded(payload: DocumentUploadedWebhook, db: Session) -> dict:
    case = None
    if payload.externalRef:
        try:
            case = db.query(CMCase).filter(CMCase.id == int(payload.externalRef)).first()
        except (TypeError, ValueError):
            case = None
    if not case and payload.caseNumber:
        case = db.query(CMCase).filter(CMCase.portal_case_number == payload.caseNumber).first()

    if not case:
        log.warning(
            "LOGISTIS document.uploaded: no matching case for caseNumber=%s externalRef=%s",
            payload.caseNumber, payload.externalRef,
        )
        return {"message": "OK", "matched": False}

    if not payload.dataUrl:
        log.warning("LOGISTIS document.uploaded: missing dataUrl for case %s", case.id)
        return {"message": "OK", "matched": True, "saved": False}

    import base64
    import re as _re
    m = _re.match(r"^data:([^;]+);base64,(.+)$", payload.dataUrl, _re.DOTALL)
    if not m:
        log.warning("LOGISTIS document.uploaded: malformed dataUrl for case %s", case.id)
        return {"message": "OK", "matched": True, "saved": False}
    mime_type, b64data = m.group(1), m.group(2)
    try:
        data = base64.b64decode(b64data)
    except Exception as exc:
        log.warning("LOGISTIS document.uploaded: base64 decode failed for case %s: %s", case.id, exc)
        return {"message": "OK", "matched": True, "saved": False}

    if len(data) > 20 * 1024 * 1024:
        log.warning("LOGISTIS document.uploaded: file too large for case %s", case.id)
        return {"message": "OK", "matched": True, "saved": False}

    actual_name = payload.fileName or "document"
    uploaded_by = payload.uploadedByName
    if uploaded_by and payload.uploadedByRole:
        role_label = "Λογιστής" if payload.uploadedByRole.upper() == "ACCOUNTANT" else payload.uploadedByRole
        uploaded_by = f"{uploaded_by} — {role_label}"

    drive_id = None
    file_data_db = None
    try:
        from drive_storage import upload_case_document
        drive_id = upload_case_document(
            content=data,
            filename=actual_name,
            mime_type=mime_type,
            program_category=case.program_category or "Άλλο",
            case_id=case.id,
            client_name=case.client_name or "client",
        )
    except Exception:
        file_data_db = data

    from sqlalchemy import text as _sqlt
    db.execute(_sqlt("""
        INSERT INTO cm_documents
            (case_id, name, document_type, status, uploaded_by,
             uploaded_by_client, file_data, mime_type, drive_file_id, upload_source, created_at)
        VALUES
            (:case_id, :name, :document_type, 'pending', :uploaded_by,
             FALSE, :file_data, :mime_type, :drive_file_id, 'logistis_accountant', NOW())
    """), {
        "case_id": case.id,
        "name": actual_name,
        "document_type": payload.category,
        "uploaded_by": uploaded_by,
        "file_data": file_data_db,
        "mime_type": mime_type,
        "drive_file_id": drive_id,
    })
    db.commit()
    return {"message": "OK", "matched": True, "saved": True, "case_id": case.id}


def _handle_communication_logged(payload: CommunicationLoggedWebhook, db: Session) -> dict:
    from models_cases import CMLead
    afm = (payload.afm or "").strip()
    if not afm:
        return {"found": False, "reason": "missing afm"}

    prog_cat = (payload.program_category or "").strip()

    log.info(
        "[comm.logged] MATCH INPUT afm=%r programTitle=%r prog_cat=%r subject=%r comment_preview=%r",
        afm, payload.programTitle, prog_cat, payload.subject, (payload.comment or "")[:80],
    )

    q = db.query(CMLead).filter(
        CMLead.afm == afm,
        CMLead.status != "CANCEL",
    )
    candidates = q.order_by(CMLead.id.desc()).all()
    log.info(
        "[comm.logged] candidates (%d): %s",
        len(candidates),
        [(l.id, l.program_title, l.program) for l in candidates],
    )

    lead = None
    if payload.programTitle and candidates:
        pt = payload.programTitle.strip().lower()
        by_title = [l for l in candidates if (l.program_title or "").strip().lower() == pt]
        log.info("[comm.logged] by_title search pt=%r → found=%d", pt, len(by_title))
        if by_title:
            lead = by_title[0]
            log.info("[comm.logged] REUSING lead_id=%s via title match", lead.id)
        # If programTitle was provided but didn't match, do NOT fall back to
        # prog_cat — a different programTitle means a different program, so a
        # new lead must be created even when prog_cat is the same broad category.

    if lead is None and not payload.programTitle and prog_cat and candidates:
        # Only fall back to program-category matching when no programTitle was
        # sent (Logistis gave us no title to distinguish programs).
        by_cat = [l for l in candidates if (l.program or "") == prog_cat]
        log.info("[comm.logged] by_cat search prog_cat=%r → found=%d", prog_cat, len(by_cat))
        if by_cat:
            lead = by_cat[0]
            log.info("[comm.logged] REUSING lead_id=%s via prog_cat match", lead.id)

    created = False
    if lead is None:
        from models_cases import LEAD_STATUSES
        initial_status = (
            payload.leadStatus
            if payload.leadStatus and payload.leadStatus in LEAD_STATUSES
            else "NEW LEAD"
        )
        # Resolve consultant for assignment (new lead only)
        # Priority: auto-assignment rules > assignToConsultant from Logistis
        assigned_id = None
        assigned_name = None
        _effective_prog_cat = prog_cat or _map_program_category(payload.programTitle)
        try:
            _prio = _find_priority_consultant(db, payload.assignToConsultant)
            if _prio:
                assigned_id = _prio.id
                assigned_name = _prio.full_name
                log.info("[portal-webhook] communication.logged: explicit consultant %s from LOGISTIS", assigned_name)
            else:
                from routes.cm_lead_assignment import pick_consultant_from_rules
                auto_consultant = pick_consultant_from_rules(_effective_prog_cat, db)
                if auto_consultant:
                    assigned_id = auto_consultant.id
                    assigned_name = auto_consultant.full_name
                    log.info(
                        "[portal-webhook] communication.logged: auto-assigned lead to %s via rules (prog_cat=%r)",
                        assigned_name, _effective_prog_cat,
                    )
        except Exception as _exc:
            log.error("[portal-webhook] communication.logged: auto-assign rules error: %s", _exc)

        if assigned_id is None and payload.assignToConsultant:
            consultant_user = db.query(CMUser).filter(
                CMUser.full_name == payload.assignToConsultant
            ).first()
            if consultant_user:
                assigned_id = consultant_user.id
                assigned_name = consultant_user.full_name
            else:
                log.warning(
                    "[portal-webhook] communication.logged: assignToConsultant=%r not found",
                    payload.assignToConsultant,
                )
        lead = CMLead(
            name=payload.onomasia or afm,
            afm=afm,
            phone=payload.phone or None,
            email=payload.email or None,
            program=prog_cat or _map_program_category(payload.programTitle),
            program_title=payload.programTitle or None,
            service_type=payload.programTitle or None,
            status=initial_status,
            assigned_agent_id=assigned_id,
            assigned_name=assigned_name,
            auto_assigned_at=datetime.utcnow() if assigned_id else None,
            source="Logistis",
            notes=None,
            next_call_date=(
                datetime.strptime(payload.reminderDate[:10], "%Y-%m-%d").date()
                if payload.reminderDate else date.today()
            ),
        )
        db.add(lead)
        db.flush()
        created = True
        log.info("[portal-webhook] communication.logged: created lead_id=%s afm=%s assigned_to=%s",
                 lead.id, afm, assigned_name)

    # Append comment/activity to the lead's timeline
    author = payload.sentByName or "Logistis"
    db.add(CMLeadComment(
        lead_id=lead.id,
        user_id=None,
        author_name=author,
        content=payload.comment,
    ))

    if not created:
        # Optionally update status — Logistis sends CM's own status strings verbatim
        if payload.leadStatus:
            from models_cases import LEAD_STATUSES
            if payload.leadStatus in LEAD_STATUSES:
                lead.status = payload.leadStatus
            else:
                log.warning("[portal-webhook] communication.logged: unknown leadStatus=%r", payload.leadStatus)

        # Optionally update reminder/follow-up date
        if payload.reminderDate:
            try:
                lead.next_call_date = datetime.strptime(payload.reminderDate[:10], "%Y-%m-%d").date()
            except ValueError:
                log.warning("[portal-webhook] communication.logged: invalid reminderDate=%s", payload.reminderDate)

    db.commit()
    if created:
        log.info("[portal-webhook] communication.logged: lead created lead_id=%s afm=%s", lead.id, afm)
    else:
        log.info("[portal-webhook] communication.logged: updated lead_id=%s afm=%s", lead.id, afm)
    return {"found": not created, "created": created, "lead_id": lead.id}


# In-memory ring buffer of recent inbound webhook hits (diagnostic; lost on restart)
_recent_webhook_hits: list = []


def _record_hit(**kw) -> None:
    kw["at"] = datetime.utcnow().isoformat() + "Z"
    _recent_webhook_hits.insert(0, kw)
    del _recent_webhook_hits[50:]


def _strip_accents_upper(s: str) -> str:
    import unicodedata
    nfkd = unicodedata.normalize("NFD", s)
    return "".join(c for c in nfkd if not unicodedata.combining(c)).upper()


def _handle_case_status_update(payload: CaseStatusUpdateWebhook, db: Session) -> dict:
    from models_cases import CMCaseStatusHistory, CMMessage
    from pipelines import PIPELINES, get_all_statuses_for_program

    afm = (payload.afm or "").strip()
    if not afm:
        return {"found": False, "reason": "missing afm"}

    # Map incoming service label to internal program_category key
    service_norm = _strip_accents_upper(payload.service or "")
    program_category = None
    for key, val in PIPELINES.items():
        if _strip_accents_upper(key) == service_norm or _strip_accents_upper(val.get("label", "")) == service_norm:
            program_category = key
            break

    if program_category is None:
        log.warning("[portal-webhook] case.status_update: unknown service=%r", payload.service)
        return {"found": False, "reason": f"unknown service: {payload.service!r}"}

    # Find most recent case by AFM + program_category
    case = (
        db.query(CMCase)
        .filter(CMCase.afm == afm, CMCase.program_category == program_category)
        .order_by(CMCase.id.desc())
        .first()
    )
    if case is None:
        log.info("[portal-webhook] case.status_update: no case found afm=%r program=%r", afm, program_category)
        return {"found": False}

    # Map incoming status string to the exact internal status
    all_statuses = get_all_statuses_for_program(program_category)
    incoming_norm = _strip_accents_upper(payload.status or "")
    matched_status = next((s for s in all_statuses if _strip_accents_upper(s) == incoming_norm), None)

    if matched_status is None:
        log.warning(
            "[portal-webhook] case.status_update: status=%r not in pipeline %r",
            payload.status, program_category,
        )
        return {"found": True, "case_id": case.id, "updated": False, "reason": f"unknown status: {payload.status!r}"}

    old_status = case.status
    case.status = matched_status
    case.status_changed_at = datetime.utcnow()

    db.add(CMCaseStatusHistory(
        case_id=case.id,
        from_status=old_status,
        to_status=matched_status,
        changed_at=datetime.utcnow(),
        changed_by="Logistis (webhook)",
    ))

    if payload.comment:
        db.add(CMMessage(
            case_id=case.id,
            content=f"[Logistis] {payload.comment}",
            is_internal=True,
            author_name="Logistis",
        ))

    db.commit()
    log.info(
        "[portal-webhook] case.status_update: case_id=%s afm=%r %r → %r",
        case.id, afm, old_status, matched_status,
    )
    return {"found": True, "case_id": case.id, "updated": True, "new_status": matched_status}


def _norm_event(ev) -> str:
    return (ev or "").strip().lower().replace("_", ".").replace(" ", ".").replace("-", ".")


@router.post("/webhook")
def receive_portal_webhook(
    payload: dict,
    x_api_key: Optional[str] = Header(None),
    db: Session = Depends(get_db),
):
    # Auth checked inline (not via Depends) so auth failures are also logged.
    event = payload.get("event")
    log.info("[portal-webhook] INBOUND keys=%s event=%r afm=%s caseNumber=%s hasKey=%s",
             list(payload.keys()), event, payload.get("afm"), payload.get("caseNumber"), bool(x_api_key))
    secret = _shared_secret()
    if not secret or x_api_key != secret:
        reason = "no IMENTOR_PORTAL_API_KEY set on CM" if not secret else ("no key sent" if not x_api_key else "key mismatch")
        log.warning("[portal-webhook] AUTH FAILED (%s)", reason)
        _record_hit(event=event, keys=list(payload.keys()), auth_ok=False, outcome=f"401 {reason}")
        raise HTTPException(status_code=401, detail="Μη έγκυρο API key")

    ev = _norm_event(event)
    # Be tolerant of event-name variants; also treat a case-shaped payload with no
    # event as case.created so a slightly different sender still works.
    is_case = ev in ("case.created", "case.create", "casecreated", "assignment.created", "new.case") \
        or (not ev and payload.get("caseNumber") is not None)
    if is_case:
        try:
            data = CaseCreatedWebhook(**{**payload, "event": event or "case.created"})
        except Exception as exc:
            log.error("[portal-webhook] case.created invalid payload: %s | raw=%s", exc, str(payload)[:500])
            raise HTTPException(status_code=400, detail=f"Μη έγκυρο payload: {exc}")
        res = _handle_case_created(data, db)
        log.info("[portal-webhook] case.created → assignment id=%s stored (status=pending)", res.get("id"))
        _record_hit(event=event, keys=list(payload.keys()), auth_ok=True, outcome=f"assignment #{res.get('id')} pending")
        return res
    if ev in ("document.uploaded", "document.upload", "documentuploaded"):
        try:
            data = DocumentUploadedWebhook(**{**payload, "event": event or "document.uploaded"})
        except Exception as exc:
            log.error("[portal-webhook] document.uploaded invalid payload: %s", exc)
            raise HTTPException(status_code=400, detail=f"Μη έγκυρο payload: {exc}")
        return _handle_document_uploaded(data, db)
    if ev in ("communication.logged", "communication.log", "communicationlogged"):
        try:
            data = CommunicationLoggedWebhook(**{**payload, "event": event or "communication.logged"})
        except Exception as exc:
            log.error("[portal-webhook] communication.logged invalid payload: %s", exc)
            raise HTTPException(status_code=400, detail=f"Μη έγκυρο payload: {exc}")
        res = _handle_communication_logged(data, db)
        _record_hit(event=event, keys=list(payload.keys()), auth_ok=True,
                    outcome=f"communication.logged found={res.get('found')}")
        return res
    if ev in ("case.status.update", "case.status_update", "casestatusupdate"):
        try:
            data = CaseStatusUpdateWebhook(**{**payload, "event": event or "case.status_update"})
        except Exception as exc:
            log.error("[portal-webhook] case.status_update invalid payload: %s", exc)
            raise HTTPException(status_code=400, detail=f"Μη έγκυρο payload: {exc}")
        res = _handle_case_status_update(data, db)
        _record_hit(event=event, keys=list(payload.keys()), auth_ok=True,
                    outcome=f"case.status_update found={res.get('found')} updated={res.get('updated')}")
        return res
    log.warning("[portal-webhook] UNSUPPORTED event=%r (keys=%s)", event, list(payload.keys()))
    _record_hit(event=event, keys=list(payload.keys()), auth_ok=True, outcome="400 unsupported event")
    raise HTTPException(status_code=400, detail=f"Μη υποστηριζόμενο event: {event!r}")


@router.get("/webhook-log")
def webhook_log(current_user: CMUser = Depends(get_current_user)):
    """Diagnostic: the last inbound webhook hits (event, keys, auth result, outcome)
    so you can confirm whether LOGISTIS is actually reaching CM and why it failed."""
    return {"hits": _recent_webhook_hits}


# ── Outbound assignment requests (us → Portal) ───────────────────────────────
class AssignmentRequestIn(BaseModel):
    email: str
    program: str
    note: Optional[str] = None


def _assignment_request_to_dict(r: CMPortalAssignmentRequest) -> dict:
    return {
        "id": r.id,
        "email": r.email,
        "program": r.program,
        "note": r.note,
        "requested_by": r.requested_by,
        "status": r.status,
        "portal_response": r.portal_response,
        "case_number": r.case_number,
        "cm_assignment_id": r.cm_assignment_id,
        "created_at": fmt_dt(r.created_at),
    }


@router.post("/assignment-requests")
def create_assignment_request(
    req: AssignmentRequestIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Ask the LOGISTIS Accountant Portal to route a specific client/program
    assignment to the Case Management app, by email + program."""
    record = CMPortalAssignmentRequest(
        email=req.email.strip(),
        program=req.program,
        note=req.note,
        requested_by=current_user.full_name,
        status="sent",
    )
    db.add(record)
    db.commit()
    db.refresh(record)

    secret = _shared_secret()
    if not secret:
        record.status = "failed"
        record.portal_response = "IMENTOR_PORTAL_API_KEY δεν έχει ρυθμιστεί"
        db.commit()
        return _assignment_request_to_dict(record)

    try:
        resp = requests.post(
            PORTAL_ASSIGNMENT_REQUEST_URL,
            json={
                "email": record.email,
                "programTitle": record.program,
                "requestRef": str(record.id),
                "requestedBy": record.requested_by,
                **({"note": record.note} if record.note else {}),
            },
            headers={"x-api-key": secret},
            timeout=10,
        )
        if resp.ok:
            record.portal_response = resp.text[:300]
        else:
            record.status = "failed"
            record.portal_response = f"HTTP {resp.status_code}: {resp.text[:300]}"
            log.error("LOGISTIS assignment request failed %s: %s", resp.status_code, resp.text[:300])
    except Exception as exc:
        record.status = "failed"
        record.portal_response = str(exc)
        log.warning("LOGISTIS assignment request error: %s", exc)

    db.commit()
    db.refresh(record)
    return _assignment_request_to_dict(record)


@router.get("/assignment-requests")
def list_assignment_requests(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rows = (
        db.query(CMPortalAssignmentRequest)
        .order_by(CMPortalAssignmentRequest.created_at.desc())
        .limit(50)
        .all()
    )
    return [_assignment_request_to_dict(r) for r in rows]


# ── Business profile lookup/creation (us → LOGISTIS) ─────────────────────────
class BusinessLookupIn(BaseModel):
    afm: str
    email: Optional[str] = None
    phone: Optional[str] = None


@router.post("/businesses")
def lookup_or_create_business(
    payload: BusinessLookupIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Resolve a business by AFM. Returns the locally cached profile with no
    remote call if we already have it; otherwise asks LOGISTIS to create/look
    it up (their endpoint does exactly one ΑΑΔΕ lookup) and caches the result."""
    afm = payload.afm.strip()
    if not afm:
        raise HTTPException(status_code=400, detail="Το ΑΦΜ είναι υποχρεωτικό")

    existing = db.query(CMBusinessProfile).filter(CMBusinessProfile.afm == afm).first()
    if existing:
        return {"created": False, **_business_profile_to_dict(existing)}

    secret = _shared_secret()
    if not secret:
        raise HTTPException(status_code=500, detail="IMENTOR_PORTAL_API_KEY δεν έχει ρυθμιστεί")

    body = {"afm": afm}
    if payload.email:
        body["email"] = payload.email
    if payload.phone:
        body["phone"] = payload.phone

    try:
        resp = requests.post(
            BUSINESS_LOOKUP_URL,
            json=body,
            headers={"x-api-key": secret},
            timeout=15,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Σφάλμα επικοινωνίας με LOGISTIS: {exc}")

    if not resp.ok:
        log.error("LOGISTIS business lookup failed %s: %s", resp.status_code, resp.text[:300])
        raise HTTPException(status_code=502, detail=f"LOGISTIS HTTP {resp.status_code}: {resp.text[:300]}")

    data = resp.json()
    profile = _upsert_business_profile(db, data)
    if not profile:
        raise HTTPException(status_code=502, detail="Μη έγκυρη απάντηση από LOGISTIS (χωρίς afm)")
    return {"created": bool(data.get("created", True)), **_business_profile_to_dict(profile)}


# ── Agent-facing endpoints ───────────────────────────────────────────────────
def retry_pending_auto_assign(db: Session, min_age_seconds: int = 0) -> list:
    """Run the assignment rules for every PENDING portal assignment and return a per-item
    report.  `min_age_seconds` skips very fresh ones (the webhook is still handling them)."""
    from datetime import timedelta as _td
    from routes.cm_lead_assignment import pick_consultant_from_rules
    q = db.query(CMPortalAssignment).filter(CMPortalAssignment.status == "pending")
    if min_age_seconds:
        q = q.filter(CMPortalAssignment.created_at <= datetime.utcnow() - _td(seconds=min_age_seconds))
    results = []
    for a in q.order_by(CMPortalAssignment.id).all():
        cat = _map_program_category(a.program_title)
        row = {"id": a.id, "case_number": a.case_number, "program": a.program_title, "category": cat}
        try:
            user = pick_consultant_from_rules(cat, db)
            if not user:
                db.rollback()
                row["result"] = "no_rule"
            else:
                _auto_accept_portal_assignment(a, user, db)
                row["result"] = "assigned"
                row["assigned_to"] = user.full_name
        except Exception as exc:
            db.rollback()
            log.exception("[portal] retry-auto-assign failed for assignment %s", a.id)
            row["result"] = "error"
            row["error"] = f"{type(exc).__name__}: {exc}"[:300]
        results.append(row)
    return results


@router.post("/retry-auto-assign")
def retry_auto_assign(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Re-run the assignment rules for every PENDING portal assignment (admin only) and
    report, per assignment, who it was given to or exactly why it could not be."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    results = retry_pending_auto_assign(db)
    return {"processed": len(results), "results": results}


@router.get("/pending")
def list_pending(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rows = (
        db.query(CMPortalAssignment)
        .filter(CMPortalAssignment.status == "pending")
        .order_by(CMPortalAssignment.created_at.desc())
        .all()
    )
    return [_assignment_to_dict(a) for a in rows]


@router.get("/recent")
def list_recent(
    limit: int = 30,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Diagnostic: recent assignments regardless of status, so you can confirm
    whether LOGISTIS case.created webhooks are actually arriving."""
    rows = (
        db.query(CMPortalAssignment)
        .order_by(CMPortalAssignment.created_at.desc())
        .limit(min(max(1, limit), 100))
        .all()
    )
    counts = {}
    for s, c in db.query(CMPortalAssignment.status, sa_func.count(CMPortalAssignment.id)).group_by(CMPortalAssignment.status).all():
        counts[s] = c
    return {"total": sum(counts.values()), "by_status": counts,
            "items": [_assignment_to_dict(a) for a in rows]}


class AcceptAssignmentIn(BaseModel):
    assigned_to_id: Optional[int] = None   # if set, assign to this user instead of caller


@router.post("/{assignment_id}/accept")
def accept_assignment(
    assignment_id: int,
    req: AcceptAssignmentIn = AcceptAssignmentIn(),
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    a = db.query(CMPortalAssignment).filter(CMPortalAssignment.id == assignment_id).first()
    if not a:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκε η ανάθεση")
    if a.status != "pending":
        raise HTTPException(status_code=400, detail="Η ανάθεση έχει ήδη διεκπεραιωθεί")

    # Accepting a LOGISTIS assignment creates (or reuses) a LEAD: status NEW LEAD,
    # assigned to the chosen consultant (caller by default), today's date + reminder,
    # with a link back to the LOGISTIS case.
    from models_cases import CMLead
    from routes.cm_leads import (normalize_afm, clean_email, clean_phone,
                                 find_gemi_lead, program_category_from_title,
                                 _GEMI_STATUS_RANK)
    today = date.today()
    link_tmpl = os.getenv("LOGISTIS_CASE_LINK_TEMPLATE", "https://logistis.i-mentor.gr/cases/{case_number}")
    portal_link = link_tmpl.replace("{case_number}", str(a.case_number)) if a.case_number is not None else None
    afm = normalize_afm(a.afm)

    # Resolve the target consultant (may differ from the logged-in user).
    if req.assigned_to_id and req.assigned_to_id != current_user.id:
        target_user = db.query(CMUser).filter(CMUser.id == req.assigned_to_id).first()
        if not target_user:
            raise HTTPException(status_code=404, detail="Ο επιλεγμένος σύμβουλος δεν βρέθηκε")
    else:
        target_user = current_user
    consultant = target_user.full_name

    from routes.cm_leads import is_valid_program_title
    _raw_prog_title = (a.program_exact_title or "").strip()
    prog_title = _raw_prog_title if is_valid_program_title(_raw_prog_title) else None
    # Fallback 1: LOGISTIS embeds the exact program name in the description after an em-dash,
    # e.g. "Ανάθεση από λογιστή μέσω action page — Πρόγραμμα επιχορήγησης…"
    if not prog_title and a.description and "—" in a.description:
        extracted = a.description.split("—", 1)[-1].strip()
        if len(extracted) > 5:
            prog_title = extracted
    # Fallback 2: programTitle field from the webhook itself (may be the full program name)
    if not prog_title and (a.program_title or "").strip() and len((a.program_title or "").strip()) > 10:
        prog_title = a.program_title.strip()
    prog_cat = program_category_from_title(prog_title) or _map_program_category(a.program_title)

    # Split description into summary + full ERMIS transcript.
    # LOGISTIS embeds the transcript after "--- ΠΛΗΡΗΣ ΣΥΝΟΜΙΛΙΑ ΕΡΜΗ ---".
    _TRANSCRIPT_SEP = "--- ΠΛΗΡΗΣ ΣΥΝΟΜΙΛΙΑ ΕΡΜΗ ---"
    _desc_summary = a.description or ""
    _desc_transcript = None
    if a.description and _TRANSCRIPT_SEP in a.description:
        _parts = a.description.split(_TRANSCRIPT_SEP, 1)
        _desc_summary = _parts[0].strip()
        _desc_transcript = _parts[1].strip() if len(_parts) > 1 else None

    # Match priority:
    # 1. find_gemi_lead — LOGISTIS/ERMIS lead for this AFM + program (existing behaviour)
    # 2. Any non-CANCEL lead for this AFM + program that we sent our onboarding link to
    #    (e.g. old sheet lead that clicked the Viber/Email link and went through ERMIS)
    # 3. Create a brand-new lead if nothing matched
    existing = find_gemi_lead(db, afm, program_title=prog_title, program_category=prog_cat)
    _matched_existing_lead = False  # track whether we reused an existing sheet/manual lead

    if not existing and afm:
        # Look for an existing lead for this AFM + program that wasn't a LOGISTIS lead
        _cands = db.query(CMLead).filter(
            CMLead.afm == afm,
            CMLead.status.notin_(["CANCEL", "DEAL"]),
        ).order_by(CMLead.id.asc()).all()
        if prog_title:
            _pt = prog_title.strip().lower()
            _by_title = [l for l in _cands if (l.program_title or "").strip().lower() == _pt]
            if _by_title:
                existing = max(_by_title, key=lambda l: _GEMI_STATUS_RANK.get(l.status or "", 0))
        if not existing and prog_cat and _cands:
            _by_cat = [l for l in _cands if (l.program or "") == prog_cat]
            if _by_cat:
                existing = max(_by_cat, key=lambda l: _GEMI_STATUS_RANK.get(l.status or "", 0))
        if existing:
            _matched_existing_lead = True

    if existing:
        lead = existing
        # Upgrade to HOT when the client actually completed the ERMIS conversation,
        # otherwise bump back to NEW LEAD so it surfaces in the consultant's queue.
        new_status = "HOT" if a.ermis_completed else "NEW LEAD"
        if _GEMI_STATUS_RANK.get(lead.status or "", 0) < _GEMI_STATUS_RANK.get(new_status, 0):
            lead.status = new_status
        elif _matched_existing_lead:
            lead.status = new_status  # always upgrade/set for sheet leads
        lead.assigned_agent_id = target_user.id
        lead.assigned_name = consultant
        lead.name = lead.name or a.onomasia or f"ΓΕΜΗ {afm}"
        lead.phone = lead.phone or clean_phone(a.phone)
        lead.email = lead.email or clean_email(a.email)
        lead.program = lead.program or prog_cat
        lead.program_title = lead.program_title or prog_title
        lead.service_type = lead.service_type or prog_title or _map_service_type(a.program_title) or a.case_type
        import re as _re2
        # Social-media signals in notes/comments always beat LOGISTIS as source
        _all_text = " ".join(filter(None, [
            lead.notes, _desc_summary,
            *[c.content for c in getattr(lead, "comments", []) if c.content],
        ])).upper()
        if _re2.search(r'\bFB\b', _all_text):
            lead.source = "Facebook"
        elif _re2.search(r'\bTIKTOK\b', _all_text):
            lead.source = "TikTok"
        elif _matched_existing_lead:
            pass  # preserve original source (FB, sheet, etc.)
        else:
            lead.source = lead.source or ("LOGISTIS ΓΕΜΗ" if a.ermis_completed else "LOGISTIS")
        lead.notes = lead.notes or _desc_summary or None
        lead.ermis_transcript = lead.ermis_transcript or _desc_transcript
        lead.next_call_date = lead.next_call_date or today
        lead.portal_case_number = a.case_number
        lead.portal_case_link = portal_link
        lead.accountant_office = a.accountant_office or lead.accountant_office
    else:
        import re as _re2
        _notes_upper = (_desc_summary or "").upper()
        lead = CMLead(
            name=a.onomasia or a.afm or f"Ανάθεση #{a.case_number}",
            afm=afm,
            phone=clean_phone(a.phone),
            email=clean_email(a.email),
            program=prog_cat,
            program_title=prog_title,
            service_type=prog_title or _map_service_type(a.program_title) or a.case_type,
            status="HOT" if a.ermis_completed else "NEW LEAD",
            assigned_agent_id=target_user.id,
            assigned_name=consultant,
            source=("Facebook" if _re2.search(r'\bFB\b', _notes_upper)
                    else "TikTok" if _re2.search(r'\bTIKTOK\b', _notes_upper)
                    else ("LOGISTIS ΓΕΜΗ" if a.ermis_completed else "LOGISTIS")),
            notes=_desc_summary or None,
            ermis_transcript=_desc_transcript,
            next_call_date=today,
            portal_case_number=a.case_number,
            portal_case_link=portal_link,
            accountant_office=a.accountant_office or None,
        )
        db.add(lead)
    db.commit()
    db.refresh(lead)

    # Add a timeline comment so the agent can see exactly what happened
    _prog_note = f" [{prog_title}]" if prog_title else ""
    _status_note = "ολοκλήρωσε τη συνομιλία με τον ΕΡΜΗ ✅" if a.ermis_completed else "υπέβαλε αίτημα"
    _comment_text = (
        f"🔥 Ανάθεση LOGISTIS #{a.case_number}{_prog_note} — ο πελάτης {_status_note}. "
        f"Lead → {'HOT' if a.ermis_completed else 'NEW LEAD'}."
        + (f" (συνδέθηκε με υπάρχον lead)" if _matched_existing_lead else "")
    )
    db.add(CMLeadComment(
        lead_id=lead.id,
        user_id=target_user.id,
        author_name=consultant or "Σύστημα",
        content=_comment_text,
    ))

    a.status = "accepted"
    a.cm_lead_id = lead.id
    a.resolved_at = datetime.utcnow()
    db.commit()

    # Do NOT auto-start ΕΡΜΗΣ / send Viber-Email for LOGISTIS assignments: for ΓΕΜΗ
    # the conversation is already done, and for normal assignments the consultant
    # decides. (ΕΡΜΗΣ can still be started manually from the lead's expanded row.)

    # Best-effort: tell LOGISTIS the assignment was accepted (references the lead)
    secret = _shared_secret()
    if secret:
        try:
            payload = {
                "afm": a.afm,
                "externalRef": f"lead-{lead.id}",
                "status": "ACCEPTED",
                "note": f"Η ανάθεση παραλήφθηκε ως lead από το Case Management ({current_user.full_name})",
            }
            resp = requests.post(
                PORTAL_CASES_API_URL,
                json=payload,
                headers={"x-api-key": secret},
                timeout=10,
            )
            if not resp.ok:
                log.error("LOGISTIS Portal accept push failed %s: %s", resp.status_code, resp.text[:300])
        except Exception as exc:
            log.warning("LOGISTIS Portal accept push error for lead %s: %s", lead.id, exc)

    return {"message": "OK", "lead_id": lead.id}


@router.post("/{assignment_id}/dismiss")
def dismiss_assignment(
    assignment_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    a = db.query(CMPortalAssignment).filter(CMPortalAssignment.id == assignment_id).first()
    if not a:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκε η ανάθεση")
    if a.status != "pending":
        raise HTTPException(status_code=400, detail="Η ανάθεση έχει ήδη διεκπεραιωθεί")

    a.status = "dismissed"
    a.resolved_at = datetime.utcnow()
    db.commit()
    return {"message": "OK"}


@router.post("/cases/{case_id}/sync")
def sync_case_to_portal(
    case_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Manually re-push the current status/resultLink of a case to the LOGISTIS
    Portal. Returns diagnostic details about the attempted call — useful for
    verifying the integration without digging through server logs."""
    c = db.query(CMCase).filter(CMCase.id == case_id).first()
    if not c:
        raise HTTPException(status_code=404, detail="Υπόθεση δεν βρέθηκε")
    result = push_portal_status_update(c, note="Χειροκίνητος επανασυγχρονισμός")
    return result
