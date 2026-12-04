"""
Leads management API.

Prospective clients collected via per-program Google Sheets (see cm_leads_sync.py),
pre-screened by the ΕΡΜΗΣ AI assistant (see cm_leads_ermis.py), and converted into
CMCase records once they become deals.
"""
import re
import json
import uuid
import logging
import threading
import unicodedata
from datetime import datetime, date
from typing import Optional, List

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import or_, and_, text as sa_text, func as sa_func
from sqlalchemy.orm import Session

from auth_cases import get_current_user, CMUser
from consultant_names import consultant_short, consultant_first
from database import get_db
from models_cases import (
    CMLead, CMLeadComment, CMLeadNotificationLog, CMCase, LEAD_STATUSES,
)
from pipelines import get_all_statuses_for_program
from routes.cm_notifications import _send_viber, _send_email
from routes.cases import case_to_dict

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/cm/leads", tags=["cm-leads"])

PAGE_SIZE = 50


def _phone_key(phone: Optional[str]) -> str:
    """Digits-only, last 10 (Greek numbers) — for duplicate comparison across
    formatting variants (+30, spaces, dashes)."""
    d = re.sub(r"\D", "", phone or "")
    return d[-10:] if len(d) >= 10 else d


def normalize_afm(afm):
    """Greek ΑΦΜ is always 9 digits; users sometimes drop the leading zero.
    Pad an 8-digit value to 9 (e.g. '56234565' -> '056234565')."""
    if afm is None:
        return None
    s = str(afm).strip()
    if s == "":
        return None
    if s.isdigit() and len(s) == 8:
        return "0" + s
    return s


# Common email domain typos → correction applied at create/update time.
_EMAIL_DOMAIN_FIXES = {
    "hotmail.fr": "hotmail.gr",
    "hotmail.com.gr": "hotmail.gr",
    "hotmail.co": "hotmail.com",
    "hotmai.com": "hotmail.com",
    "hotmali.com": "hotmail.com",
    "homail.com": "hotmail.com",
    "hotmil.com": "hotmail.com",
    "hotmail.con": "hotmail.com",
    "gmail.gr": "gmail.com",
    "gmail.com.gr": "gmail.com",
    "gamil.com": "gmail.com",
    "gmial.com": "gmail.com",
    "gmai.com": "gmail.com",
    "gmal.com": "gmail.com",
    "gnail.com": "gmail.com",
    "gmaill.com": "gmail.com",
    "gmail.con": "gmail.com",
    "yahoo.com.gr": "yahoo.com",
    "yahoo.fr": "yahoo.gr",
    "yaho.gr": "yahoo.gr",
    "yahoo.gr.com": "yahoo.gr",
    "yahooo.com": "yahoo.com",
    "yaho.com": "yahoo.com",
    "yhoo.com": "yahoo.com",
    "outlook.gr": "outlook.com",
    "outlok.com": "outlook.com",
    "outook.com": "outlook.com",
    "windowslive.com": "live.com",
    "iclould.com": "icloud.com",
    "icloud.gr": "icloud.com",
    "otenet.fr": "otenet.gr",
    "hol.fr": "hol.gr",
    "gmail.fr": "gmail.com",
    "outlook.fr": "outlook.com",
    "live.fr": "live.com",
    "windowslive.fr": "live.com",
}


def clean_email(email):
    """Trim/spaces, lowercase the domain, and fix common typos (e.g. yahoo.fr→yahoo.gr)."""
    if not email:
        return None
    s = str(email).strip().replace(" ", "")
    if s == "":
        return None
    if "@" not in s:
        return s
    local, _, domain = s.rpartition("@")
    domain = domain.lower()
    domain = _EMAIL_DOMAIN_FIXES.get(domain, domain)
    return f"{local}@{domain}" if local else None


# Safety net: whatever code path creates or edits a lead (webhook, Logistis, ΕΡΜΗΣ,
# manual), the email is normalised before it is saved, so every later email,
# ΕΡΜΗΣ or Logistis send uses the corrected address.
from sqlalchemy import event as _sa_event


@_sa_event.listens_for(CMLead, "before_insert")
@_sa_event.listens_for(CMLead, "before_update")
def _normalise_lead_email(mapper, connection, target):
    if target.email:
        fixed = clean_email(target.email)
        if fixed != target.email:
            target.email = fixed


def clean_phone(phone):
    """Strip Greek country code (+30 / 0030) so numbers are stored in local format."""
    if not phone:
        return None
    p = str(phone).strip().replace(" ", "").replace("-", "")
    if p.startswith("+30"):
        p = p[3:]
    elif p.startswith("0030"):
        p = p[4:]
    return p or None


def _strip_title_accents(s: str) -> str:
    import unicodedata
    return ''.join(c for c in unicodedata.normalize('NFD', s) if unicodedata.category(c) != 'Mn').upper()


def program_category_from_title(title):
    """Map a program title to a CM program category. Accent-insensitive."""
    t = _strip_title_accents(title or "")
    if "ΜΙΚΡΟ" in t:
        return "ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ"
    # Hiring programs ("πρόσληψη/πρόσληψης…") have their own category/pipeline.
    # LEADER titles are left to the LEADER rule below.
    if "ΠΡΟΣΛΗΨ" in t and "LEADER" not in t:
        return "ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ"
    if "ΔΥΠΑ" in t or "ΟΑΕΔ" in t or "DYPA" in t or "ΑΝΕΡΓ" in t or "ΠΡΟΣΛΗΨ" in t:
        return "ΔΥΠΑ"
    if "ΑΝΑΚΑΙΝ" in t:
        return "ΑΝΑΚΑΙΝΙΖΩ"
    if "LEADER" in t:
        return "LEADER"
    if "ΕΣΠΑ" in t:
        return "ΕΣΠΑ"
    return None


_SENTENCE_RE = __import__('re').compile(r'\.\s+[Α-ΩA-Z]')

def is_valid_program_title(title: str) -> bool:
    """Return True only if the string looks like an actual program title.
    Rejects ERMIS conversation summaries stored in program_title by mistake:
    - Must start with an uppercase letter (summaries start with lowercase)
    - Must not contain a sentence boundary ('. Capital') suggesting multi-sentence text
    """
    if not title:
        return False
    if not title[0].isupper():
        return False
    if _SENTENCE_RE.search(title):
        return False
    return True


def is_alias_title(title: str, resolved) -> bool:
    """True when `title` is just a short alias of its canonical program (e.g.
    "ΤΑΜΕΙΟ ΜΙΚΡΟΠΙΣΤΩΣΕΩΝ" → ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ). A real title that merely starts with the
    canonical name ("LEADER Ηρακλείου", "ΕΣΠΑ Μακεδονίας") is NOT an alias."""
    if not resolved or resolved == title:
        return False
    up, ru = (title or "").upper(), resolved.upper()
    return not (up.startswith(ru + " ") or up.startswith(ru + "-"))


def _is_logistis_lead(l) -> bool:
    return (l.source or "").upper().startswith("LOGISTIS") or bool(l.ermis_transcript) or bool(l.ermis_token)


_GEMI_STATUS_RANK = {"HOT": 6, "ACTIVE": 5, "DEAL": 4, "CALL": 3, "WORKED": 2, "NEW LEAD": 1, "CANCEL": 0}


def find_gemi_lead(db: Session, afm, program_title=None, program_category=None, token=None):
    """Resolve a ΓΕΜΗ/LOGISTIS lead so the case + conversation converge on ONE lead.
    Key = token → (ΑΦΜ + exact program title) → (ΑΦΜ + program category). ΑΦΜ alone is
    NOT the key (a client can have one lead per program). Only ever reuses a
    LOGISTIS/ΕΡΜΗΣ lead — never merges with a normal sheet/manual lead.
    When multiple candidates match, the highest-status one wins (HOT > ACTIVE > … > CANCEL)
    so the transcript always lands on the live lead, not on an old CANCEL duplicate."""
    if token:
        l = db.query(CMLead).filter(CMLead.ermis_token == token).first()
        if l:
            return l
    afm = normalize_afm(afm)
    if not afm:
        return None
    cands = db.query(CMLead).filter(CMLead.afm == afm).order_by(CMLead.id.asc()).all()
    if not cands:
        return None
    # 1) exact program title — prefer logistis leads; among them, highest status wins
    if program_title:
        pt = program_title.strip().lower()
        matches = [l for l in cands if (l.program_title or "").strip().lower() == pt]
        if matches:
            logistis = [l for l in matches if _is_logistis_lead(l)]
            pool = logistis if logistis else matches
            return max(pool, key=lambda l: _GEMI_STATUS_RANK.get(l.status or "", 0))
    # 2) same program category, restricted to LOGISTIS/ΕΡΜΗΣ leads (robust to title
    #    string differences between case.created and ermis.completed); highest status wins
    if program_category:
        matches = [l for l in cands if _is_logistis_lead(l) and (l.program or "") == program_category]
        if matches:
            return max(matches, key=lambda l: _GEMI_STATUS_RANK.get(l.status or "", 0))
    # 3) No program info at all — fall back to the best-ranked LOGISTIS lead for this AFM.
    #    Only when we truly have no program to match on; if program info was provided but
    #    didn't match steps 1-2, a different program is involved → return None so a new
    #    lead gets created instead of incorrectly reusing the wrong-program lead.
    if not program_title and not program_category:
        logistis_cands = [l for l in cands if _is_logistis_lead(l)]
        if logistis_cands:
            return max(logistis_cands, key=lambda l: _GEMI_STATUS_RANK.get(l.status or "", 0))
    return None


def _ten_months_ago() -> date:
    """Return the date exactly 10 calendar months before today."""
    import calendar
    t = date.today()
    m, y = t.month - 10, t.year
    if m <= 0:
        m += 12
        y -= 1
    return date(y, m, min(t.day, calendar.monthrange(y, m)[1]))


_MIKRO_DISQUALIFY_LABELS = {"ΑΣΦ & ΦΟΡ ΕΝΗΜ", "ΤΕΙΡΕΣΙΑΣ & ΤΡΑΠΕΖΕΣ", "ΕΝΕΡΓΗ ΕΠΙΧΕΙΡΗΣΗ"}
_NO_VALUES = {"ΟΧΙ", "OXI", "ΌΧΙ", "NO", "OCHI"}


def mikropistoseis_cancel_check(lead: CMLead, db: Session) -> bool:
    """Auto-cancel a ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ lead that fails eligibility.

    Triggers on:
      • Any of ΑΣΦ & ΦΟΡ ΕΝΗΜ / ΤΕΙΡΕΣΙΑΣ & ΤΡΑΠΕΖΕΣ / ΕΝΕΡΓΗ ΕΠΙΧΕΙΡΗΣΗ = ΟΧΙ
      • Business regdate within the last 10 months (< 10 months old)
      • LOGISTIS matchedPrograms already stored and ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ not among them

    Sets lead.status = 'CANCEL' and returns True when a rule fires.
    Caller is responsible for committing.
    """
    if "ΜΙΚΡΟΠΙΣΤΩΣ" not in (lead.program or "").upper():
        return False
    if lead.status == "CANCEL":
        return False

    # ── program_fields eligibility check ─────────────────────────────────────
    for _key, meta in (lead.program_fields or {}).items():
        if isinstance(meta, dict):
            label = (meta.get("label") or _key).strip()
            value = (meta.get("value") or "").strip().upper()
        else:
            label, value = _key, str(meta).strip().upper()
        if label in _MIKRO_DISQUALIFY_LABELS and value in _NO_VALUES:
            lead.status = "CANCEL"
            log.info("[mikro-cancel] lead %s cancelled: %s = %s", lead.id, label, value)
            return True

    afm = (lead.afm or "").strip()
    if afm:
        from models_cases import CMBusinessProfile
        biz = db.query(CMBusinessProfile).filter(CMBusinessProfile.afm == afm).first()

        # ── business age check (≥10 months required) ──────────────────────
        if biz and biz.regdate:
            if biz.regdate > _ten_months_ago():
                lead.status = "CANCEL"
                log.info("[mikro-cancel] lead %s cancelled: regdate %s < 10 months old", lead.id, biz.regdate)
                return True

        # ── matchedPrograms check: if LOGISTIS already answered, use it ───
        # If the shared business profile already has matchedPrograms from a previous
        # webhook (e.g. for another lead or via ermis.progress) and ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ
        # is not among them, this lead is ineligible.
        if biz and biz.matched_programs:
            from routes.cm_leads_sync import _resolve_program
            matched_canonicals = {_resolve_program(mp.title) for mp in biz.matched_programs if mp.title}
            lead_canonical = _resolve_program(lead.program)
            if matched_canonicals and lead_canonical not in matched_canonicals:
                lead.status = "CANCEL"
                matched_titles = [mp.title for mp in biz.matched_programs if mp.title]
                log.info(
                    "[mikro-cancel] lead %s cancelled: program '%s' not in stored matchedPrograms %s",
                    lead.id, lead.program, matched_titles,
                )
                try:
                    from models_cases import CMLeadComment
                    db.add(CMLeadComment(
                        lead_id=lead.id,
                        author_name="ΕΡΜΗΣ",
                        content=(
                            f"ΕΡΜΗΣ/LOGISTIS: Η επιχείρηση δεν πληροί τις προϋποθέσεις για "
                            f"«{lead.program}» "
                            f"(matchedPrograms: {', '.join(matched_titles) or 'κανένα'}) "
                            f"— αυτόματη ακύρωση"
                        ),
                    ))
                except Exception:
                    pass
                lead.ermis_status = "ineligible"
                return True

    return False


def maybe_autostart_ermis(lead: CMLead, actor_name: str = "auto") -> bool:
    """If a lead has an ΑΦΜ, is an open prospect and hasn't been sent yet, kick off
    a ΕΡΜΗΣ screening in the background (LOGISTIS does the ΑΑΔΕ lookup + matching).
    Returns True if a session was started."""
    import threading
    if not (lead.afm or "").strip():
        return False
    if lead.status in ("CANCEL", "DEAL"):
        return False
    if lead.ermis_token or lead.ermis_status in ("starting", "in_progress", "eligible", "ineligible"):
        return False
    try:
        from routes.cm_leads_ermis import _process_ermis_session
    except Exception:
        return False
    threading.Thread(
        target=_process_ermis_session,
        args=(lead.id, True, "both", actor_name),
        daemon=True,
    ).start()
    return True


# ── Serialization ───────────────────────────────────────────────────────────

def _comment_to_dict(c: CMLeadComment) -> dict:
    return {
        "id": c.id,
        "content": c.content,
        "author_name": c.author_name,
        "edited": bool(c.edited),
        "created_at": (c.created_at.isoformat() + "Z") if c.created_at else None,
        "updated_at": (c.updated_at.isoformat() + "Z") if c.updated_at else None,
    }


def lead_to_dict(l: CMLead, include_comments: bool = False, last_comment: dict = None,
                 matched_programs: list = None, last_activity: dict = None) -> dict:
    transcript = None
    if l.ermis_transcript:
        try:
            transcript = json.loads(l.ermis_transcript)
        except (ValueError, TypeError):
            transcript = l.ermis_transcript
    # Display name: prefer canonical agent full_name when agent is linked, else stored text
    consultant = (l.assigned_agent.full_name if l.assigned_agent else None) or l.assigned_name
    # Sanitize program_title: if it's just a short alias for the program category
    # (e.g. "ΤΑΜΕΙΟ ΜΙΚΡΟΠΙΣΤΩΣΕΩΝ" → "ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ"), null it so the UI falls
    # back to the canonical program field instead of showing the alias.
    # Long titles (≥ 40 chars) are genuine program names and must never be nulled.
    from routes.cm_leads_sync import _resolve_program as _rp
    _raw_pt = getattr(l, "program_title", None)
    if _raw_pt and len(_raw_pt) < 40:
        if is_alias_title(_raw_pt, _rp(_raw_pt)):
            _raw_pt = None
    data = {
        "id": l.id,
        "name": l.name,
        "phone": l.phone,
        "phone2": l.phone2,
        "email": l.email,
        "afm": l.afm,
        "program": l.program,
        "program_title": _raw_pt,
        "service_type": l.service_type,
        "total_amount": l.total_amount or 0,
        "status": l.status,
        "assigned_agent_id": l.assigned_agent_id,
        "assigned_agent_name": l.assigned_agent.full_name if l.assigned_agent else None,
        "assigned_name": l.assigned_name,
        "consultant": consultant,
        "source": l.source,
        "notes": l.notes,
        "next_call_date": l.next_call_date.isoformat() if l.next_call_date else None,
        "linked_case_id": l.linked_case_id,
        "portal_case_number": getattr(l, "portal_case_number", None),
        "portal_case_link": getattr(l, "portal_case_link", None),
        "ermis_token": l.ermis_token,
        "ermis_chat_url": l.ermis_chat_url,
        "ermis_status": l.ermis_status,
        "score": l.score,
        "score_info": l.score_info,
        "score_label": ("hot" if (l.score or 0) >= 60 else "warm" if (l.score or 0) >= 30 else "cold") if l.score is not None else None,
        "do_not_contact": bool(l.do_not_contact),
        "followup_step": l.followup_step or 0,
        "ermis_error": l.ermis_error,
        "ermis_transcript": transcript,
        "ermis_started_at": l.ermis_started_at.isoformat() if l.ermis_started_at else None,
        "ermis_completed_at": l.ermis_completed_at.isoformat() if l.ermis_completed_at else None,
        "program_fields": l.program_fields or {},
        "accountant_office": getattr(l, "accountant_office", None),
        "finance_sent_at": l.finance_sent_at.isoformat() if getattr(l, "finance_sent_at", None) else None,
        "finance_amount_sent": getattr(l, "finance_amount_sent", None),
        "created_at": l.created_at.isoformat() if l.created_at else None,
        "updated_at": l.updated_at.isoformat() if l.updated_at else None,
        "last_comment": last_comment,
        "last_activity": last_activity,
        "matched_programs": matched_programs or [],
    }
    if include_comments:
        data["comments"] = [_comment_to_dict(c) for c in sorted(l.comments, key=lambda x: x.created_at or datetime.min)]
    return data


# ── Pydantic ────────────────────────────────────────────────────────────────

class LeadCreate(BaseModel):
    name: Optional[str] = None
    phone: Optional[str] = None
    phone2: Optional[str] = None
    email: Optional[str] = None
    afm: Optional[str] = None
    program: Optional[str] = None
    service_type: Optional[str] = None
    total_amount: Optional[float] = 0
    status: Optional[str] = "NEW LEAD"
    assigned_agent_id: Optional[int] = None
    assigned_name: Optional[str] = None
    source: Optional[str] = None
    notes: Optional[str] = None
    next_call_date: Optional[date] = None
    program_fields: Optional[dict] = None
    send_ermis: Optional[bool] = True   # auto-start ΕΡΜΗΣ on create (if ΑΦΜ present)


class LeadUpdate(BaseModel):
    name: Optional[str] = None
    phone: Optional[str] = None
    phone2: Optional[str] = None
    email: Optional[str] = None
    afm: Optional[str] = None
    program: Optional[str] = None
    program_title: Optional[str] = None
    service_type: Optional[str] = None
    total_amount: Optional[float] = None
    status: Optional[str] = None
    ermis_status: Optional[str] = None
    assigned_agent_id: Optional[int] = None
    assigned_name: Optional[str] = None
    source: Optional[str] = None
    notes: Optional[str] = None
    next_call_date: Optional[date] = None
    program_fields: Optional[dict] = None


class CommentIn(BaseModel):
    content: str


class SendIn(BaseModel):
    notification_type: str  # viber | email | both
    message: Optional[str] = None
    subject: Optional[str] = None
    body: Optional[str] = None


# ── List / filter ───────────────────────────────────────────────────────────

@router.get("/")
def list_leads(
    status: Optional[str] = None,
    exclude_status: Optional[str] = None,
    agent_id: Optional[int] = None,
    consultant: Optional[str] = None,
    program: Optional[str] = None,
    program_title: Optional[str] = None,
    ermis_filter: Optional[str] = None,  # not_sent | pending | completed
    reminder: Optional[str] = None,   # overdue | today | week | none
    min_score: Optional[int] = None,
    client_of: Optional[int] = None,   # all leads of the same client (phone / email / ΑΦΜ) as this lead id
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    q: Optional[str] = None,
    sort: Optional[str] = "created_at",
    direction: Optional[str] = "desc",
    page: int = 1,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    from models_cases import CMBusinessProfile as _BP
    query = db.query(CMLead).outerjoin(
        _BP, and_(_BP.afm == CMLead.afm, CMLead.afm.isnot(None))
    )
    if status:
        query = query.filter(CMLead.status.in_([s.strip() for s in status.split(",") if s.strip()]))
    if exclude_status:
        query = query.filter(~CMLead.status.in_([s.strip() for s in exclude_status.split(",") if s.strip()]))
    if agent_id is not None:
        query = query.filter(CMLead.assigned_agent_id == agent_id)
    if consultant:
        consultant_list = [c.strip() for c in consultant.split(",") if c.strip()]
        consultant_conditions = []
        for c in consultant_list:
            matching_agent = db.query(CMUser).filter(CMUser.full_name == c).first()
            if matching_agent:
                from routes.cm_leads_ermis import _CONSULTANT_GR
                first_name_match = matching_agent.full_name.split()[1] if matching_agent.full_name and len(matching_agent.full_name.split()) > 1 else None
                old_codes = [code for code, fn in _CONSULTANT_GR.items() if first_name_match and fn.lower() in first_name_match.lower()]
                consultant_conditions.append(CMLead.assigned_name == c)
                consultant_conditions.append(CMLead.assigned_agent_id == matching_agent.id)
                for code in old_codes:
                    consultant_conditions.append(CMLead.assigned_name == code)
            else:
                consultant_conditions.append(CMLead.assigned_name == c)
        query = query.filter(or_(*consultant_conditions))
    if program:
        program_list = [p.strip() for p in program.split(",") if p.strip()]
        query = query.filter(CMLead.program.in_(program_list))
    if program_title:
        title_list = [t.strip() for t in program_title.split(",") if t.strip()]
        # Use service_type only as a fallback when program_title is null —
        # mirrors filter-options logic so the displayed title always matches the filter.
        query = query.filter(
            or_(
                CMLead.program_title.in_(title_list),
                and_(CMLead.program_title.is_(None), CMLead.service_type.in_(title_list)),
            )
        )
    if ermis_filter == "not_sent":
        # Ready to send: no ermis attempt yet (or previous attempt errored), has AFM and a program
        query = query.filter(
            or_(CMLead.ermis_status == None, CMLead.ermis_status == "error"),  # noqa: E711
            CMLead.afm != None,  # noqa: E711
            or_(CMLead.program_title != None, CMLead.service_type != None, CMLead.program != None),  # noqa: E711
        )
    elif ermis_filter == "pending":
        # Sent but client hasn't finished yet, no reminder sent yet
        query = query.filter(CMLead.ermis_status.in_(["starting", "in_progress"]))
    elif ermis_filter == "reminded":
        query = query.filter(CMLead.ermis_status == "reminded")
    elif ermis_filter == "completed":
        query = query.filter(CMLead.ermis_status.in_(["eligible", "ineligible"]))
    if reminder:
        today = date.today()
        if reminder == "overdue":
            query = query.filter(CMLead.next_call_date != None, CMLead.next_call_date < today)  # noqa: E711
        elif reminder == "today":
            query = query.filter(CMLead.next_call_date == today)
        elif reminder == "week":
            from datetime import timedelta
            query = query.filter(CMLead.next_call_date >= today, CMLead.next_call_date <= today + timedelta(days=7))
        elif reminder == "none":
            query = query.filter(CMLead.next_call_date == None)  # noqa: E711
    if client_of:
        _base = db.query(CMLead).filter(CMLead.id == client_of).first()
        if _base:
            from inbox import client_conditions
            _conds = client_conditions(_base)
            # the opened lead itself is always included, plus every other lead of the same client
            query = query.filter(or_(CMLead.id == client_of, *_conds)) if _conds else query.filter(CMLead.id == client_of)
        else:
            query = query.filter(CMLead.id == client_of)
    if min_score is not None:
        query = query.filter(CMLead.score >= min_score)
    if date_from:
        query = query.filter(CMLead.created_at >= datetime.combine(date_from, datetime.min.time()))
    if date_to:
        query = query.filter(CMLead.created_at <= datetime.combine(date_to, datetime.max.time()))
    if q:
        like = f"%{q.strip()}%"
        query = query.filter(or_(
            CMLead.name.ilike(like),
            CMLead.phone.ilike(like),
            CMLead.phone2.ilike(like),
            CMLead.email.ilike(like),
            CMLead.afm.ilike(like),
            _BP.onomasia.ilike(like),
        ))

    total = query.count()

    sort_col = {
        "name": CMLead.name,
        "phone": CMLead.phone,
        "email": CMLead.email,
        "status": CMLead.status,
        "next_call_date": CMLead.next_call_date,
        "total_amount": CMLead.total_amount,
        "created_at": CMLead.created_at,
        "score": CMLead.score,
        "consultant": CMLead.assigned_name,
        "assigned_agent_id": CMLead.assigned_agent_id,
    }.get(sort, CMLead.created_at)
    sort_col = (sort_col.desc() if (direction or "desc").lower() == "desc" else sort_col.asc()).nullslast()

    page = max(1, page)
    rows = query.order_by(sort_col).offset((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).all()

    # Build a last-comment map for the page in one query (avoids N+1).
    last_map: dict = {}
    lead_ids = [l.id for l in rows]
    if lead_ids:
        comments = (
            db.query(CMLeadComment)
            .filter(CMLeadComment.lead_id.in_(lead_ids))
            .order_by(CMLeadComment.lead_id, CMLeadComment.created_at.desc())
            .all()
        )
        for c in comments:
            if c.lead_id not in last_map:  # first per lead = newest (desc order)
                last_map[c.lead_id] = {
                    "content": c.content,
                    "author_name": c.author_name,
                    "created_at": (c.created_at.isoformat() + "Z") if c.created_at else None,
                }

    # "Last activity" = the newest of: consultant comment / Viber / email (one extra query for the page)
    activity: dict = {}
    for lid, c in last_map.items():
        activity[lid] = {"kind": "comment", "direction": None, "text": c["content"],
                         "author": c["author_name"], "created_at": c["created_at"], "unread": False}
    if lead_ids:
        from models_cases import CMInboxMessage as _IM
        newest = (db.query(_IM).filter(_IM.lead_id.in_(lead_ids))
                  .distinct(_IM.lead_id).order_by(_IM.lead_id, _IM.ts.desc()).all())
        for m in newest:
            iso = m.ts.isoformat() + "Z"
            cur = activity.get(m.lead_id)
            if cur is None or (cur["created_at"] or "") < iso:
                txt = m.text or ""
                if not txt and m.attachments:
                    txt = "🖼️ Εικόνα" if any((a.get("type") or "").lower() == "image" for a in m.attachments) else "📎 Συνημμένο"
                if m.channel == "email" and m.subject:
                    txt = f"{m.subject} — {txt}" if txt else m.subject
                activity[m.lead_id] = {"kind": m.channel, "direction": m.direction, "text": txt[:400],
                                       "author": m.sent_by or m.contact_name, "created_at": iso,
                                       "unread": bool(m.direction == "in" and not m.is_read)}

    # Matched programs per lead (by ΑΦΜ), from the cached AADE business profiles.
    # Only include programs LOGISTIS marked as eligible; exclude any entry whose
    # status string contains an ineligibility keyword (case-insensitive).
    _INELIGIBLE_KW = ("ineligible", "not_eligible", "not eligible", "μη επιλεξιμ",
                      "rejected", "αποκλει", "false")
    def _is_eligible_status(s) -> bool:
        # LOGISTIS only includes programs it considers basically eligible in matchedPrograms.
        # null status = basic eligibility confirmed, full ΕΡΜΗΣ eval not yet complete → show.
        # Hide only when explicitly marked ineligible.
        if s is None:
            return True
        sl = str(s).lower().strip()
        return not any(kw in sl for kw in _INELIGIBLE_KW)

    prog_map: dict = {}
    afms = list({(l.afm or "").strip() for l in rows if (l.afm or "").strip()})
    if afms:
        from models_cases import CMBusinessProfile, CMBusinessMatchedProgram
        q = (
            db.query(CMBusinessProfile.afm, CMBusinessMatchedProgram.title, CMBusinessMatchedProgram.status)
            .join(CMBusinessMatchedProgram, CMBusinessMatchedProgram.business_id == CMBusinessProfile.id)
            .filter(CMBusinessProfile.afm.in_(afms))
        )
        for afm, title, status in q:
            if _is_eligible_status(status):
                prog_map.setdefault(afm, []).append({"title": title, "status": status})

    return {
        "items": [
            lead_to_dict(l, last_comment=last_map.get(l.id),
                         matched_programs=prog_map.get((l.afm or "").strip()),
                         last_activity=activity.get(l.id))
            for l in rows
        ],
        "total": total,
        "page": page,
        "page_size": PAGE_SIZE,
    }


@router.get("/stats")
def lead_stats(
    programs:       Optional[str] = Query(None),  # comma-separated program categories
    program_title:  Optional[str] = Query(None),
    statuses:       Optional[str] = Query(None),  # comma-separated statuses
    consultant:     Optional[str] = Query(None),
    date_from:      Optional[date] = Query(None),
    date_to:        Optional[date] = Query(None),
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    from datetime import timedelta
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")

    program_list = [p.strip() for p in programs.split(",") if p.strip()] if programs else []
    status_list  = [s.strip() for s in statuses.split(",") if s.strip()] if statuses else []
    dt_end = (date_to + timedelta(days=1)) if date_to else None

    # ── ORM base filters (for KPI counts) ───────────────────────────────────
    orm_f = []
    if program_list:    orm_f.append(CMLead.program.in_(program_list))
    if program_title:   orm_f.append(or_(CMLead.program_title == program_title, CMLead.service_type == program_title))
    if status_list:     orm_f.append(CMLead.status.in_(status_list))
    if consultant:      orm_f.append(CMLead.assigned_name == consultant)
    if date_from:       orm_f.append(CMLead.created_at >= date_from)
    if dt_end:          orm_f.append(CMLead.created_at < dt_end)

    def _count(*extra):
        return (db.query(sa_func.count(CMLead.id)).filter(*orm_f, *extra).scalar() or 0)

    now = datetime.utcnow()
    month_start      = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    last_month_start = (month_start - timedelta(seconds=1)).replace(
        day=1, hour=0, minute=0, second=0, microsecond=0)

    total      = _count()
    deals      = _count(CMLead.status == "DEAL")
    active     = _count(CMLead.status.in_(["HOT", "ACTIVE", "CALL"]))
    this_month = _count(CMLead.created_at >= month_start)
    last_month = _count(CMLead.created_at >= last_month_start,
                        CMLead.created_at < month_start)

    # ── SQL dimension WHERE clause (dimension filters only) ──────────────────
    dim_parts, dim_params = [], {}
    if program_list:
        ph = ", ".join(f":prog{i}" for i in range(len(program_list)))
        dim_parts.append(f"program IN ({ph})")
        for i, v in enumerate(program_list): dim_params[f"prog{i}"] = v
    if program_title:
        dim_parts.append("program_title = :program_title")
        dim_params["program_title"] = program_title
    if status_list:
        ph = ", ".join(f":stat{i}" for i in range(len(status_list)))
        dim_parts.append(f"status IN ({ph})")
        for i, v in enumerate(status_list): dim_params[f"stat{i}"] = v
    if consultant:
        dim_parts.append("assigned_name = :consultant")
        dim_params["consultant"] = consultant

    # Date WHERE parts (for time-series: override default INTERVAL when supplied)
    date_parts, date_params = [], {}
    if date_from:
        date_parts.append("created_at >= :date_from")
        date_params["date_from"] = date_from
    if dt_end:
        date_parts.append("created_at < :date_to_end")
        date_params["date_to_end"] = dt_end

    def _ts(select_expr, default_interval, extra_where=""):
        """Run a time-series GROUP BY query with dimension + date filters."""
        all_parts = list(dim_parts)
        all_params = dict(dim_params)
        if date_from or dt_end:
            all_parts += date_parts
            all_params.update(date_params)
        else:
            all_parts.append(f"created_at >= NOW() - INTERVAL '{default_interval}'")
        where = "WHERE " + " AND ".join(all_parts) if all_parts else ""
        sql = f"SELECT {select_expr}, COUNT(*) AS count FROM cm_leads {where} {extra_where} GROUP BY 1 ORDER BY 1"
        return db.execute(sa_text(sql), all_params).fetchall()

    def _breakdown(select_expr, extra_conds=None, limit=None):
        """Run a breakdown GROUP BY query with all filters + extra conditions."""
        all_parts = list(dim_parts) + date_parts + (extra_conds or [])
        all_params = {**dim_params, **date_params}
        where_clause = ("WHERE " + " AND ".join(all_parts)) if all_parts else ""
        limit_clause = f"LIMIT {int(limit)}" if limit else ""
        sql = (
            f"SELECT {select_expr}, COUNT(*) AS count, "
            f"SUM(CASE WHEN status='DEAL' THEN 1 ELSE 0 END) AS deals "
            f"FROM cm_leads {where_clause} GROUP BY 1 ORDER BY 2 DESC {limit_clause}"
        )
        return db.execute(sa_text(sql), all_params).fetchall()

    by_day      = _ts("DATE(created_at) AS period", "60 days")
    by_week     = _ts("DATE_TRUNC('week', created_at)::date AS period", "26 weeks")
    by_month    = _ts("TO_CHAR(created_at,'YYYY-MM') AS period", "24 months")
    by_quarter  = _ts(
        "EXTRACT(YEAR FROM created_at)::int::text || '-Q' || EXTRACT(QUARTER FROM created_at)::int::text AS period",
        "3 years")
    by_semester = _ts(
        "EXTRACT(YEAR FROM created_at)::int::text || '-H' || CASE WHEN EXTRACT(MONTH FROM created_at)<=6 THEN '1' ELSE '2' END AS period",
        "3 years")

    by_program       = _breakdown("COALESCE(program,'—') AS grp")
    by_program_title = _breakdown(
        "program_title AS grp",
        extra_conds=["program_title IS NOT NULL", "program_title <> ''"],
        limit=20,
    )
    by_status     = _breakdown("COALESCE(status,'—') AS grp")
    by_consultant = _breakdown(
        "assigned_name AS grp",
        extra_conds=["assigned_name IS NOT NULL", "assigned_name <> ''"],
    )

    return {
        "summary": {
            "total": total,
            "deals": deals,
            "deal_rate": round(deals / total * 100, 1) if total else 0,
            "active": active,
            "this_month": this_month,
            "last_month": last_month,
        },
        "by_day":      [{"period": str(r.period), "count": r.count} for r in by_day],
        "by_week":     [{"period": str(r.period), "count": r.count} for r in by_week],
        "by_month":    [{"period": r.period,       "count": r.count} for r in by_month],
        "by_quarter":  [{"period": r.period,       "count": r.count} for r in by_quarter],
        "by_semester": [{"period": r.period,       "count": r.count} for r in by_semester],
        "by_program":       [{"program": r.grp,   "count": r.count, "deals": r.deals} for r in by_program],
        "by_program_title": [{"title": r.grp,     "count": r.count, "deals": r.deals} for r in by_program_title],
        "by_status":        [{"status": r.grp,    "count": r.count, "deals": r.deals} for r in by_status],
        "by_consultant":    [{"name": r.grp,       "count": r.count, "deals": r.deals} for r in by_consultant],
    }


@router.get("/filter-options")
def filter_options(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    from models_cases import CMUser as _U
    agents = db.query(_U.id, _U.full_name).all()
    # Always offer every program category, plus any other value present in the data
    _canonical = ["ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ", "ΕΣΠΑ", "ΔΥΠΑ", "ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ", "ΑΝΑΚΑΙΝΙΖΩ", "LEADER"]
    _present = {p[0] for p in db.query(CMLead.program).distinct().all() if p[0]}
    programs = _canonical + sorted(_present - set(_canonical))
    _pt_rows = db.query(CMLead.program_title).filter(CMLead.program_title.isnot(None)).distinct().all()
    # Include service_type only when it resolves to a known program category —
    # this excludes ERMIS summaries, free-text notes, and other non-title values.
    _st_rows = db.query(CMLead.service_type).filter(
        CMLead.service_type.isnot(None), CMLead.program_title.is_(None)
    ).distinct().all()
    from routes.cm_leads_sync import _resolve_program as _rp2
    def _pt_ok(v):
        if not v or not is_valid_program_title(v):
            return False
        # Long titles are genuine program names; only short alias-like strings need
        # the resolve check (e.g. "ΤΑΜΕΙΟ ΜΙΚΡΟΠΙΣΤΩΣΕΩΝ" → excluded because it
        # resolves to a different canonical name). A real program title is typically
        # much longer than any short alias, so skip the check for long values.
        if len(v) >= 40:
            return True
        resolved = _rp2(v)
        if not resolved or resolved == v:
            return True
        # Allow titles that start with a canonical program name followed by more text
        # (e.g. "LEADER ΠΕΛΛΑΣ", "ΕΣΠΑ ΜΑΚΕΔΟΝΙΑΣ") — these are real program titles,
        # not short aliases.
        if v.upper().startswith(resolved.upper() + " ") or v.upper().startswith(resolved.upper() + "-"):
            return True
        return False
    program_titles = sorted(
        {p[0] for p in _pt_rows if _pt_ok(p[0])} |
        {p[0] for p in _st_rows if p[0] and program_category_from_title(p[0])}
    )
    # Build consultant list: only official CMUser full_names that have at least one lead.
    _official_names = {u.full_name for u in db.query(_U).all() if u.full_name}
    _users_map = {u.id: u.full_name for u in db.query(_U).all()}
    _rows = db.query(CMLead.assigned_agent_id, CMLead.assigned_name).filter(
        or_(CMLead.assigned_agent_id.isnot(None), CMLead.assigned_name.isnot(None))
    ).distinct().all()
    _seen: set = set()
    consultants = []
    for agent_id, name in _rows:
        canonical = (_users_map.get(agent_id) if agent_id else None) or (name or "")
        # Only include names that are official CMUser names (skip old code names like HARIS)
        if canonical and canonical in _official_names and canonical not in _seen:
            _seen.add(canonical)
            consultants.append(canonical)
    # Status counts across all leads (for the filter chips)
    status_counts = {s: c for s, c in db.query(CMLead.status, sa_func.count(CMLead.id)).group_by(CMLead.status).all()}
    # ΕΡΜΗΣ status counts for filter chip badges
    ermis_status_counts = {s: c for s, c in db.query(CMLead.ermis_status, sa_func.count(CMLead.id))
                           .filter(CMLead.ermis_status.isnot(None))
                           .group_by(CMLead.ermis_status).all()}
    return {
        "statuses": LEAD_STATUSES,
        "agents": [{"id": a[0], "name": a[1]} for a in agents],
        "programs": programs,
        "program_titles": program_titles,
        "consultants": sorted(consultants),
        "status_counts": status_counts,
        "total": sum(status_counts.values()),
        "ermis_status_counts": ermis_status_counts,
    }


@router.get("/reports/daily-volume")
def report_daily_volume(
    days: int = 30,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rows = (
        db.query(sa_func.date(CMLead.created_at).label("d"), sa_func.count(CMLead.id))
        .group_by("d").order_by("d").all()
    )
    return [{"date": str(r[0]), "count": r[1]} for r in rows][-days:]


@router.get("/reports/status-distribution")
def report_status_distribution(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rows = db.query(CMLead.status, sa_func.count(CMLead.id)).group_by(CMLead.status).all()
    by_status = {r[0]: r[1] for r in rows}
    total = sum(by_status.values())
    deals = by_status.get("DEAL", 0)
    return {
        "by_status": by_status,
        "total": total,
        "conversion_rate": (deals / total) if total else 0,
    }


@router.get("/reports/employee-performance")
def report_employee_performance(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    from models_cases import CMUser as _U
    rows = (
        db.query(CMLead.assigned_agent_id, CMLead.status, sa_func.count(CMLead.id))
        .group_by(CMLead.assigned_agent_id, CMLead.status).all()
    )
    names = {u.id: u.full_name for u in db.query(_U).all()}
    agg: dict = {}
    for agent_id, status, cnt in rows:
        key = agent_id or 0
        entry = agg.setdefault(key, {"agent_id": agent_id, "agent_name": names.get(agent_id, "—"), "total": 0, "deals": 0})
        entry["total"] += cnt
        if status == "DEAL":
            entry["deals"] += cnt
    return list(agg.values())


# ── CRUD ────────────────────────────────────────────────────────────────────

# ── Review of auto-cancelled leads (admin) ───────────────────────────────────

def _is_new_business_text(notes: Optional[str]) -> bool:
    import unicodedata
    t = (notes or "").replace("_", " ")
    t = "".join(c for c in unicodedata.normalize("NFD", t) if unicodedata.category(c) != "Mn").upper()
    return "ΥΠΟ ΙΔΡΥΣΗ" in t or "ΝΕΑ ΕΠΙΧΕΙΡΗΣΗ" in t


@router.get("/review-cancelled")
def review_cancelled(
    days: int = 90,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """CANCEL leads that no consultant touched and that look suspicious: LOGISTIS opened a case for
    them, they are a new business being set up, or ΕΡΜΗΣ marked them ineligible automatically."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    from datetime import timedelta
    since = datetime.utcnow() - timedelta(days=max(1, min(days, 365)))
    human = (db.query(CMLeadComment.id)
             .filter(CMLeadComment.lead_id == CMLead.id,
                     or_(CMLeadComment.author_name.is_(None), CMLeadComment.author_name != "ΕΡΜΗΣ"))
             .exists())
    rows = (db.query(CMLead)
            .filter(CMLead.status == "CANCEL", CMLead.created_at >= since, ~human,
                    or_(CMLead.portal_case_number.isnot(None), CMLead.ermis_status == "ineligible"))
            .order_by(CMLead.created_at.desc()).limit(400).all())
    out = []
    for l in rows:
        reasons = []
        if l.portal_case_number is not None:
            reasons.append(f"Υπόθεση LOGISTIS #{l.portal_case_number}")
        if _is_new_business_text(l.notes):
            reasons.append("Νέα επιχείρηση / υπό ίδρυση")
        if l.ermis_status == "ineligible":
            reasons.append("ΕΡΜΗΣ: ineligible")
        strong = l.portal_case_number is not None or _is_new_business_text(l.notes)
        out.append({
            "id": l.id, "name": l.name, "afm": l.afm, "phone": l.phone,
            "program": l.program_title or l.program, "assigned_name": l.assigned_name,
            "ermis_status": l.ermis_status, "source": l.source,
            "created_at": l.created_at.isoformat() + "Z" if l.created_at else None,
            "reasons": reasons, "priority": "high" if strong else "normal",
        })
    out.sort(key=lambda r: (r["priority"] != "high", ""))   # strong suspicions first (stable)
    return {"days": days, "total": len(out), "items": out}


class RestoreIn(BaseModel):
    lead_ids: List[int]
    status: str = "NEW LEAD"      # NEW LEAD | HOT


@router.post("/review-cancelled/restore")
def restore_cancelled(
    body: RestoreIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    if body.status not in ("NEW LEAD", "HOT"):
        raise HTTPException(status_code=400, detail="Μη έγκυρο status")
    leads = db.query(CMLead).filter(CMLead.id.in_(body.lead_ids), CMLead.status == "CANCEL").all()
    for l in leads:
        l.status = body.status
        if not l.next_call_date:
            l.next_call_date = date.today()
        db.add(CMLeadComment(lead_id=l.id, author_name=current_user.full_name,
                             content=f"Επαναφορά από ακύρωση σε {body.status} (έλεγχος αυτόματων ακυρώσεων)."))
    db.commit()
    log.info("[review-cancelled] %s restored %d leads → %s", current_user.full_name, len(leads), body.status)
    return {"restored": len(leads)}


@router.get("/{lead_id}")
def get_lead(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    data = lead_to_dict(l, include_comments=True)
    # Attach the cached AADE business profile + program matching (by AFM)
    data["business"] = None
    if l.afm:
        from models_cases import CMBusinessProfile
        from routes.cm_portal_integration import _business_profile_to_dict
        b = db.query(CMBusinessProfile).filter(CMBusinessProfile.afm == l.afm.strip()).first()
        if b:
            data["business"] = _business_profile_to_dict(b)

    # Program-specific questions for this program (from the sheet config), merged
    # with the lead's stored answers — so the questions show even when unanswered.
    data["program_questions"] = []
    stored = l.program_fields or {}
    if l.program:
        from models_cases import CMLeadSheetConfig
        cfg = db.query(CMLeadSheetConfig).filter(CMLeadSheetConfig.program == l.program).first()
        if cfg and cfg.program_field_map:
            for ref, meta in cfg.program_field_map.items():
                key = (meta.get("key") if isinstance(meta, dict) else None) or ref
                label = (meta.get("label") if isinstance(meta, dict) else None) or key
                sv = stored.get(key)
                if sv is None:
                    sv = stored.get(ref)
                ans = sv.get("value") if isinstance(sv, dict) else sv
                data["program_questions"].append({"key": key, "label": label, "answer": ans})
    if not data["program_questions"] and stored:
        for k, v in stored.items():
            data["program_questions"].append({
                "key": k,
                "label": (v.get("label") if isinstance(v, dict) else k),
                "answer": (v.get("value") if isinstance(v, dict) else v),
            })

    # Last 10 ΕΡΜΗΣ link send attempts (for resend history / Viber vs email status)
    ermis_logs = (
        db.query(CMLeadNotificationLog)
        .filter(
            CMLeadNotificationLog.lead_id == l.id,
            CMLeadNotificationLog.notification_type == "ermis_link",
        )
        .order_by(CMLeadNotificationLog.created_at.desc())
        .limit(10)
        .all()
    )
    data["ermis_send_log"] = [
        {
            "id": lg.id,
            "contact": lg.recipient_contact,
            "subject": lg.subject,
            "status": lg.status,
            "sent_by": lg.sent_by,
            "created_at": (lg.created_at.isoformat() + "Z") if lg.created_at else None,
        }
        for lg in ermis_logs
    ]
    return data


@router.post("/")
def create_lead(
    req: LeadCreate,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    lead = CMLead(
        name=req.name,
        phone=clean_phone(req.phone),
        phone2=clean_phone(req.phone2),
        email=clean_email(req.email),
        afm=normalize_afm(req.afm),
        program=req.program,
        service_type=req.service_type,
        total_amount=req.total_amount or 0,
        status=req.status or "NEW LEAD",
        assigned_agent_id=req.assigned_agent_id,
        assigned_name=req.assigned_name,
        source=req.source,
        notes=req.notes,
        next_call_date=req.next_call_date,
        program_fields=req.program_fields,
    )
    db.add(lead)
    db.commit()
    db.refresh(lead)
    # New lead with an ΑΦΜ → auto-start ΕΡΜΗΣ immediately (unless toggled off)
    if req.send_ermis:
        maybe_autostart_ermis(lead, actor_name=current_user.full_name)
    return lead_to_dict(lead, include_comments=True)


@router.put("/{lead_id}")
def update_lead(
    lead_id: int,
    req: LeadUpdate,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    _before_status, _before_rem = l.status, l.next_call_date
    for field, val in req.dict(exclude_unset=True).items():
        if field == "afm":
            val = normalize_afm(val)
        elif field == "email":
            val = clean_email(val)
        elif field in ("phone", "phone2"):
            val = clean_phone(val)
        setattr(l, field, val)
    # Keep assigned_name in sync with assigned_agent_id
    if "assigned_agent_id" in req.dict(exclude_unset=True):
        if l.assigned_agent_id:
            agent = db.query(CMUser).filter(CMUser.id == l.assigned_agent_id).first()
            if agent:
                l.assigned_name = agent.full_name
        else:
            l.assigned_name = None
    # Auto-set source from notes keyword; overrides LOGISTIS-derived values
    updated_fields = req.dict(exclude_unset=True)
    _logistis_src = (l.source or "").upper().startswith("LOGISTIS")
    if "notes" in updated_fields and (not (l.source or "").strip() or _logistis_src):
        upper = (l.notes or "").upper()
        if re.search(r'\bFB\b', upper):
            l.source = "Facebook"
        elif re.search(r'\bTIKTOK\b', upper):
            l.source = "TikTok"
    try:
        from models_cases import CMLeadActivity
        if l.status != _before_status:
            db.add(CMLeadActivity(lead_id=l.id, user_id=current_user.id, kind="status",
                                  detail=f"{_before_status} → {l.status}"[:200]))
        if l.next_call_date != _before_rem:
            db.add(CMLeadActivity(lead_id=l.id, user_id=current_user.id, kind="reminder",
                                  detail=f"{_before_rem} → {l.next_call_date}"[:200]))
    except Exception:
        pass
    db.commit()
    db.refresh(l)

    # Sync status to LOGISTIS when status changed and lead came from Logistis
    _updated = req.dict(exclude_unset=True)
    log.info(
        "[update_lead] lead=%s status_in_update=%s portal_case_number=%r new_status=%r",
        lead_id, "status" in _updated, l.portal_case_number, l.status,
    )
    if "status" in _updated and l.portal_case_number:
        try:
            from routes.cm_portal_integration import push_lead_status_to_logistis
            result = push_lead_status_to_logistis(l, consultant_name=current_user.full_name)
            log.info("[update_lead] LOGISTIS sync result for lead=%s: %s", lead_id, result)
        except Exception as _exc:
            log.warning("LOGISTIS status sync error for lead %s: %s", lead_id, _exc)

    return lead_to_dict(l, include_comments=True)


@router.post("/{lead_id}/clone")
def clone_lead(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Create a copy of a lead (same contact/program info) with a clean slate:
    no LOGISTIS case, no Finance send, no ΕΡΜΗΣ transcript, status=NEW LEAD."""
    src = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not src:
        raise HTTPException(status_code=404, detail="Lead not found")

    clone = CMLead(
        name=src.name,
        phone=src.phone,
        phone2=src.phone2,
        email=src.email,
        afm=src.afm,
        source=src.source,
        notes=src.notes,
        program=src.program,
        program_title=src.program_title,
        service_type=src.service_type,
        total_amount=src.total_amount,
        assigned_agent_id=src.assigned_agent_id,
        assigned_name=src.assigned_name,
        next_call_date=src.next_call_date,
        program_fields=src.program_fields,
        status="NEW LEAD",
    )
    db.add(clone)
    db.commit()
    db.refresh(clone)
    log.info("lead %d cloned to %d by %s", src.id, clone.id, current_user.username)
    return lead_to_dict(clone, db)


@router.delete("/{lead_id}")
def delete_lead(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    try:
        # Meta/Pabbly lead logs reference the lead; detach them (the leadgen_id
        # row stays so a retry of the same lead is still treated as a duplicate).
        from models_cases import CMMetaLeadLog
        db.query(CMMetaLeadLog).filter(CMMetaLeadLog.lead_id == lead_id).update(
            {CMMetaLeadLog.lead_id: None}, synchronize_session=False)
        db.delete(l)
        db.commit()
    except Exception as exc:
        db.rollback()
        log.exception("[leads] delete failed for lead %s", lead_id)
        raise HTTPException(status_code=409, detail=f"Σφάλμα διαγραφής: {str(exc)[:200]}")
    return {"ok": True}


# ── Comments ────────────────────────────────────────────────────────────────

@router.get("/{lead_id}/comments")
def list_comments(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    return [_comment_to_dict(c) for c in sorted(l.comments, key=lambda x: x.created_at or datetime.min)]


@router.post("/{lead_id}/comments")
def add_comment(
    lead_id: int,
    req: CommentIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    c = CMLeadComment(
        lead_id=lead_id,
        user_id=current_user.id,
        content=req.content,
        author_name=current_user.full_name,
    )
    db.add(c)
    # Auto-set source from comment keywords — always overrides existing value
    content_upper = req.content.upper()
    if re.search(r'\bFB\b', content_upper):
        l.source = "Facebook"
    elif re.search(r'\bTIKTOK\b', content_upper):
        l.source = "TikTok"
    db.commit()
    db.refresh(c)
    return _comment_to_dict(c)


@router.post("/backfill-source-keywords")
def backfill_source_keywords(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Backfill: set source=Facebook/TikTok for leads whose notes/comments
    contain FB/TIKTOK — overrides empty source and LOGISTIS-derived values."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")

    leads = db.query(CMLead).filter(
        or_(
            CMLead.source.is_(None),
            CMLead.source == "",
            CMLead.source.ilike("LOGISTIS%"),
        )
    ).all()

    updated = 0
    for lead in leads:
        texts = [(lead.notes or "")] + [c.content or "" for c in lead.comments]
        for text in texts:
            upper = text.upper()
            if re.search(r'\bFB\b', upper):
                lead.source = "Facebook"; updated += 1; break
            elif re.search(r'\bTIKTOK\b', upper):
                lead.source = "TikTok"; updated += 1; break

    db.commit()
    return {"ok": True, "updated": updated}


@router.post("/backfill-mikropistoseis-cancel")
def backfill_mikropistoseis_cancel(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Backfill: auto-cancel ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ leads that fail eligibility rules
    (ΑΣΦ/ΤΕΙΡΕΣΙΑΣ/ΕΝΕΡΓΗ = ΟΧΙ, or business < 10 months old)."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")

    leads = db.query(CMLead).filter(CMLead.status != "CANCEL").all()
    cancelled = 0
    for lead in leads:
        if mikropistoseis_cancel_check(lead, db):
            cancelled += 1
    db.commit()
    return {"ok": True, "cancelled": cancelled}


@router.post("/{lead_id}/recheck-eligibility")
def recheck_eligibility(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Re-run the ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ eligibility check on a single lead using
    the stored CMBusinessProfile (matchedPrograms, regdate, program_fields).
    Returns whether the lead was cancelled and the reason."""
    lead = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not lead:
        raise HTTPException(status_code=404, detail="Lead not found")
    if lead.status == "CANCEL":
        return {"ok": True, "cancelled": False, "reason": "already_cancelled"}
    if "ΜΙΚΡΟΠΙΣΤΩΣ" not in (lead.program or "").upper():
        return {"ok": True, "cancelled": False, "reason": "not_mikropistoseis"}

    was_cancelled = mikropistoseis_cancel_check(lead, db)
    if was_cancelled:
        db.commit()
    return {"ok": True, "cancelled": was_cancelled, "lead_id": lead_id, "new_status": lead.status}


@router.post("/normalize-consultants")
def normalize_consultants(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Retroactive backfill: set assigned_name = CMUser.full_name for all leads.
    - Leads with assigned_agent_id: fix name to user.full_name.
    - Leads with code-name (ELEFTHERIA, HARIS etc.): lookup via _CONSULTANT_GR, link user."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")

    from routes.cm_leads_ermis import _CONSULTANT_GR
    all_users = db.query(CMUser).all()
    users_by_id = {u.id: u for u in all_users}

    updated = 0
    for lead in db.query(CMLead).all():
        # Case 1: already linked — just ensure name matches full_name
        if lead.assigned_agent_id:
            user = users_by_id.get(lead.assigned_agent_id)
            if user and lead.assigned_name != user.full_name:
                lead.assigned_name = user.full_name
                updated += 1
            continue

        # Case 2: known code name (e.g. "ELEFTHERIA") → lookup by first name
        if lead.assigned_name:
            code = lead.assigned_name.strip().upper()
            first_name = _CONSULTANT_GR.get(code)
            if first_name:
                def _no_accent(s):
                    return ''.join(c for c in unicodedata.normalize('NFD', s) if unicodedata.category(c) != 'Mn').lower()
                fn_stripped = _no_accent(first_name)
                matched = next(
                    (u for u in all_users if fn_stripped in _no_accent(u.full_name or "")),
                    None
                )
                if matched:
                    lead.assigned_name = matched.full_name
                    lead.assigned_agent_id = matched.id
                    updated += 1

    db.commit()
    return {"ok": True, "updated": updated}


@router.post("/upgrade-worked")
def upgrade_worked_leads(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """One-time job: find all NEW LEAD leads that have at least one comment by a
    consultant (not a system/sync author) and upgrade their status to WORKED.
    Admin only."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")

    _SYSTEM_AUTHORS = {"ΕΡΜΗΣ", "Σύστημα", ""}
    # Auto-generated comment prefixes — even when stored under a consultant's name,
    # these are system messages not genuine human input.
    _AUTO_PREFIXES = (
        "🔥 Ανάθεση LOGISTIS",  # LOGISTIS assignment notification
        "📤 Μαζική αποστολή",    # bulk send notification
        "🔗 Αποστολή link",      # bulk onboard notification
    )

    # Subquery: lead_ids that have at least one genuine consultant comment
    q = db.query(CMLeadComment.lead_id).filter(
        CMLeadComment.author_name.isnot(None),
        CMLeadComment.author_name.notin_(_SYSTEM_AUTHORS),
    )
    for prefix in _AUTO_PREFIXES:
        q = q.filter(~CMLeadComment.content.startswith(prefix))
    consultant_lead_ids = q.distinct().subquery()

    leads = (
        db.query(CMLead)
        .filter(CMLead.status == "NEW LEAD", CMLead.id.in_(consultant_lead_ids))
        .all()
    )

    count = 0
    for lead in leads:
        lead.status = "WORKED"
        count += 1

    db.commit()
    return {"ok": True, "upgraded": count}


@router.post("/downgrade-worked")
def downgrade_worked_leads(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Reverse of upgrade-worked: find all WORKED leads that have NO genuine consultant
    comment (only auto-generated or system comments) and set them back to NEW LEAD.
    Admin only."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")

    _SYSTEM_AUTHORS = {"ΕΡΜΗΣ", "Σύστημα", ""}
    _AUTO_PREFIXES = (
        "🔥 Ανάθεση LOGISTIS",
        "📤 Μαζική αποστολή",
        "🔗 Αποστολή link",
    )

    # Subquery: lead_ids that DO have at least one genuine consultant comment
    q_real = db.query(CMLeadComment.lead_id).filter(
        CMLeadComment.author_name.isnot(None),
        CMLeadComment.author_name.notin_(_SYSTEM_AUTHORS),
    )
    for prefix in _AUTO_PREFIXES:
        q_real = q_real.filter(~CMLeadComment.content.startswith(prefix))
    real_comment_lead_ids = q_real.distinct().subquery()

    # WORKED leads that are NOT in the real-comment set
    leads = (
        db.query(CMLead)
        .filter(CMLead.status == "WORKED", ~CMLead.id.in_(real_comment_lead_ids))
        .all()
    )

    count = 0
    for lead in leads:
        lead.status = "NEW LEAD"
        count += 1

    db.commit()
    return {"ok": True, "downgraded": count}


@router.post("/dedup")
def dedup_leads(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Deduplicate leads by AFM+program (any status/date combination).
    Keeps the lead with the highest status in the hierarchy:
    DEAL > HOT > ACTIVE > CALL > NEW LEAD > CANCEL
    Ties broken by lowest ID (oldest lead). Cascades comments and logs. Admin only."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")

    from sqlalchemy import func as _fn

    STATUS_RANK = {"DEAL": 7, "HOT": 6, "ACTIVE": 5, "CALL": 4, "WORKED": 3, "NEW LEAD": 2, "CANCEL": 1}
    WORKED_STATUSES = {"DEAL", "HOT", "ACTIVE", "CALL", "WORKED"}

    def _is_worked(l):
        """A lead that was actively worked — must never be deleted as a loser."""
        return l.status in WORKED_STATUSES or bool(l.comments)

    def _pick_winner(leads):
        """Return the id of the lead to keep.
        Any worked lead (HOT/ACTIVE/CALL/DEAL or has comments) always beats an unworked one.
        Among worked leads, highest status wins; ties broken by lowest id (oldest)."""
        def _sort_key(l):
            rank = STATUS_RANK.get(l.status, 0)
            # Any lead with comments is considered "worked" — boost above blank imports
            if _is_worked(l) and rank < 3:
                rank = 3  # treated as at least CALL level
            return (-rank, l.id)
        return sorted(leads, key=_sort_key)[0].id

    def _merge_into_winner(winner, losers):
        """Move comments/logs from losers into winner, fill missing fields, then delete losers.
        Safety: never delete a worked lead (HOT/ACTIVE/CALL/DEAL or has comments)."""
        from models_cases import CMPortalAssignment as _CPA
        # Hard safety: if any loser is worked, skip this group entirely
        for loser in losers:
            if _is_worked(loser):
                return  # do not merge — too risky to delete a worked lead
        loser_ids = [l.id for l in losers]
        # If ANY loser was intentionally CANCEL (has comments), preserve that on winner
        for loser in losers:
            if loser.status == "CANCEL" and loser.comments and winner.status == "NEW LEAD":
                winner.status = "CANCEL"
                break
        # Move comments to winner
        db.query(CMLeadComment).filter(CMLeadComment.lead_id.in_(loser_ids)).update(
            {"lead_id": winner.id}, synchronize_session=False)
        # Move notification logs to winner
        db.query(CMLeadNotificationLog).filter(CMLeadNotificationLog.lead_id.in_(loser_ids)).update(
            {"lead_id": winner.id}, synchronize_session=False)
        # Fill missing fields on winner from losers (best non-empty value)
        for loser in sorted(losers, key=lambda l: -STATUS_RANK.get(l.status, 0)):
            if not winner.assigned_agent_id and loser.assigned_agent_id:
                winner.assigned_agent_id = loser.assigned_agent_id
                winner.assigned_name = loser.assigned_name
            if not winner.phone and loser.phone:
                winner.phone = loser.phone
            if not winner.email and loser.email:
                winner.email = loser.email
            if not winner.name and loser.name:
                winner.name = loser.name
            if not winner.ermis_token and loser.ermis_token:
                winner.ermis_token = loser.ermis_token
                winner.ermis_status = loser.ermis_status
                winner.ermis_chat_url = loser.ermis_chat_url
        # Unlink portal assignments from losers
        db.query(_CPA).filter(_CPA.cm_lead_id.in_(loser_ids)).update({"cm_lead_id": None}, synchronize_session=False)
        db.query(CMLead).filter(CMLead.id.in_(loser_ids)).delete(synchronize_session=False)

    deleted_total = 0
    groups_affected = 0
    details = []

    # Pass 1: group by (AFM, program) — leads WITH an AFM
    afm_groups = (
        db.query(CMLead.afm, CMLead.program, _fn.count(CMLead.id).label("cnt"))
        .filter(CMLead.afm.isnot(None), CMLead.afm != "")
        .group_by(CMLead.afm, CMLead.program)
        .having(_fn.count(CMLead.id) > 1)
        .all()
    )
    for g in afm_groups:
        leads = (
            db.query(CMLead)
            .filter(CMLead.afm == g.afm, CMLead.program == g.program)
            .all()
        )
        if len(leads) <= 1:
            continue
        keep_id = _pick_winner(leads)
        winner = next(l for l in leads if l.id == keep_id)
        losers = [l for l in leads if l.id != keep_id]
        _merge_into_winner(winner, losers)
        deleted_total += len(losers)
        groups_affected += 1
        details.append({"afm": g.afm, "program": g.program,
                        "kept_id": keep_id, "kept_status": winner.status,
                        "deleted_ids": [l.id for l in losers]})

    # Pass 2: leads WITHOUT AFM — group by (phone, program)
    no_afm_groups = (
        db.query(CMLead.phone, CMLead.program, _fn.count(CMLead.id).label("cnt"))
        .filter((CMLead.afm.is_(None)) | (CMLead.afm == ""),
                CMLead.phone.isnot(None), CMLead.phone != "")
        .group_by(CMLead.phone, CMLead.program)
        .having(_fn.count(CMLead.id) > 1)
        .all()
    )
    for g in no_afm_groups:
        leads = (
            db.query(CMLead)
            .filter((CMLead.afm.is_(None)) | (CMLead.afm == ""),
                    CMLead.phone == g.phone, CMLead.program == g.program)
            .all()
        )
        if len(leads) <= 1:
            continue
        keep_id = _pick_winner(leads)
        winner = next(l for l in leads if l.id == keep_id)
        losers = [l for l in leads if l.id != keep_id]
        _merge_into_winner(winner, losers)
        deleted_total += len(losers)
        groups_affected += 1
        details.append({"phone": g.phone, "program": g.program,
                        "kept_id": keep_id, "kept_status": winner.status,
                        "deleted_ids": [l.id for l in losers]})

    # Pass 3: leads WITH AFM — find no-AFM leads in same program with same phone and merge them in
    db.flush()  # make Pass 1/2 deletes visible before querying
    afm_leads = (
        db.query(CMLead)
        .filter(CMLead.afm.isnot(None), CMLead.afm != "",
                CMLead.phone.isnot(None), CMLead.phone != "")
        .all()
    )
    seen_afm_phone = set()
    for lead in afm_leads:
        key = (lead.phone, lead.program)
        if key in seen_afm_phone:
            continue
        seen_afm_phone.add(key)
        orphans = (
            db.query(CMLead)
            .filter((CMLead.afm.is_(None)) | (CMLead.afm == ""),
                    CMLead.phone == lead.phone, CMLead.program == lead.program)
            .all()
        )
        if not orphans:
            continue
        all_leads = [lead] + orphans
        keep_id = _pick_winner(all_leads)
        winner = next(l for l in all_leads if l.id == keep_id)
        losers = [l for l in all_leads if l.id != keep_id]
        _merge_into_winner(winner, losers)
        deleted_total += len(losers)
        groups_affected += 1
        details.append({"phone": lead.phone, "program": lead.program,
                        "kept_id": keep_id, "kept_status": winner.status,
                        "deleted_ids": [l.id for l in losers]})

    db.commit()
    return {"ok": True, "groups": groups_affected, "deleted": deleted_total, "details": details}


@router.post("/purge-recent")
def purge_recent_leads(
    program: str = Query(...),
    since_minutes: int = Query(120, ge=1, le=20160),
    min_row: Optional[int] = Query(None),
    max_row: Optional[int] = Query(None),
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Delete leads for a program created in the last N minutes (any status).
    Optionally restrict to sheet row range [min_row, max_row].
    Used to undo an accidental mass-import. Admin only."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    from datetime import timedelta
    from models_cases import CMLeadComment, CMLeadNotificationLog, CMPortalAssignment
    cutoff = datetime.utcnow() - timedelta(minutes=since_minutes)
    q = db.query(CMLead).filter(CMLead.program == program, CMLead.created_at >= cutoff)
    if min_row is not None:
        q = q.filter(CMLead.sheet_row_num >= min_row)
    if max_row is not None:
        q = q.filter(CMLead.sheet_row_num <= max_row)
    victims = q.all()
    ids = [v.id for v in victims]
    if not ids:
        return {"ok": True, "deleted": 0}
    db.query(CMLeadComment).filter(CMLeadComment.lead_id.in_(ids)).delete(synchronize_session=False)
    db.query(CMLeadNotificationLog).filter(CMLeadNotificationLog.lead_id.in_(ids)).delete(synchronize_session=False)
    db.query(CMPortalAssignment).filter(CMPortalAssignment.lead_id.in_(ids)).update({"lead_id": None}, synchronize_session=False)
    db.query(CMLead).filter(CMLead.id.in_(ids)).delete(synchronize_session=False)
    db.commit()
    return {"ok": True, "deleted": len(ids)}


@router.post("/sync-logistis-statuses")
def sync_all_logistis_statuses(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """One-time bulk sync: push current CM status to LOGISTIS for every lead that has a portal_case_number. Admin only."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    from routes.cm_portal_integration import push_lead_status_to_logistis
    leads = db.query(CMLead).filter(CMLead.portal_case_number.isnot(None)).all()
    ok, failed, skipped = 0, 0, 0
    errors = []
    for lead in leads:
        try:
            result = push_lead_status_to_logistis(lead)
            if result.get("sent"):
                ok += 1
            else:
                skipped += 1
        except Exception as exc:
            failed += 1
            errors.append({"lead_id": lead.id, "error": str(exc)})
    return {"total": len(leads), "synced": ok, "skipped": skipped, "failed": failed, "errors": errors[:20]}


@router.post("/backfill-programs")
def backfill_programs(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Retroactive backfill: normalize program field to canonical value for all leads."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")

    from routes.cm_leads_sync import _resolve_program
    updated = 0
    for lead in db.query(CMLead).all():
        changed = False
        # Normalize program (short category field)
        if lead.program:
            canonical = _resolve_program(lead.program)
            if canonical and canonical != lead.program:
                lead.program = canonical
                changed = True
        # Override program from program_title or service_type when either gives a
        # definitive canonical (e.g. "...ανέργων..." → ΔΥΠΑ) that differs from stored.
        # Handles cases where program was set by old code that lacked ΔΥΠΑ keywords,
        # and cases where the descriptive title is in service_type (not program_title).
        title_to_check = lead.program_title or lead.service_type
        if title_to_check:
            derived = program_category_from_title(title_to_check)
            if derived and derived != (lead.program or ""):
                lead.program = derived
                changed = True
        # Normalize program_title when it holds a short alias (e.g. "ΤΑΜΕΙΟ ΜΙΚΡΟΠΙΣΤΩΣΕΩΝ")
        # rather than a real descriptive title — clear it so the UI falls back to program.
        if lead.program_title:
            if is_alias_title(lead.program_title, _resolve_program(lead.program_title)):
                lead.program_title = None
                changed = True
        if changed:
            updated += 1
    db.commit()
    return {"ok": True, "updated": updated}


def _fetch_logistis_transcript(case_number: int) -> Optional[str]:
    """Pull the ERMIS chat transcript from LOGISTIS for a given case number.
    Returns the transcript text, or None if unavailable."""
    import requests as _req
    import os as _os
    secret = _os.getenv("IMENTOR_PORTAL_API_KEY", "")
    base = _os.getenv("LOGISTIS_PORTAL_CASES_URL", "https://logistis.i-mentor.gr/api/external/cases")
    if not secret:
        return None
    try:
        url = f"{base}/{case_number}/transcript"
        resp = _req.get(url, headers={"x-api-key": secret}, timeout=15)
        if resp.status_code == 200:
            data = resp.json()
            # Accept either a plain string or a list of {role, text} messages
            if isinstance(data, str):
                return data
            if isinstance(data, list):
                lines = []
                for msg in data:
                    role = (msg.get("role") or "").upper()
                    text = msg.get("text") or msg.get("content") or ""
                    lines.append(f"{role}: {text}")
                return "\n".join(lines) if lines else None
            # Fall back: try "transcript" key
            if isinstance(data, dict):
                return data.get("transcript") or data.get("chatLog") or None
    except Exception:
        pass
    return None


@router.post("/backfill-ermis-transcripts")
def backfill_ermis_transcripts(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Pull ERMIS transcripts from LOGISTIS for all leads that have a portal_case_number
    but no ermis_transcript yet. Calls GET /api/external/cases/{n}/transcript for each."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    candidates = db.query(CMLead).filter(
        CMLead.portal_case_number.isnot(None),
        CMLead.ermis_transcript.is_(None),
    ).all()
    updated = 0
    failed = 0
    for lead in candidates:
        transcript = _fetch_logistis_transcript(lead.portal_case_number)
        if transcript:
            lead.ermis_transcript = transcript
            updated += 1
        else:
            failed += 1
    db.commit()
    return {"ok": True, "updated": updated, "failed": failed, "total": len(candidates)}


@router.put("/{lead_id}/comments/{comment_id}")
def edit_comment(
    lead_id: int,
    comment_id: int,
    req: CommentIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    c = db.query(CMLeadComment).filter(
        CMLeadComment.id == comment_id, CMLeadComment.lead_id == lead_id
    ).first()
    if not c:
        raise HTTPException(status_code=404, detail="Το σχόλιο δεν βρέθηκε")
    c.content = req.content
    c.edited = True
    db.commit()
    db.refresh(c)
    return _comment_to_dict(c)


@router.delete("/{lead_id}/comments/{comment_id}")
def delete_comment(
    lead_id: int,
    comment_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    c = db.query(CMLeadComment).filter(
        CMLeadComment.id == comment_id, CMLeadComment.lead_id == lead_id
    ).first()
    if not c:
        raise HTTPException(status_code=404, detail="Το σχόλιο δεν βρέθηκε")
    db.delete(c)
    db.commit()
    return {"ok": True}


# ── Outreach (reuses Infobip/Viber + Gmail from cm_notifications) ────────────

def _log_lead_notification(db: Session, lead_id: int, ntype: str, name: str,
                           contact: str, subject: str, content: str,
                           status: str, sent_by: str) -> None:
    db.add(CMLeadNotificationLog(
        lead_id=lead_id,
        notification_type=ntype,
        recipient_name=name,
        recipient_contact=contact,
        subject=subject,
        content=content,
        status=status,
        sent_by=sent_by,
    ))
    db.commit()


@router.post("/{lead_id}/send")
def send_to_lead(
    lead_id: int,
    req: SendIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")

    prog_display = l.program_title or l.service_type or l.program or ""
    prog_label = f"«{prog_display}»" if prog_display else ""
    consultant = current_user.full_name or ""
    name = l.name or "συνεργάτη"

    # Viber footer appended to every outbound message
    consultant_line = f"\n👤 {consultant_short(consultant)}" if consultant else ""
    viber_footer = (
        f"{consultant_line}\n"
        "━━━━━━━━━━━━━━━\n"
        "i-Mentor Consulting\n"
        "📞 2810 363007\n"
        "🌐 www.i-mentor.gr · 📧 info@i-mentor.gr"
    )

    results = []
    sent_channels = []

    if req.notification_type in ("viber", "both"):
        if l.phone and req.message:
            prog_display = l.program_title or l.service_type or l.program or ""
            prog_header = f"📋 {prog_display}\n\n" if prog_display else ""
            full_viber = prog_header + req.message.rstrip() + viber_footer
            ok, err = _send_viber(l.phone, full_viber, l.name or "", current_user.full_name, l.service_type or "")
            _log_lead_notification(db, l.id, "viber", l.name or "", l.phone, "", full_viber,
                                   "sent" if ok else "failed", current_user.full_name)
            results.append({"type": "viber", "to": l.phone, "status": "sent" if ok else "failed",
                            "error": err if not ok else None})
            if ok:
                sent_channels.append("Viber")
        else:
            results.append({"type": "viber", "status": "skipped", "error": "Λείπει τηλέφωνο ή μήνυμα"})

    if req.notification_type in ("email", "both"):
        if l.email and (req.body or req.message):
            body_text = (req.body or req.message or "").replace("\n", "<br>")
            subject = req.subject or f"i-Mentor Consulting{' — ' + prog_display if prog_display else ''}"
            consultant_html = (
                f'<p style="margin:0 0 10px;color:#6b7280;font-size:13px;">Σύμβουλος: <b style="color:#1e3a5f;">{consultant_short(consultant)}</b></p>'
            ) if consultant else ""
            prog_header = (
                f'<p style="margin:0 0 16px;font-size:14px;color:#6b7280;">Αφορά το πρόγραμμα: '
                f'<b style="color:#1e3a5f;">{prog_label}</b></p>'
            ) if prog_label else ""
            email_html = f"""<html><body style="margin:0;background:#f3f4f6;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
<div style="max-width:600px;margin:0 auto;">
  <div style="background:#1e3a5f;padding:22px 24px;border-radius:10px 10px 0 0;text-align:center;">
    <a href="https://www.i-mentor.gr" target="_blank" style="display:block;text-decoration:none;border:0;"><img src="https://i-mentor.gr/wp-content/uploads/2026/06/logo-white-transparent.png" alt="i-Mentor Consulting" style="max-height:56px;max-width:220px;width:auto;display:block;margin:0 auto;" /></a>
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 10px 10px;padding:26px 24px;">
    <p style="font-size:16px;margin:0 0 10px;">Αγαπητέ/ή <b>{name}</b>,</p>
    {prog_header}
    <hr style="border:none;border-top:1px solid #eef2f7;margin:16px 0;">
    <div style="font-size:15px;line-height:1.7;margin:0 0 20px;">{body_text}</div>
    <hr style="border:none;border-top:1px solid #eef2f7;margin:16px 0;">
    {consultant_html}
    <div style="background:#f0f4f8;border-radius:8px;padding:14px 16px;margin-top:4px;">
      <p style="margin:0 0 4px;font-size:15px;font-weight:bold;color:#1e3a5f;"><a href="tel:+302810363007" style="color:#1e3a5f;text-decoration:none;">📞 2810 363007</a></p>
      <p style="margin:0;font-size:12px;color:#6b7280;">
        i-Mentor Consulting ·
        <a href="https://www.i-mentor.gr" style="color:#6b7280;text-decoration:none;">www.i-mentor.gr</a> ·
        <a href="mailto:info@i-mentor.gr" style="color:#6b7280;text-decoration:none;">info@i-mentor.gr</a>
      </p>
    </div>
  </div>
</div></body></html>"""
            ok, err = _send_email(l.email, subject, req.body or req.message, html_override=email_html)
            _log_lead_notification(db, l.id, "email", l.name or "", l.email, subject, req.body or req.message,
                                   "sent" if ok else "failed", current_user.full_name)
            results.append({"type": "email", "to": l.email, "status": "sent" if ok else "failed",
                            "error": err if not ok else None})
            if ok:
                sent_channels.append("Email")
        else:
            results.append({"type": "email", "status": "skipped", "error": "Λείπει email ή περιεχόμενο"})

    # Auto-comment so the send appears in the lead's comment history
    if sent_channels:
        msg_preview = (req.message or req.body or "")[:200]
        channels_label = " & ".join(sent_channels)
        prog_note = f" [{prog_display}]" if prog_display else ""
        comment_body = (
            f"📤 Εστάλη μήνυμα μέσω {channels_label}{prog_note}:\n{msg_preview}"
            + ("…" if len(req.message or req.body or "") > 200 else "")
        )
        db.add(CMLeadComment(
            lead_id=l.id,
            user_id=current_user.id,
            content=comment_body,
            author_name=current_user.full_name,
        ))

    db.commit()
    return {"results": results}


# ── Bulk message to multiple leads ─────────────────────────────────────────

class BulkAssignReq(BaseModel):
    lead_ids: List[int]
    agent_id: Optional[int] = None   # None → remove the consultant


@router.post("/bulk-assign")
def bulk_assign_leads(
    req: BulkAssignReq,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Assign (or un-assign) one consultant to many leads in a single transaction."""
    if not req.lead_ids:
        raise HTTPException(status_code=400, detail="Δεν επιλέχθηκαν leads")
    agent = None
    if req.agent_id is not None:
        agent = db.query(CMUser).filter(CMUser.id == req.agent_id).first()
        if not agent:
            raise HTTPException(status_code=404, detail="Ο σύμβουλος δεν βρέθηκε")
    leads = db.query(CMLead).filter(CMLead.id.in_(req.lead_ids)).all()
    for l in leads:
        l.assigned_agent_id = agent.id if agent else None
        l.assigned_name = agent.full_name if agent else None
    db.commit()
    log.info("[bulk-assign] %s assigned %d leads → %s", current_user.full_name, len(leads),
             agent.full_name if agent else "(none)")
    return {"updated": len(leads), "requested": len(req.lead_ids),
            "assigned_name": agent.full_name if agent else None}


class BulkNotifyReq(BaseModel):
    lead_ids: list
    notification_type: str  # viber | email | both
    message: str
    subject: Optional[str] = None

@router.post("/bulk-notify")
def bulk_notify_leads(
    req: BulkNotifyReq,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if not req.lead_ids or not req.message.strip():
        raise HTTPException(status_code=400, detail="Απαιτούνται leads και μήνυμα")
    if len(req.lead_ids) > 500:
        raise HTTPException(status_code=400, detail="Μέγιστο 500 leads ανά αποστολή")

    # Snapshot lead data before the background thread starts (avoids session sharing)
    consultant = current_user.full_name or ""
    user_id = current_user.id
    notification_type = req.notification_type
    message = req.message
    subject_override = req.subject
    lead_ids = list(req.lead_ids)

    leads_snapshot = []
    for l in db.query(CMLead).filter(CMLead.id.in_(lead_ids)).all():
        leads_snapshot.append({
            "id": l.id,
            "name": l.name or "",
            "phone": l.phone or "",
            "email": l.email or "",
            "service_type": l.service_type or "",
            "program": l.program or "",
            "program_title": l.program_title or "",
        })

    def _worker():
        from database import SessionLocal
        wdb = SessionLocal()
        try:
            consultant_line = f"\n👤 {consultant_short(consultant)}" if consultant else ""
            viber_footer = (
                f"{consultant_line}\n"
                "━━━━━━━━━━━━━━━\n"
                "i-Mentor Consulting\n"
                "📞 2810 363007\n"
                "🌐 www.i-mentor.gr · 📧 info@i-mentor.gr"
            )
            for snap in leads_snapshot:
                prog_display = snap["program_title"] or snap["service_type"] or snap["program"]
                name = snap["name"] or "συνεργάτη"
                sent_channels = []

                if notification_type in ("viber", "both") and snap["phone"]:
                    prog_header = f"📋 {prog_display}\n\n" if prog_display else ""
                    full_viber = prog_header + message.rstrip() + viber_footer
                    ok, _ = _send_viber(snap["phone"], full_viber, snap["name"], consultant, snap["service_type"])
                    _log_lead_notification(wdb, snap["id"], "viber", snap["name"], snap["phone"], "",
                                           full_viber, "sent" if ok else "failed", consultant)
                    if ok:
                        sent_channels.append("Viber")

                if notification_type in ("email", "both") and snap["email"]:
                    body_text = message.replace("\n", "<br>")
                    prog_label = f"«{prog_display}»" if prog_display else ""
                    subj = subject_override or f"i-Mentor Consulting{' — ' + prog_display if prog_display else ''}"
                    consultant_html = (
                        f'<p style="margin:0 0 10px;color:#6b7280;font-size:13px;">Σύμβουλος: <b style="color:#1e3a5f;">{consultant_short(consultant)}</b></p>'
                    ) if consultant else ""
                    prog_header_html = (
                        f'<p style="margin:0 0 16px;font-size:14px;color:#6b7280;">Αφορά το πρόγραμμα: '
                        f'<b style="color:#1e3a5f;">{prog_label}</b></p>'
                    ) if prog_label else ""
                    email_html = f"""<html><body style="margin:0;background:#f3f4f6;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
<div style="max-width:600px;margin:0 auto;">
  <div style="background:#1e3a5f;padding:22px 24px;border-radius:10px 10px 0 0;text-align:center;">
    <a href="https://www.i-mentor.gr" target="_blank" style="display:block;text-decoration:none;border:0;"><img src="https://i-mentor.gr/wp-content/uploads/2026/06/logo-white-transparent.png" alt="i-Mentor Consulting" style="max-height:56px;max-width:220px;width:auto;display:block;margin:0 auto;" /></a>
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 10px 10px;padding:26px 24px;">
    <p style="font-size:16px;margin:0 0 10px;">Αγαπητέ/ή <b>{name}</b>,</p>
    {prog_header_html}
    <hr style="border:none;border-top:1px solid #eef2f7;margin:16px 0;">
    <div style="font-size:15px;line-height:1.7;margin:0 0 20px;">{body_text}</div>
    <hr style="border:none;border-top:1px solid #eef2f7;margin:16px 0;">
    {consultant_html}
    <div style="background:#f0f4f8;border-radius:8px;padding:14px 16px;margin-top:4px;">
      <p style="margin:0 0 4px;font-size:15px;font-weight:bold;color:#1e3a5f;"><a href="tel:+302810363007" style="color:#1e3a5f;text-decoration:none;">📞 2810 363007</a></p>
      <p style="margin:0;font-size:12px;color:#6b7280;">
        i-Mentor Consulting ·
        <a href="https://www.i-mentor.gr" style="color:#6b7280;text-decoration:none;">www.i-mentor.gr</a> ·
        <a href="mailto:info@i-mentor.gr" style="color:#6b7280;text-decoration:none;">info@i-mentor.gr</a>
      </p>
    </div>
  </div>
</div></body></html>"""
                    ok, _ = _send_email(snap["email"], subj, message, html_override=email_html)
                    _log_lead_notification(wdb, snap["id"], "email", snap["name"], snap["email"],
                                           subj, message, "sent" if ok else "failed", consultant)
                    if ok:
                        sent_channels.append("Email")

                if sent_channels:
                    channels_label = " & ".join(sent_channels)
                    prog_note = f" [{prog_display}]" if prog_display else ""
                    msg_preview = message[:200]
                    wdb.add(CMLeadComment(
                        lead_id=snap["id"],
                        user_id=user_id,
                        content=f"📤 Μαζική αποστολή μέσω {channels_label}{prog_note}:\n{msg_preview}"
                                + ("…" if len(message) > 200 else ""),
                        author_name=consultant,
                    ))
                    wdb.commit()
        except Exception as exc:
            log.exception("bulk_notify_leads worker error: %s", exc)
        finally:
            wdb.close()

    threading.Thread(target=_worker, daemon=True).start()
    return {"queued": len(leads_snapshot), "total": len(lead_ids)}


# ── Onboarding via public link (no auth) ────────────────────────────────────

FRONTEND_BASE = "https://consult.i-mentor.gr"
LOGISTIS_WIDGET_URL = "https://logistis.i-mentor.gr/api/external/widget-sessions"

import requests as _req_mod


def _create_widget_session(afm: str, name: str = "", email: str = "", phone: str = "",
                           lead_id: int = None) -> Optional[str]:
    """Call LOGISTIS to create a per-client eligibility widget session.
    Returns the public check URL or None on failure."""
    import os
    secret = os.getenv("IMENTOR_PORTAL_API_KEY", "")
    if not secret or not afm:
        return None
    body = {"afm": afm}
    if name:
        body["clientName"] = name
    if email:
        body["email"] = email
    if phone:
        body["phone"] = phone
    if lead_id:
        body["leadRef"] = str(lead_id)
    try:
        resp = _req_mod.post(
            LOGISTIS_WIDGET_URL,
            json=body,
            headers={"x-api-key": secret},
            timeout=10,
        )
        if resp.status_code in (200, 201):
            return resp.json().get("url")
        log.warning("LOGISTIS widget-session error %s: %s", resp.status_code, resp.text[:200])
    except Exception as exc:
        log.warning("LOGISTIS widget-session failed: %s", exc)
    return None


def _ensure_onboard_token(lead: CMLead, db: Session) -> str:
    if not lead.onboard_token:
        lead.onboard_token = str(uuid.uuid4())
        db.commit()
    return lead.onboard_token


@router.get("/public/{token}")
def onboard_get(token: str, db: Session = Depends(get_db)):
    lead = db.query(CMLead).filter(CMLead.onboard_token == token).first()
    if not lead:
        raise HTTPException(status_code=404, detail="Ο σύνδεσμος δεν είναι έγκυρος")
    prog = lead.program_title or lead.service_type or lead.program or ""
    return {
        "name": lead.name or "",
        "program": prog,
        "has_afm": bool((lead.afm or "").strip()),
        "ermis_started": bool(lead.ermis_token or lead.ermis_status),
        "ermis_chat_url": lead.ermis_chat_url or None,
        "logistis_url": None,
    }


@router.post("/public/{token}")
def onboard_submit(token: str, body: dict, db: Session = Depends(get_db)):
    lead = db.query(CMLead).filter(CMLead.onboard_token == token).first()
    if not lead:
        raise HTTPException(status_code=404, detail="Ο σύνδεσμος δεν είναι έγκυρος")

    raw_afm = str(body.get("afm", "")).strip()
    # Pad 8-digit AFM to 9
    if re.fullmatch(r"[0-9]{8}", raw_afm):
        raw_afm = "0" + raw_afm
    if not re.fullmatch(r"[0-9]{9}", raw_afm):
        raise HTTPException(status_code=422, detail="Το ΑΦΜ πρέπει να αποτελείται από 9 ψηφία")

    if not lead.afm:
        lead.afm = raw_afm
    db.commit()
    db.refresh(lead)

    # Try LOGISTIS widget session first (gives instant eligibility + ΕΡΜΗΣ links per program)
    widget_url = _create_widget_session(
        afm=lead.afm,
        name=lead.name or "",
        email=lead.email or "",
        phone=lead.phone or "",
        lead_id=lead.id,
    )

    db.refresh(lead)
    return {
        "success": True,
        "name": lead.name or "",
        "logistis_url": widget_url,
        "ermis_chat_url": lead.ermis_chat_url or None,
    }


# ── Bulk onboarding link dispatch ───────────────────────────────────────────

class BulkOnboardReq(BaseModel):
    lead_ids: list
    notification_type: str  # viber | email | both
    custom_message: str = ""  # optional extra line inserted after intro


@router.post("/bulk-onboard")
def bulk_onboard_leads(
    req: BulkOnboardReq,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if not req.lead_ids:
        raise HTTPException(status_code=400, detail="Απαιτούνται leads")
    if len(req.lead_ids) > 500:
        raise HTTPException(status_code=400, detail="Μέγιστο 500 leads ανά αποστολή")

    consultant = current_user.full_name or ""
    user_id = current_user.id
    notification_type = req.notification_type
    custom_message = (req.custom_message or "").strip()

    # Generate onboard tokens (for leads without AFM) and snapshot
    # Deduplicate IDs to avoid sending the same lead twice
    unique_ids = list(dict.fromkeys(int(i) for i in req.lead_ids))
    leads_snapshot = []
    seen_phones: set = set()
    for lead in db.query(CMLead).filter(CMLead.id.in_(unique_ids)).all():
        token = _ensure_onboard_token(lead, db)
        # Skip duplicate phone numbers — same person selected twice under different records
        phone_key = _phone_key(lead.phone)
        if phone_key and phone_key in seen_phones:
            continue
        if phone_key:
            seen_phones.add(phone_key)
        leads_snapshot.append({
            "id": lead.id,
            "name": lead.name or "",
            "phone": lead.phone or "",
            "email": lead.email or "",
            "afm": (lead.afm or "").strip(),
            "service_type": lead.service_type or "",
            "program": lead.program or "",
            "program_title": lead.program_title or "",
            "onboard_token": token,
        })

    def _worker():
        from database import SessionLocal
        wdb = SessionLocal()
        try:
            consultant_line = f"\n👤 {consultant_short(consultant)}" if consultant else ""
            viber_footer = (
                f"{consultant_line}\n"
                "━━━━━━\n"
                "i-Mentor Consulting\n"
                "📞 2810 363007\n"
                "🌐 www.i-mentor.gr"
            )
            for snap in leads_snapshot:
                prog = snap["program_title"] or snap["service_type"] or snap["program"]
                name = snap["name"] or "συνεργάτη"
                # Leads WITH AFM → LOGISTIS widget (instant eligibility + ΕΡΜΗΣ links)
                # Leads WITHOUT AFM → our own onboard page (collects AFM first)
                if snap["afm"]:
                    link = _create_widget_session(
                        afm=snap["afm"], name=snap["name"], email=snap["email"],
                        phone=snap["phone"], lead_id=snap["id"],
                    ) or f"{FRONTEND_BASE}/onboard/{snap['onboard_token']}"
                else:
                    link = f"{FRONTEND_BASE}/onboard/{snap['onboard_token']}"
                sent_channels = []

                if notification_type in ("viber", "both") and snap["phone"]:
                    prog_header = f"📋 {prog}\n\n" if prog else ""
                    prog_line = f" για το πρόγραμμα {prog}" if prog else ""
                    custom_block = f"\n\n{custom_message}" if custom_message else ""
                    viber_body = (
                        f"Αγαπητέ/ή {name},\n\n"
                        f"Είμαστε η i-Mentor Consulting, η εταιρεία συμβουλευτικής για την οποία εκφράσατε ενδιαφέρον{prog_line}."
                        f"{custom_block}\n\n"
                        f"Ελέγξτε άμεσα όλα τα επιχορηγούμενα & χρηματοδοτικά προγράμματα που αφορούν την επιχείρησή σας σε λιγότερο από 2 δευτερόλεπτα:\n\n"
                        f"🔗 {link}"
                    )
                    full_viber = prog_header + viber_body + viber_footer
                    ok, _ = _send_viber(snap["phone"], full_viber, snap["name"], consultant, snap["service_type"])
                    _log_lead_notification(wdb, snap["id"], "viber", snap["name"], snap["phone"],
                                           "", full_viber, "sent" if ok else "failed", consultant)
                    if ok:
                        sent_channels.append("Viber")

                if notification_type in ("email", "both") and snap["email"]:
                    prog_label = f"«{prog}»" if prog else ""
                    subj = f"i-Mentor Consulting — Επιχορηγούμενα Προγράμματα{' ' + prog_label if prog_label else ''}"
                    consultant_html = (
                        f'<p style="margin:0;font-size:13px;color:#6b7280;">Σύμβουλος: '
                        f'<b style="color:#1e3a5f;">{consultant_short(consultant)}</b></p>'
                    ) if consultant else ""
                    prog_badge_html = (
                        f'<div style="display:inline-block;background:#eff6ff;border:1px solid #bfdbfe;'
                        f'border-radius:6px;padding:4px 12px;font-size:13px;color:#1e40af;margin-bottom:20px;">'
                        f'📋 {prog}</div>'
                    ) if prog else ""
                    custom_html = (
                        f'<p style="font-size:15px;line-height:1.7;margin:0 0 20px;color:#374151;">{custom_message}</p>'
                    ) if custom_message else ""
                    prog_line_text = f" για το πρόγραμμα {prog}" if prog else ""
                    email_html = f"""<html><body style="margin:0;background:#f3f4f6;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
<div style="max-width:600px;margin:0 auto;">
  <div style="background:#1e3a5f;padding:22px 24px;border-radius:10px 10px 0 0;text-align:center;">
    <a href="https://www.i-mentor.gr" target="_blank" style="display:block;text-decoration:none;border:0;"><img src="https://i-mentor.gr/wp-content/uploads/2026/06/logo-white-transparent.png" alt="i-Mentor Consulting" style="max-height:56px;max-width:220px;width:auto;display:block;margin:0 auto;" /></a>
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 10px 10px;padding:26px 24px;">
    <p style="font-size:16px;margin:0 0 16px;">Αγαπητέ/ή <b>{name}</b>,</p>
    {prog_badge_html}
    <p style="font-size:15px;line-height:1.7;margin:0 0 16px;color:#374151;">
      Είμαστε η <b>i-Mentor Consulting</b>, η εταιρεία συμβουλευτικής για την οποία εκφράσατε ενδιαφέρον{prog_line_text}.
    </p>
    {custom_html}
    <p style="font-size:15px;line-height:1.7;margin:0 0 24px;color:#374151;">
      Ελέγξτε άμεσα όλα τα <b>επιχορηγούμενα &amp; χρηματοδοτικά προγράμματα</b> που αφορούν την επιχείρησή σας σε λιγότερο από 2 δευτερόλεπτα:
    </p>
    <div style="text-align:center;margin:0 0 24px;">
      <a href="{link}" style="display:inline-block;background:#1e3a5f;color:#ffffff;text-decoration:none;font-weight:bold;font-size:16px;padding:14px 32px;border-radius:8px;">
        Έλεγχος Επιλεξιμότητας →
      </a>
    </div>
    <hr style="border:none;border-top:1px solid #eef2f7;margin:16px 0;">
    {consultant_html}
    <div style="background:#f0f4f8;border-radius:8px;padding:14px 16px;margin-top:8px;">
      <p style="margin:0 0 4px;font-size:15px;font-weight:bold;color:#1e3a5f;"><a href="tel:+302810363007" style="color:#1e3a5f;text-decoration:none;">📞 2810 363007</a></p>
      <p style="margin:0;font-size:12px;color:#6b7280;">
        i-Mentor Consulting ·
        <a href="https://www.i-mentor.gr" style="color:#6b7280;text-decoration:none;">www.i-mentor.gr</a> ·
        <a href="mailto:info@i-mentor.gr" style="color:#6b7280;text-decoration:none;">info@i-mentor.gr</a>
      </p>
    </div>
  </div>
</div></body></html>"""
                    plain = (
                        f"Αγαπητέ/ή {name},\n\n"
                        f"Είμαστε η i-Mentor Consulting, η εταιρεία συμβουλευτικής για την οποία εκφράσατε ενδιαφέρον{prog_line_text}.\n\n"
                        + (f"{custom_message}\n\n" if custom_message else "")
                        + f"Ελέγξτε άμεσα όλα τα επιχορηγούμενα & χρηματοδοτικά προγράμματα της επιχείρησής σας:\n{link}\n\n"
                        f"i-Mentor Consulting · 2810 363007 · info@i-mentor.gr"
                    )
                    ok, _ = _send_email(snap["email"], subj, plain, html_override=email_html)
                    _log_lead_notification(wdb, snap["id"], "email", snap["name"], snap["email"],
                                           subj, plain, "sent" if ok else "failed", consultant)
                    if ok:
                        sent_channels.append("Email")

                if sent_channels:
                    channels_label = " & ".join(sent_channels)
                    prog_note = f" [{prog}]" if prog else ""
                    wdb.add(CMLeadComment(
                        lead_id=snap["id"],
                        user_id=user_id,
                        content=f"🔗 Αποστολή link καταχώρησης ΑΦΜ μέσω {channels_label}{prog_note}",
                        author_name=consultant,
                    ))
                    wdb.commit()
        except Exception as exc:
            log.exception("bulk_onboard_leads worker error: %s", exc)
        finally:
            wdb.close()

    threading.Thread(target=_worker, daemon=True).start()
    return {"queued": len(leads_snapshot), "total": len(req.lead_ids)}


# ── Lead → Case conversion ──────────────────────────────────────────────────

@router.post("/{lead_id}/convert-to-case")
def convert_to_case(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    if l.linked_case_id:
        existing = db.query(CMCase).filter(CMCase.id == l.linked_case_id).first()
        if existing:
            return {"created": False, **case_to_dict(existing)}

    program = l.program
    statuses = get_all_statuses_for_program(program) if program else []
    first_status = statuses[0] if statuses else "ΕΝΑΡΞΗ / ΑΠΟΔΟΣΗ ΑΦΜ"

    case = CMCase(
        client_name=l.name,
        phone=l.phone,
        email=l.email,
        afm=l.afm,
        service_type=l.service_type or program,
        program_category=program,
        status=first_status,
        assigned_agent_id=l.assigned_agent_id,
        notes=l.notes,
        status_changed_at=datetime.utcnow(),
    )
    db.add(case)
    db.flush()
    l.linked_case_id = case.id
    if l.status != "DEAL":
        l.status = "DEAL"
    db.commit()
    db.refresh(case)
    return {"created": True, **case_to_dict(case)}


# ── Duplicate detection & merge ─────────────────────────────────────────────

@router.get("/{lead_id}/duplicates")
def lead_duplicates(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Other leads that share this lead's phone (digit-normalized) or email."""
    lead = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not lead:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")

    pkey = _phone_key(lead.phone)
    email_l = (lead.email or "").strip().lower()

    conds = []
    if len(pkey) >= 8:
        # right(regexp_replace(phone,'\D','','g'), 10) == pkey  (Postgres)
        digits = sa_func.regexp_replace(CMLead.phone, r"[^0-9]", "", "g")
        conds.append(and_(CMLead.phone.isnot(None), CMLead.phone != "",
                          sa_func.right(digits, 10) == pkey))
    if email_l:
        conds.append(and_(CMLead.email.isnot(None), CMLead.email != "",
                          sa_func.lower(sa_func.trim(CMLead.email)) == email_l))
    if not conds:
        return {"count": 0, "items": []}

    rows = db.query(CMLead).filter(CMLead.id != lead.id, or_(*conds)).limit(50).all()
    items = []
    for r in rows:
        same_phone = len(pkey) >= 8 and _phone_key(r.phone) == pkey
        same_email = bool(email_l) and (r.email or "").strip().lower() == email_l
        items.append({
            "id": r.id,
            "name": r.name,
            "consultant": r.assigned_name or (r.assigned_agent.full_name if r.assigned_agent else None),
            "status": r.status,
            "phone": r.phone,
            "email": r.email,
            "created_at": r.created_at.isoformat() if r.created_at else None,
            "same_phone": bool(same_phone),
            "same_email": bool(same_email),
        })
    return {"count": len(items), "items": items}


def _merge_lead_into(db: Session, primary: CMLead, dup: CMLead) -> None:
    """Move dup's comments/logs onto primary, fill empty primary fields, delete dup.
    Caller commits."""
    db.execute(sa_text("UPDATE cm_lead_comments SET lead_id = :p WHERE lead_id = :d"),
               {"p": primary.id, "d": dup.id})
    db.execute(sa_text("UPDATE cm_lead_notification_logs SET lead_id = :p WHERE lead_id = :d"),
               {"p": primary.id, "d": dup.id})
    for f in ["phone", "phone2", "email", "afm", "service_type", "program", "program_title",
              "assigned_name", "assigned_agent_id", "source", "notes",
              "next_call_date", "total_amount", "program_fields",
              "ermis_token", "ermis_chat_url", "ermis_status", "ermis_transcript",
              "portal_case_number", "portal_case_link", "linked_case_id"]:
        if not getattr(primary, f) and getattr(dup, f):
            setattr(primary, f, getattr(dup, f))
    db.delete(dup)


@router.post("/{lead_id}/merge/{other_id}")
def merge_leads(
    lead_id: int,
    other_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Merge `other_id` into `lead_id`: move its comments, fill empty fields on
    the primary, then delete the duplicate. Keeps the primary's own data."""
    if lead_id == other_id:
        raise HTTPException(status_code=400, detail="Επίλεξε δύο διαφορετικά leads")
    primary = db.query(CMLead).filter(CMLead.id == lead_id).first()
    dup = db.query(CMLead).filter(CMLead.id == other_id).first()
    if not primary or not dup:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    _merge_lead_into(db, primary, dup)
    db.commit()
    db.refresh(primary)
    return lead_to_dict(primary, include_comments=True)


_STATUS_RANK = {"HOT": 6, "ACTIVE": 5, "DEAL": 4, "CALL": 3, "WORKED": 2, "NEW LEAD": 1, "CANCEL": 0}


def _merge_priority(l: CMLead):
    """Sort key to choose the primary within a duplicate set: prefer a non-CANCEL
    lead, then one with a transcript, then most contact info, then the oldest."""
    return (
        0 if (l.status or "") == "CANCEL" else 1,
        1 if l.ermis_transcript else 0,
        1 if (l.phone or "").strip() else 0,
        1 if (l.email or "").strip() else 0,
        -l.id,
    )


@router.post("/merge-duplicates")
def merge_duplicate_gemi_leads(
    dry_run: bool = False,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """One-off cleanup: merge duplicate LOGISTIS/ΕΡΜΗΣ leads for the same ΑΦΜ +
    program. Within a category, if there's ≤1 distinct program title, the whole
    group is one program → merge; otherwise merge only exact-title duplicates.
    Keeps the lead carrying the transcript. Normal sheet/manual leads are untouched."""
    if getattr(current_user, "role", None) != "admin":
        raise HTTPException(status_code=403, detail="Μόνο διαχειριστές")

    leads = [l for l in db.query(CMLead).all() if _is_logistis_lead(l) and (l.afm or "").strip()]
    # group by (afm, category)
    groups: dict = {}
    for l in leads:
        groups.setdefault((l.afm.strip(), l.program or ""), []).append(l)

    merged = 0
    report = []
    for (afm, cat), members in groups.items():
        if len(members) < 2:
            continue
        titles = {(l.program_title or "").strip().lower() for l in members if (l.program_title or "").strip()}
        # decide merge-sets
        merge_sets = []
        if len(titles) <= 1:
            merge_sets.append(members)                      # same program → merge all
        else:
            by_title = {}
            for l in members:
                by_title.setdefault((l.program_title or "").strip().lower(), []).append(l)
            merge_sets = [g for g in by_title.values() if len(g) > 1]
        for mset in merge_sets:
            if len(mset) < 2:
                continue
            mset.sort(key=_merge_priority, reverse=True)
            primary, dups = mset[0], mset[1:]
            # Keep the most-active status of the whole set (never leave it CANCEL
            # when a HOT/active member existed).
            best_status = max((m.status or "" for m in mset), key=lambda s: _STATUS_RANK.get(s, 0))
            report.append({"afm": afm, "category": cat, "kept": primary.id,
                           "status": best_status, "merged": [d.id for d in dups]})
            if not dry_run:
                if _STATUS_RANK.get(best_status, 0) > _STATUS_RANK.get(primary.status or "", 0):
                    primary.status = best_status
                for d in dups:
                    _merge_lead_into(db, primary, d)
                    merged += 1
    if not dry_run:
        db.commit()
    return {"merged": merged if not dry_run else sum(len(r["merged"]) for r in report),
            "groups_affected": len(report), "dry_run": dry_run, "report": report[:200]}


# ---------------------------------------------------------------------------
# Lead-to-Finance intake
# ---------------------------------------------------------------------------

class FinanceIntakePayload(BaseModel):
    invoice_type: str                   # ΤΙΜΟΛΟΓΙΟ | ΑΠΟΔΕΙΞΗ | ΑΝΕΥ
    amount_collected: float
    vat_amount: float
    organization: str                   # ΑΠΟΣΤΟΛΑΚΗΣ | I-MENTOR
    service_type: str
    targeting_category: str             # ΠΩΛΗΣΗ ΑΙΤΗΣΗΣ | ΠΩΛΗΣΗ ΥΛΟΠΟΙΗΣΗΣ
    work_status: str
    description: str
    sale_date: Optional[str] = None     # ISO date, defaults to today
    source_referral: Optional[str] = None  # override lead.source if provided
    address: Optional[str] = None       # required for ΑΝΕΥ
    city: Optional[str] = None
    amount_application: Optional[float] = None
    amount_implementation: Optional[float] = None


@router.post("/{lead_id}/send-to-finance")
def send_lead_to_finance(
    lead_id: int,
    body: FinanceIntakePayload,
    db: Session = Depends(get_db),
    current_user: CMUser = Depends(get_current_user),
):
    import os as _os
    import requests as _req
    import logging as _log
    _logger = _log.getLogger(__name__)

    try:
        return _send_to_finance_inner(lead_id, body, db, current_user, _os, _req, _logger)
    except HTTPException:
        raise
    except Exception as exc:
        _logger.exception("send-to-finance unhandled error for lead %s", lead_id)
        raise HTTPException(status_code=422, detail=f"Εσωτερικό σφάλμα: {exc}")


def _send_to_finance_inner(lead_id, body, db, current_user, _os, _req, _logger):
    lead = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not lead:
        raise HTTPException(status_code=404, detail="Lead not found")

    api_key = _os.getenv("LEAD_INTAKE_API_KEY", "")
    if not api_key:
        raise HTTPException(status_code=422, detail="LEAD_INTAKE_API_KEY not configured on server")

    sale_date = body.sale_date or date.today().isoformat()
    external_id = f"cm-{lead_id}-{sale_date.replace('-', '')}-{body.invoice_type}"

    def _trim(s, n=255):
        return (s or "")[:n]

    payload = {
        "external_id": _trim(external_id, 200),
        "source": "case_management",
        "customer_name": _trim(lead.name),
        "vat_number": _trim(lead.afm),
        "phone": _trim(lead.phone),
        "email": _trim(lead.email),
        "sales_agent": _trim(lead.assigned_name or current_user.username),
        "sale_date": sale_date,
        "source_referral": _trim(body.source_referral or lead.source or ""),
        "invoice_type": _trim(body.invoice_type, 50),
        "amount_collected": body.amount_collected,
        "vat_amount": body.vat_amount,
        "organization": _trim(body.organization, 100),
        "service_type": _trim(body.service_type),
        "targeting_category": _trim(body.targeting_category),
        "work_status": _trim(body.work_status),
        "description": _trim(body.description),
    }
    # Log all string field lengths to help diagnose any future overflow
    _str_lens = {k: len(v) for k, v in payload.items() if isinstance(v, str)}
    _logger.info("send-to-finance payload lengths for lead %s: %s", lead_id, _str_lens)
    if body.address:
        payload["address"] = _trim(body.address)
    if body.city:
        payload["city"] = _trim(body.city)
    if body.amount_application is not None:
        payload["amount_application"] = body.amount_application
    if body.amount_implementation is not None:
        payload["amount_implementation"] = body.amount_implementation

    finance_url = _os.getenv("FINANCE_APP_URL", "https://finance.i-mentor.gr")
    try:
        resp = _req.post(
            f"{finance_url}/api/lead-intake",
            json=payload,
            headers={"x-api-key": api_key},
            timeout=15,
        )
        resp.raise_for_status()
    except _req.exceptions.HTTPError as exc:
        r = exc.response
        if r is not None and r.status_code == 404:
            raise HTTPException(status_code=422, detail="Η υπηρεσία των Οικονομικών δεν είναι ακόμα έτοιμη. Παρακαλώ δοκιμάστε αργότερα.")
        detail = r.text[:400] if r is not None else str(exc)
        raise HTTPException(status_code=422, detail=f"Finance API error: {detail}")
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Finance API unreachable: {exc}")

    try:
        finance_resp = resp.json() if resp.content else {}
    except Exception:
        finance_resp = {"raw": resp.text[:200]}

    lead.finance_sent_at = datetime.utcnow()
    lead.finance_amount_sent = body.amount_collected
    db.commit()

    # Notify owner via Viber
    try:
        from routes.cm_notifications import _send_viber as _sv
        _amount = f"{body.amount_collected:,.2f} €" if body.amount_collected is not None else "—"
        _agent = current_user.full_name or current_user.username
        _msg = (
            f"💰 Νέα αποστολή στα Οικονομικά\n"
            f"Πελάτης: {lead.name or '—'}\n"
            f"Ποσό: {_amount}\n"
            f"Σύμβουλος: {_agent}\n"
            f"Πρόγραμμα: {body.service_type or lead.program or '—'}"
        )
        _sv("6973315365", _msg)
    except Exception as _ve:
        _logger.warning("Finance Viber notify failed: %s", _ve)

    return {"ok": True, "external_id": external_id, "finance_response": finance_resp}


