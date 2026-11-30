"""
ΕΡΜΗΣ AI pre-screening integration.

ΕΡΜΗΣ is hosted in the sibling LOGISTIS app. We spawn a screening session per
lead (outbound POST), send the client the returned chat link, and receive the
transcript + eligibility back via an inbound webhook. Mirrors the shared-secret
x-api-key pattern in cm_portal_integration.py.

Contract (LOGISTIS dev implements their side):
  Outbound  us → LOGISTIS: POST {LOGISTIS_ERMIS_SESSION_URL}
    headers {x-api-key: IMENTOR_PORTAL_API_KEY}
    body    {leadRef, name, phone, email, afm, program, callbackUrl}
    → 200   {token, chatUrl}
  Inbound   LOGISTIS → us: POST /api/cm/leads/ermis/webhook
    headers {x-api-key: IMENTOR_PORTAL_API_KEY}
    body    {event:"ermis.completed", token, leadRef, eligibility, transcript, completedAt}
            (interim event "ermis.progress" also accepted)
"""
import os
import json
import logging
import threading
from datetime import datetime, date
from typing import Optional, List

import requests
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from auth_cases import get_current_user, CMUser
from database import get_db, SessionLocal
from models_cases import CMLead, CMLeadNotificationLog
from routes.cm_portal_integration import _shared_secret, _verify_portal_key, _upsert_business_profile
from routes.cm_notifications import _send_viber, _send_email

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/cm/leads", tags=["cm-leads-ermis"])

ERMIS_SESSION_URL = os.getenv(
    "LOGISTIS_ERMIS_SESSION_URL", "https://logistis.i-mentor.gr/api/external/ermis-sessions"
)
# Public base of THIS app, used to build the webhook callback URL we hand LOGISTIS.
SELF_BASE_URL = os.getenv("SELF_PUBLIC_BASE_URL", "https://consult.i-mentor.gr")

# Grammatical gender of consultants → correct Greek article (Ο/Η)
_FEMININE_CONSULTANTS = {"ELEFTHERIA", "STELLA", "VALLIA", "SOFIA",
                         "ΕΛΕΥΘΕΡΙΑ", "ΣΤΕΛΛΑ", "ΒΑΛΙΑ", "ΒΑΛΛΙΑ", "ΣΟΦΙΑ",
                         "ΣΤΡΙΛΙΓΚΑ ΕΛΕΥΘΕΡΙΑ"}
_MASCULINE_CONSULTANTS = {"HARIS", "CHRISTOS", "ΧΑΡΗΣ", "ΧΡΗΣΤΟΣ", "ΜΑΝΟΣ", "MANOS", "ΖΑΧΑΡΙΑΣ", "ΝΙΚΟΣ"}


def _strip_gr_accents(s: str) -> str:
    import unicodedata
    return ''.join(c for c in unicodedata.normalize('NFD', s) if unicodedata.category(c) != 'Mn')


def _consultant_article(name: Optional[str]) -> str:
    if not name:
        return "ο/η"
    n = _strip_gr_accents(name.strip()).upper()
    first = n.split()[-1] if n.split() else n   # names are stored "Surname First"
    if n in _FEMININE_CONSULTANTS or first in _FEMININE_CONSULTANTS:
        return "η"
    if n in _MASCULINE_CONSULTANTS or first in _MASCULINE_CONSULTANTS:
        return "ο"
    return "ο/η"


# Greek display names for consultants (LOGISTIS/ΕΡΜΗΣ + client messages use these)
_CONSULTANT_GR = {
    "ELEFTHERIA": "Ελευθερία", "CHRISTOS": "Χρήστος", "VALLIA": "Βάλλια",
    "STELLA": "Στέλλα", "SOFIA": "Σοφία", "HARIS": "Χάρης",
}


def _consultant_display(name: Optional[str]) -> Optional[str]:
    if not name:
        return name
    return _CONSULTANT_GR.get(name.strip().upper(), name)


class ErmisStartIn(BaseModel):
    send_link: Optional[bool] = True
    channel: Optional[str] = "both"  # viber | email | both | none


class BulkErmisStartIn(BaseModel):
    lead_ids: List[int]
    channel: Optional[str] = "both"


def _build_ermis_body(l: CMLead) -> dict:
    # Flatten program-specific fields to {label: value} for easy prompt injection
    extra_fields = {}
    for k, v in (l.program_fields or {}).items():
        if isinstance(v, dict):
            extra_fields[v.get("label") or k] = v.get("value")
        else:
            extra_fields[k] = v

    # A ready-to-inject, human-readable summary of everything we already know —
    # ΕΡΜΗΣ should treat these as ALREADY ANSWERED and never re-ask them.
    summary_lines = ["ΓΝΩΣΤΑ ΣΤΟΙΧΕΙΑ ΠΕΛΑΤΗ (μην τα ξαναρωτήσεις — θεώρησέ τα δεδομένα):"]
    if l.name: summary_lines.append(f"- Ονοματεπώνυμο/Επωνυμία: {l.name}")
    if l.afm: summary_lines.append(f"- ΑΦΜ: {l.afm}")
    if l.phone: summary_lines.append(f"- Τηλέφωνο: {l.phone}")
    if l.email: summary_lines.append(f"- Email: {l.email}")
    if l.program: summary_lines.append(f"- Πρόγραμμα ενδιαφέροντος: {l.program}")
    if l.total_amount: summary_lines.append(f"- Ποσό: {l.total_amount}")
    if l.source: summary_lines.append(f"- Referrer / Πηγή: {l.source}")
    # Form answers arrive as snake_case (e.g. "νέα_επιχείρηση_υπό_ίδρυση"); use spaces so
    # LOGISTIS can match phrases like «νέα επιχείρηση» / «υπό ίδρυση».
    if l.notes: summary_lines.append(f"- Σχόλια φόρμας: {l.notes.replace('_', ' ')}")
    for k, v in extra_fields.items():
        if v not in (None, ""):
            summary_lines.append(f"- {k}: {v}")

    # In-app consultant comments — ΕΡΜΗΣ should read and use these in the conversation.
    comments = sorted(l.comments, key=lambda c: c.created_at or datetime.min)
    comment_list = [
        {"author": c.author_name, "text": c.content,
         "ts": c.created_at.isoformat() if c.created_at else None}
        for c in comments if (c.content or "").strip()
    ]
    if comment_list:
        summary_lines.append("ΣΧΟΛΙΑ ΣΥΜΒΟΥΛΩΝ (λάβε τα υπόψη στη συζήτηση):")
        for c in comment_list:
            summary_lines.append(f"  • {c['author'] or 'σύμβουλος'}: {c['text']}")

    consultant_gr = _consultant_display(l.assigned_name)
    if l.assigned_name:
        art = _consultant_article(l.assigned_name)
        summary_lines.append(
            f"- Υπεύθυνος σύμβουλος: {consultant_gr} "
            f"(ενημέρωσε τον πελάτη ότι {art} {consultant_gr} θα επικοινωνήσει μαζί του σύντομα)."
        )
    context_summary = "\n".join(summary_lines)

    return {
        "leadRef": str(l.id),
        "afm": l.afm,                     # VAT → LOGISTIS runs the ΑΑΔΕ lookup + program matching
        "program": l.program_title or l.service_type or l.program,
        "serviceType": l.service_type or l.program_title,
        "consultant": consultant_gr,      # Greek name; ΕΡΜΗΣ tells the client this person will call shortly
        "callbackUrl": f"{SELF_BASE_URL.rstrip('/')}/api/cm/leads/ermis/webhook",
        "contextSummary": context_summary,
        "lead": {
            "id": l.id,
            "name": l.name,
            "phone": l.phone,
            "phone2": l.phone2,
            "email": l.email,
            "afm": l.afm,
            "program": l.program,
            "serviceType": l.service_type,
            "totalAmount": l.total_amount,
            "status": l.status,
            "consultant": consultant_gr,
            "source": l.source,          # Referrer
            "notes": l.notes,
            "extraFields": extra_fields,
            "comments": comment_list,    # consultant comments for ΕΡΜΗΣ to use
            "contextSummary": context_summary,
        },
    }


def maybe_autostart_ermis(lead: CMLead, actor_name: str = "webhook") -> None:
    """Auto-queue ΕΡΜΗΣ pre-screening for a freshly created webhook lead.

    The invitation (email + Viber, CM's own template) is queued here and sent from
    _on_business_ready() as soon as LOGISTIS confirms the lead's program is eligible.
    Nothing is sent for ineligible leads (they are auto-cancelled).
    """
    if lead.status in ("CANCEL", "DEAL"):
        return
    if not (lead.phone or lead.email):
        return
    if lead.ermis_status in ("starting", "in_progress", "eligible", "ineligible"):
        return
    if not _shared_secret():
        log.warning("ΕΡΜΗΣ auto-start: IMENTOR_PORTAL_API_KEY not configured — skipping lead %s", lead.id)
        return
    log.info("ΕΡΜΗΣ auto-start queued for webhook lead %s (actor=%s)", lead.id, actor_name)
    threading.Thread(
        target=_process_ermis_session,
        args=(lead.id, True, "both", actor_name),
        daemon=True,
    ).start()


def _title_case_gr(s: str) -> str:
    return " ".join(w.lower().capitalize() for w in (s or "").split())


def _business_profile(db, lead: CMLead):
    if not lead.afm:
        return None
    try:
        from models_cases import CMBusinessProfile
        return db.query(CMBusinessProfile).filter(CMBusinessProfile.afm == lead.afm).first()
    except Exception:
        return None


def _greeting_name(db, lead: CMLead) -> str:
    """Name used in the email greeting: the official ΑΑΔΕ name when we have it
    (title-cased for individuals; companies keep their registered form), else the lead's own name."""
    bp = _business_profile(db, lead)
    onom = (bp.onomasia or "").strip() if bp else ""
    if onom:
        if "ΑΤΟΜΙΚ" in (bp.legal_status_descr or "").upper() or not bp.legal_status_descr:
            # ΑΑΔΕ lists individuals as "ΕΠΩΝΥΜΟ ΟΝΟΜΑ"
            return _title_case_gr(onom) if onom.isupper() else onom
        return onom
    return (lead.name or "").strip() or "συνεργάτη"


def _lead_area(db, lead: CMLead) -> Optional[str]:
    """Area for the "what we know" line: form answer «Περιοχή», else the ΑΑΔΕ postal area."""
    import re as _re
    m = _re.search(r"\[Περιοχή\]:\s*([^\n\[]+)", (lead.notes or "").replace("_", " "))
    if m and m.group(1).strip():
        return m.group(1).strip()
    bp = _business_profile(db, lead)
    if bp and bp.postal_area_description:
        return bp.postal_area_description.strip().title()
    return None


def _ermis_email_subject(prog_label: str) -> str:
    return f"i-Mentor Consulting — Προαξιολόγηση για {prog_label}"


def _build_ermis_email(db, lead: CMLead, prog_label: str, chat_url: str) -> str:
    """Single-program ΕΡΜΗΣ invitation email (used for every lead, every program)."""
    greet = _greeting_name(db, lead)
    area = _lead_area(db, lead)
    bp = _business_profile(db, lead)
    rows = []
    if lead.afm:
        rows.append(("ΑΦΜ", f"<b>{lead.afm}</b>"))
    if bp and bp.legal_status_descr:
        rows.append(("Νομική μορφή", f"<b>{_title_case_gr(bp.legal_status_descr)}</b>"))
    if bp and bp.regdate:
        try:
            rows.append(("Ημερομηνία έναρξης", f"<b>{bp.regdate.strftime('%d/%m/%Y')}</b>"))
        except Exception:
            pass
    if bp:
        def _tc(v):
            v = (v or "").strip()
            return _title_case_gr(v) if v.isupper() else v
        street = " ".join(x for x in [_tc(bp.postal_address), (bp.postal_address_no or "").strip()] if x)
        city = " ".join(x for x in [(bp.postal_zip_code or "").strip(), _tc(bp.postal_area_description)] if x)
        addr = ", ".join(x for x in [street, city] if x)
        if addr:
            rows.append(("Έδρα επιχείρησης", f"<b>{addr}</b>"))
    if area:
        rows.append(("Περιοχή ενδιαφέροντος", f"<b>{area[:1].upper() + area[1:]}</b>"))
    known_html = ""
    if rows:
        trs = "".join(
            f'<tr><td style="padding:3px 12px 3px 0;color:#6b7280;font-size:13px;white-space:nowrap;vertical-align:top;">{k}</td>'
            f'<td style="padding:3px 0;color:#1f2937;font-size:13px;">{v}</td></tr>'
            for k, v in rows
        )
        known_html = (
            '<div style="background:#f9fafb;border:1px solid #eef2f7;border-radius:8px;padding:10px 14px;margin:0 0 16px;">'
            '<p style="margin:0 0 4px;font-size:12px;color:#9ca3af;">Τα στοιχεία που έχουμε για εσάς</p>'
            f'<table role="presentation" style="border-collapse:collapse;">{trs}</table></div>'
        )
    consultant_html = _consultant_block_html(lead.assigned_name, _booking_url(db, lead))
    body = (
        f'<p style="margin:0 0 12px;font-size:15px;">📩 Λάβαμε το ενδιαφέρον σας για το πρόγραμμα '
        f'<b style="color:#1e3a5f;">{prog_label}</b>.</p>'
        f'{known_html}'
        '<hr style="border:none;border-top:2px solid #eef2f7;margin:18px 0;">'
        '<div style="background:#f0f7ff;border-radius:8px;padding:16px 18px;">'
        '<p style="margin:0 0 10px;font-size:16px;">🤖 <b>Μιλήστε τώρα με τον «ΕΡΜΗ»</b>, τον ψηφιακό μας σύμβουλο, και:</p>'
        '<p style="margin:0 0 6px;color:#374151;">✅ Κάντε <b>δωρεάν γρήγορο έλεγχο επιλεξιμότητας</b> (2 λεπτά)</p>'
        '<p style="margin:0 0 6px;color:#374151;">💬 Κάντε <b>όποια ερώτηση</b> έχετε</p>'
        '<p style="margin:0;color:#374151;">💶 Μάθετε το <b>κόστος της αίτησης</b></p>'
        '</div>'
        f'<div style="text-align:center;margin:30px 0 24px;">'
        f'<a href="{chat_url}" style="background:#16a34a;color:#ffffff;text-decoration:none;'
        f'padding:18px 40px;border-radius:50px;font-weight:bold;font-size:17px;display:inline-block;'
        f'box-shadow:0 4px 12px rgba(22,163,74,0.35);">'
        f'✅ Ξεκινήστε ΔΩΡΕΑΝ τον έλεγχο επιλεξιμότητας</a>'
        f'<p style="margin:10px 0 0;font-size:12px;color:#6b7280;">⏱️ Διαρκεί μόνο 2 λεπτά</p></div>'
    )
    return _build_ermis_email_html(greet, body, consultant_html)


from consultant_names import consultant_short as _consultant_short, consultant_first as _consultant_first


_PHONE_DISPLAY = "2810 363007"
_PHONE_TEL = "+302810363007"


def _booking_url(db, lead) -> str:
    try:
        from followup_settings import booking_url_for
        return booking_url_for(db, lead)
    except Exception:
        return ""


def _booking_line(db, lead) -> str:
    u = _booking_url(db, lead)
    return f"📅 Κλείστε ραντεβού με τον σύμβουλο: {u}\n" if u else ""


def _consultant_block_html(assigned_name: Optional[str], booking_url: str = "") -> str:
    """Consultant line + (optional) booking button + a prominent, tap-to-call phone number."""
    who = ""
    if assigned_name:
        art = {"ο": "Ο", "η": "Η"}.get(_consultant_article(assigned_name), "Ο/Η")
        who = (f'<p style="margin:0 0 12px;color:#374151;font-size:15px;">📞 {art} σύμβουλός μας '
               f'<b>{_consultant_short(assigned_name)}</b> θα επικοινωνήσει σύντομα μαζί σας.</p>')
    book = (
        f'<div style="text-align:center;margin:0 0 14px;">'
        f'<a href="{booking_url}" style="background:#ffffff;color:#1e3a5f;text-decoration:none;'
        f'padding:12px 26px;border-radius:50px;font-weight:bold;font-size:15px;display:inline-block;'
        f'border:2px solid #1e3a5f;">📅 Κλείστε ραντεβού με τον σύμβουλο</a></div>'
    ) if booking_url else ""
    return (
        who + book +
        '<div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:14px;text-align:center;">'
        '<p style="margin:0 0 4px;font-size:12px;color:#6b7280;">Για άμεση επικοινωνία καλέστε μας</p>'
        f'<a href="tel:{_PHONE_TEL}" style="font-size:22px;font-weight:bold;color:#1e3a5f;text-decoration:none;">'
        f'📞 {_PHONE_DISPLAY}</a></div>'
    )


def _build_ermis_email_html(name: str, prog_lines_html: str, consultant_html: str) -> str:
    return f"""<html><body style="margin:0;background:#f3f4f6;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
<div style="max-width:600px;margin:0 auto;">
  <div style="background:#1e3a5f;padding:22px 24px;border-radius:10px 10px 0 0;text-align:center;">
    <a href="https://www.i-mentor.gr" target="_blank" style="display:block;text-decoration:none;border:0;"><img src="https://i-mentor.gr/wp-content/uploads/2026/06/logo-white-transparent.png" alt="i-Mentor Consulting" width="300" style="width:300px;max-width:90%;height:auto;display:block;margin:0 auto;border:0;" /></a>
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 10px 10px;padding:26px 24px;">
    <p style="font-size:16px;margin:0 0 14px;">Αγαπητέ/ή <b>{name}</b>,</p>
    {prog_lines_html}
    {consultant_html}
    <hr style="border:none;border-top:1px solid #eee;margin:18px 0;">
    <p style="font-size:12px;color:#9ca3af;margin:0;text-align:center;line-height:1.6;">
      i-Mentor Consulting ·
      <a href="https://www.i-mentor.gr" style="color:#6b7280;text-decoration:none;">www.i-mentor.gr</a> ·
      <a href="mailto:info@i-mentor.gr" style="color:#6b7280;text-decoration:none;">info@i-mentor.gr</a> ·
      <a href="tel:+302810363007" style="color:#6b7280;text-decoration:none;">2810 363007</a><br>
      Λάβατε αυτό το μήνυμα επειδή συμπληρώσατε φόρμα ενδιαφέροντος.
    </p>
  </div>
</div></body></html>"""


def _send_combined_ermis_message(
    db,
    primary_lead: CMLead,
    all_prog_info: list,
    actor_name: str = "ermis.business_ready",
) -> None:
    """Send ONE combined Viber + Email message with links for all eligible programs.

    all_prog_info: list of {lead, chat_url, title, description, is_primary}
    """
    name = primary_lead.name or "συνεργάτη"
    _art = _consultant_article(primary_lead.assigned_name).capitalize()
    _cg  = _consultant_display(primary_lead.assigned_name)
    consultant_line = (f"📞 {_art} {_consultant_short(primary_lead.assigned_name)} από την i-Mentor θα επικοινωνήσει σύντομα μαζί σας.\n"
                       if primary_lead.assigned_name else "")
    consultant_html = _consultant_block_html(primary_lead.assigned_name, _booking_url(db, primary_lead))

    primary_info = next((p for p in all_prog_info if p.get("is_primary")), all_prog_info[0] if all_prog_info else None)
    primary_label = f"«{primary_info['title']}»" if primary_info and primary_info.get("title") else "το πρόγραμμα που σας ενδιαφέρει"

    secondary_progs = [p for p in all_prog_info if not p.get("is_primary")]

    if not secondary_progs:
        # Single-program fallback
        pi = all_prog_info[0] if all_prog_info else None
        if not pi:
            return
        chat_url = pi.get("chat_url") or primary_lead.ermis_chat_url
        if not chat_url:
            return
        viber_msg = (
            f"Αγαπητέ/ή {name},\n\n"
            f"📩 Λάβαμε το ενδιαφέρον σας για το πρόγραμμα {primary_label}.\n"
            "━━━━━━━━━━━━━━━\n"
            "🤖 Μιλήστε τώρα με τον «ΕΡΜΗ», τον ψηφιακό μας σύμβουλο, που κάνει\n"
            "✅ ΔΩΡΕΑΝ έλεγχο επιλεξιμότητας\n"
            "⏱️ σε δευτερόλεπτα (~2 λεπτά)\n"
            "━━━━━━━━━━━━━━━\n"
            f"👉 Ξεκινήστε εδώ: {chat_url}\n\n"
            f"{consultant_line}{_booking_line(db, primary_lead)}"
            "i-Mentor Consulting"
        )
        email_subject = _ermis_email_subject(primary_label)
        email_html = _build_ermis_email(db, primary_lead, primary_label, chat_url)
    else:
        # Multi-program combined message
        prog_lines_viber = ""
        for p in all_prog_info:
            title   = p.get("title") or "Πρόγραμμα"
            c_url   = p.get("chat_url") or ""
            desc    = p.get("description") or ""
            primary_marker = " ⭐" if p.get("is_primary") else ""
            desc_line = f"\n   📝 {desc}" if desc else ""
            prog_lines_viber += f"📌 «{title}»{primary_marker}{desc_line}\n   👉 {c_url}\n\n"

        viber_msg = (
            f"Αγαπητέ/ή {name},\n\n"
            f"📩 Λάβαμε το ενδιαφέρον σας για το πρόγραμμα {primary_label}.\n\n"
            f"🔍 Ελέγξαμε την επιχείρησή σας και βρήκαμε {len(all_prog_info)} "
            f"προγράμματα για τα οποία πιθανώς να είστε επιλέξιμοι!\n"
            "━━━━━━━━━━━━━━━\n"
            "🤖 Μιλήστε με τον «ΕΡΜΗ» για ΔΩΡΕΑΝ έλεγχο (~2 λεπτά) ανά πρόγραμμα:\n\n"
            f"{prog_lines_viber}"
            "━━━━━━━━━━━━━━━\n"
            f"{consultant_line}{_booking_line(db, primary_lead)}"
            "i-Mentor Consulting"
        )
        email_subject = f"i-Mentor Consulting — {len(all_prog_info)} Προγράμματα που σας Αφορούν"

        prog_cards_html = ""
        for p in all_prog_info:
            title  = p.get("title") or "Πρόγραμμα"
            c_url  = p.get("chat_url") or "#"
            desc   = p.get("description") or ""
            star   = "⭐ " if p.get("is_primary") else ""
            desc_p = f'<p style="margin:6px 0 0;color:#6b7280;font-size:13px;">{desc}</p>' if desc else ""
            prog_cards_html += (
                f'<div style="border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin-bottom:12px;">'
                f'<p style="margin:0 0 4px;font-weight:bold;color:#1e3a5f;">{star}«{title}»</p>'
                f'{desc_p}'
                f'<div style="margin-top:10px;">'
                f'<a href="{c_url}" style="background:#2563eb;color:#fff;text-decoration:none;'
                f'padding:8px 18px;border-radius:6px;font-size:13px;font-weight:bold;">'
                f'▶️ Συνομιλία ΕΡΜΗ</a></div></div>'
            )

        prog_lines_html = (
            f'<p style="margin:0 0 10px;font-size:15px;">📩 Λάβαμε το ενδιαφέρον σας για το '
            f'πρόγραμμα <b style="color:#1e3a5f;">{primary_label}</b>.</p>'
            f'<p style="margin:0 0 14px;font-size:15px;">🔍 <b>Ελέγξαμε την επιχείρησή σας</b> και βρήκαμε '
            f'<b>{len(all_prog_info)} προγράμματα</b> για τα οποία πιθανώς να είστε επιλέξιμοι:</p>'
            f'<hr style="border:none;border-top:2px solid #eef2f7;margin:14px 0;">'
            f'<p style="margin:0 0 10px;font-size:15px;">🤖 <b>Μιλήστε με τον «ΕΡΜΗ»</b> για '
            f'<b>ΔΩΡΕΑΝ έλεγχο (~2 λεπτά)</b> ανά πρόγραμμα:</p>'
            f'{prog_cards_html}'
        )
        email_html = _build_ermis_email_html(_greeting_name(db, primary_lead), prog_lines_html, consultant_html)

    ch = "both"
    if ch in ("viber", "both") and primary_lead.phone:
        ok, _ = _send_viber(primary_lead.phone, viber_msg, primary_lead.name or "", actor_name, primary_lead.service_type or "")
        db.add(CMLeadNotificationLog(
            lead_id=primary_lead.id, notification_type="ermis_link",
            recipient_name=primary_lead.name or "", recipient_contact=primary_lead.phone,
            subject=email_subject if secondary_progs else f"ΕΡΜΗΣ link — {primary_label}",
            content=viber_msg, status="sent" if ok else "failed", sent_by=actor_name,
        ))
    if ch in ("email", "both") and primary_lead.email:
        ok, _err = _send_email(primary_lead.email, email_subject, viber_msg, html_override=email_html)
        if not ok:
            log.warning("ΕΡΜΗΣ email FAILED lead=%s to=%s: %s", primary_lead.id, primary_lead.email, _err)
        db.add(CMLeadNotificationLog(
            lead_id=primary_lead.id, notification_type="ermis_link",
            recipient_name=primary_lead.name or "", recipient_contact=primary_lead.email,
            subject=email_subject, content=email_subject,
            status="sent" if ok else "failed", sent_by=actor_name,
        ))
    db.commit()
    log.info("ΕΡΜΗΣ combined message sent for lead %s (%d programs)", primary_lead.id, len(all_prog_info))


def _send_ermis_link(db, l: CMLead, channel: str, actor_name: str) -> None:
    """Send the ΕΡΜΗΣ chat link to the client via Viber and/or email."""
    chat_url = l.ermis_chat_url
    if not chat_url:
        log.warning("_send_ermis_link: no chat_url for lead %s — skipping", l.id)
        return
    name = l.name or "συνεργάτη"
    prog_display = l.program_title or l.service_type or l.program
    prog_label = f"«{prog_display}»" if prog_display else "που σας ενδιαφέρει"
    _art = _consultant_article(l.assigned_name).capitalize()
    _consultant_gr = _consultant_display(l.assigned_name)
    consultant_line = (f"📞 {_art} {_consultant_short(l.assigned_name)} από την i-Mentor θα επικοινωνήσει σύντομα μαζί σας.\n"
                       if l.assigned_name else "")
    viber_msg = (
        f"Αγαπητέ/ή {name},\n\n"
        f"📩 Λάβαμε το ενδιαφέρον σας για το πρόγραμμα {prog_label}.\n"
        "━━━━━━━━━━━━━━━\n"
        "🤖 Μιλήστε τώρα με τον «ΕΡΜΗ», τον ψηφιακό μας σύμβουλο, που κάνει\n"
        "✅ ΔΩΡΕΑΝ έλεγχο επιλεξιμότητας\n"
        "⏱️ σε δευτερόλεπτα (~2 λεπτά)\n"
        "━━━━━━━━━━━━━━━\n"
        f"👉 Ξεκινήστε εδώ: {chat_url}\n\n"
        f"{consultant_line}{_booking_line(db, l)}"
        "i-Mentor Consulting"
    )
    email_subject = _ermis_email_subject(prog_label)
    email_html = _build_ermis_email(db, l, prog_label, chat_url)
    ch = channel or "both"
    if ch in ("viber", "both") and l.phone:
        ok, _ = _send_viber(l.phone, viber_msg, l.name or "", actor_name, l.service_type or "")
        db.add(CMLeadNotificationLog(lead_id=l.id, notification_type="ermis_link",
                                     recipient_name=l.name or "", recipient_contact=l.phone,
                                     subject="ΕΡΜΗΣ link", content=viber_msg,
                                     status="sent" if ok else "failed", sent_by=actor_name))
    if ch in ("email", "both") and l.email:
        ok, _err = _send_email(l.email, email_subject, viber_msg, html_override=email_html)
        if not ok:
            log.warning("ΕΡΜΗΣ email FAILED lead=%s to=%s: %s", l.id, l.email, _err)
        db.add(CMLeadNotificationLog(lead_id=l.id, notification_type="ermis_link",
                                     recipient_name=l.name or "", recipient_contact=l.email,
                                     subject=email_subject, content=email_subject,
                                     status="sent" if ok else "failed", sent_by=actor_name))
    db.commit()
    log.info("ΕΡΜΗΣ link sent for lead %s via channel=%s", l.id, ch)


def _is_new_business_lead(lead: CMLead, payload) -> bool:
    """Private person / business still being set up («νέα επιχείρηση υπό ίδρυση»): ΑΑΔΕ has no
    business to match programs against, so an empty matchedPrograms says nothing about eligibility —
    the ΕΡΜΗΣ conversation decides.  Such leads must NOT be auto-cancelled on business_ready."""
    import unicodedata
    t = (lead.notes or "").replace("_", " ")
    t = "".join(c for c in unicodedata.normalize("NFD", t) if unicodedata.category(c) != "Mn").upper()
    if "ΥΠΟ ΙΔΡΥΣΗ" in t or "ΝΕΑ ΕΠΙΧΕΙΡΗΣΗ" in t:
        return True
    biz = getattr(payload, "business", None)
    if biz is not None and not biz.get("regdate") and not biz.get("activities"):
        return True
    return False


def _on_business_ready(db, primary_lead: CMLead, payload, afm: str) -> None:
    """Handle ermis.business_ready: check eligibility and send deferred link or cancel.

    matchedPrograms semantics:
      None  → LOGISTIS hasn't returned eligibility yet; do nothing (wait for next event)
      []    → LOGISTIS returned: NO programs matched → auto-cancel
      [...]  → LOGISTIS returned eligible programs; if lead's program absent → cancel,
               else send deferred link (non-LOGISTIS leads only)
    """
    from routes.cm_leads_sync import _resolve_program
    is_logistis = (primary_lead.source or "").upper().startswith("LOGISTIS")
    matched_programs = payload.matchedPrograms  # None means "not sent"
    matched = matched_programs or []            # list (possibly empty)

    # Update chatUrl/token on the primary lead if LOGISTIS sends extended format
    for p in matched:
        if not isinstance(p, dict):
            continue
        if p.get("isPrimary"):
            if p.get("chatUrl") and not primary_lead.ermis_chat_url:
                primary_lead.ermis_chat_url = p["chatUrl"]
            if p.get("token") and not primary_lead.ermis_token:
                primary_lead.ermis_token = p["token"]
            break

    new_biz = _is_new_business_lead(primary_lead, payload)

    if matched_programs is None:
        if payload.business and not new_biz:
            # LOGISTIS sent ΑΑΔΕ data without matchedPrograms → eligibility not confirmed.
            # If they had found the program eligible they would have included it.
            # Auto-cancel so the lead doesn't get stuck and no email is sent.
            prev_status = primary_lead.status
            primary_lead.status = "CANCEL"
            primary_lead.ermis_status = "ineligible"
            primary_lead.ermis_pending_link_channel = None
            primary_lead.ermis_pending_actor = None
            note = (f"ΕΡΜΗΣ/LOGISTIS: Τα δεδομένα ΑΑΔΕ ελήφθησαν αλλά δεν επιβεβαιώθηκε "
                    f"επιλεξιμότητα για «{primary_lead.program or 'το πρόγραμμα'}» — αυτόματη ακύρωση")
            if prev_status and prev_status != "CANCEL":
                note += f" από κατάσταση '{prev_status}'"
            from models_cases import CMLeadComment
            db.add(CMLeadComment(lead_id=primary_lead.id, author_name="ΕΡΜΗΣ", content=note))
            db.commit()
            log.info("ΕΡΜΗΣ business_ready: lead %s AUTO-CANCELLED — business data arrived, no matchedPrograms",
                     primary_lead.id)
        else:
            # No business data / new business being set up: nothing to cancel on — wait for the conversation result
            db.commit()
            log.info("ΕΡΜΗΣ business_ready: lead %s — no matching data yet (new_business=%s), waiting",
                     primary_lead.id, new_biz)
        return

    # matchedPrograms was explicitly sent (empty or non-empty) → eligibility is known
    matched_titles = [p.get("title") for p in matched if isinstance(p, dict) and p.get("title")]

    if primary_lead.program:
        lead_program_canonical = _resolve_program(primary_lead.program)
        matched_canonicals = {_resolve_program(t) for t in matched_titles}
        program_matched = lead_program_canonical in matched_canonicals
    else:
        program_matched = bool(matched)  # no program on lead: OK if anything matched

    if not program_matched and new_biz:
        log.info("ΕΡΜΗΣ business_ready: lead %s is a new business — empty/mismatched matchedPrograms ignored", primary_lead.id)
        program_matched = True

    if not program_matched:
        # Business not eligible for this lead's program — auto-cancel, no email
        prev_status = primary_lead.status
        primary_lead.status = "CANCEL"
        primary_lead.ermis_status = "ineligible"
        primary_lead.ermis_pending_link_channel = None
        primary_lead.ermis_pending_actor = None
        note = (f"ΕΡΜΗΣ/LOGISTIS: Η επιχείρηση δεν πληροί τις προϋποθέσεις για "
                f"«{primary_lead.program or 'το πρόγραμμα'}» "
                f"(matchedPrograms: {', '.join(matched_titles) or 'κανένα'})")
        if prev_status and prev_status != "CANCEL":
            note += f" — αυτόματη ακύρωση από κατάσταση '{prev_status}'"
        from models_cases import CMLeadComment
        db.add(CMLeadComment(lead_id=primary_lead.id, author_name="ΕΡΜΗΣ", content=note))
        db.commit()
        log.info("ΕΡΜΗΣ business_ready: lead %s AUTO-CANCELLED — program '%s' not in matchedPrograms %s",
                 primary_lead.id, primary_lead.program, matched_titles)
        return

    db.commit()

    # Program IS matched — send deferred ΕΡΜΗΣ link for non-LOGISTIS leads
    pending_channel = primary_lead.ermis_pending_link_channel
    actor_name = primary_lead.ermis_pending_actor or "system"
    if not is_logistis and pending_channel and primary_lead.ermis_chat_url:
        primary_lead.ermis_pending_link_channel = None
        primary_lead.ermis_pending_actor = None
        db.commit()
        _send_ermis_link(db, primary_lead, pending_channel, actor_name)
        log.info("ΕΡΜΗΣ business_ready: lead %s — program matched, deferred link sent", primary_lead.id)
    else:
        log.info("ΕΡΜΗΣ business_ready: lead %s — program matched, LOGISTIS handles messaging or no pending send",
                 primary_lead.id)


def _process_ermis_session(lead_id: int, send_link: bool, channel: str, actor_name: str):
    """Runs in a background thread (own DB session): call LOGISTIS, store the
    token/chatUrl, and send the client the link. Kept off the request path so a
    slow LOGISTIS never causes a gateway timeout / Cloudflare 520."""
    db = SessionLocal()
    try:
        l = db.query(CMLead).filter(CMLead.id == lead_id).first()
        if not l:
            return
        if l.status == "CANCEL":
            log.info("ΕΡΜΗΣ skipped for lead %s: status is CANCEL", lead_id)
            return
        # Reflect progress immediately in the UI
        if l.ermis_status not in ("in_progress", "eligible", "ineligible"):
            l.ermis_status = "starting"
            l.ermis_started_at = l.ermis_started_at or datetime.utcnow()
            db.commit()
        # Queue the client message BEFORE calling LOGISTIS: ermis.business_ready can arrive
        # before this function returns, and it only sends if a pending channel is stored.
        if send_link and (channel or "both") != "none":
            l.ermis_pending_link_channel = channel or "both"
            l.ermis_pending_actor = actor_name
            db.commit()
        secret = _shared_secret()
        if not secret:
            log.error("ΕΡΜΗΣ: IMENTOR_PORTAL_API_KEY not set")
            l.ermis_status = "error"; l.ermis_error = "IMENTOR_PORTAL_API_KEY δεν έχει ρυθμιστεί στο CM"; db.commit(); return

        try:
            resp = requests.post(ERMIS_SESSION_URL, json=_build_ermis_body(l),
                                 headers={"x-api-key": secret}, timeout=(6, 60))
        except requests.Timeout:
            log.error("ΕΡΜΗΣ session create timed out")
            l.ermis_status = "error"; l.ermis_error = f"Timeout προς LOGISTIS ({ERMIS_SESSION_URL})"; db.commit(); return
        except Exception as exc:
            log.exception("ΕΡΜΗΣ session create failed: %s", exc)
            l.ermis_status = "error"; l.ermis_error = f"Σφάλμα σύνδεσης: {exc}"[:500]; db.commit(); return

        if not resp.ok:
            log.error("ΕΡΜΗΣ session create HTTP %s: %s", resp.status_code, resp.text[:300])
            l.ermis_status = "error"; l.ermis_error = f"LOGISTIS HTTP {resp.status_code}: {resp.text[:300]}"[:500]; db.commit(); return

        try:
            data = resp.json()
        except Exception:
            l.ermis_status = "error"; l.ermis_error = f"Μη-JSON απάντηση LOGISTIS: {resp.text[:300]}"[:500]; db.commit(); return

        token = data.get("token")
        chat_url = data.get("chatUrl") or data.get("chat_url")
        if not token or not chat_url:
            log.error("ΕΡΜΗΣ invalid response (no token/chatUrl): %s", str(data)[:300])
            l.ermis_status = "error"; l.ermis_error = f"Λείπει token/chatUrl στην απάντηση: {str(data)[:300]}"[:500]; db.commit(); return

        l.ermis_token = token
        l.ermis_chat_url = chat_url
        l.ermis_status = "in_progress"
        l.ermis_error = None
        l.ermis_started_at = datetime.utcnow()

        # Defer client notification until ermis.business_ready confirms eligibility.
        # Store the desired channel so _on_business_ready can send (or skip) it.
        if send_link and (channel or "both") != "none":
            l.ermis_pending_link_channel = channel or "both"
        else:
            l.ermis_pending_link_channel = None
        l.ermis_pending_actor = actor_name

        db.commit()
        log.info("ΕΡΜΗΣ session created for lead %s — client send deferred until business_ready (channel=%s)",
                 lead_id, l.ermis_pending_link_channel)
    finally:
        db.close()


@router.post("/ermis/bulk-start")
def bulk_start_ermis(
    req: BulkErmisStartIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Start ΕΡΜΗΣ sessions for multiple leads at once.
    Leads without AFM/program or already in progress/done are skipped.
    Processing runs in a single background thread (sequential) to avoid
    overwhelming LOGISTIS with concurrent requests."""
    if not _shared_secret():
        raise HTTPException(status_code=500, detail="IMENTOR_PORTAL_API_KEY δεν έχει ρυθμιστεί")

    leads = db.query(CMLead).filter(CMLead.id.in_(req.lead_ids)).all()
    to_process: list[int] = []
    skipped: list[dict] = []

    for l in leads:
        if not (l.afm or "").strip():
            skipped.append({"id": l.id, "name": l.name, "reason": "Λείπει ΑΦΜ"})
            continue
        if not (l.program_title or l.service_type or l.program or "").strip():
            skipped.append({"id": l.id, "name": l.name, "reason": "Λείπει πρόγραμμα"})
            continue
        if l.ermis_status in ("in_progress", "starting", "eligible", "ineligible"):
            skipped.append({"id": l.id, "name": l.name, "reason": f"Ήδη: {l.ermis_status}"})
            continue
        # Mark as starting now so duplicate clicks don't re-queue
        l.ermis_status = "starting"
        l.ermis_started_at = datetime.utcnow()
        to_process.append(l.id)

    db.commit()

    actor = current_user.full_name
    channel = req.channel or "both"

    def _bulk_worker():
        for lid in to_process:
            try:
                _process_ermis_session(lid, True, channel, actor)
            except Exception as exc:
                log.exception("Bulk ΕΡΜΗΣ: lead %s failed: %s", lid, exc)

    if to_process:
        threading.Thread(target=_bulk_worker, daemon=True).start()

    return {"ok": True, "queued": len(to_process), "skipped": skipped}


@router.post("/ermis/retry-errors")
def retry_ermis_errors(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Bulk-retry ΕΡΜΗΣ sessions for leads that errored during the LOGISTIS outage (15–17/8/2026).
    Safe to call multiple times — LOGISTIS uses upsert (AFM + program key)."""
    if not _shared_secret():
        raise HTTPException(status_code=500, detail="IMENTOR_PORTAL_API_KEY δεν έχει ρυθμιστεί")

    from datetime import date as _date
    window_start = datetime(2026, 8, 15, 0, 0, 0)
    window_end   = datetime(2026, 8, 18, 0, 0, 0)

    leads = db.query(CMLead).filter(
        CMLead.ermis_status == "error",
        CMLead.created_at >= window_start,
        CMLead.created_at < window_end,
    ).all()

    to_process: list[int] = []
    skipped: list[dict] = []

    for l in leads:
        if not (l.afm or "").strip():
            skipped.append({"id": l.id, "name": l.name, "reason": "Λείπει ΑΦΜ"})
            continue
        if not (l.program_title or l.service_type or l.program or "").strip():
            skipped.append({"id": l.id, "name": l.name, "reason": "Λείπει πρόγραμμα"})
            continue
        l.ermis_status = "starting"
        l.ermis_started_at = datetime.utcnow()
        to_process.append(l.id)

    db.commit()

    actor = current_user.full_name

    def _retry_worker():
        for lid in to_process:
            try:
                _process_ermis_session(lid, True, "both", actor)
            except Exception as exc:
                log.exception("Retry ΕΡΜΗΣ: lead %s failed: %s", lid, exc)

    if to_process:
        threading.Thread(target=_retry_worker, daemon=True).start()

    return {"ok": True, "queued": len(to_process), "skipped": skipped}


@router.post("/ermis/bulk-resend")
def bulk_resend_ermis(
    req: BulkErmisStartIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Re-send existing ΕΡΜΗΣ chat links (Viber + Email) for multiple in-progress leads.
    Does NOT create new LOGISTIS sessions — only resends the existing ermis_chat_url."""
    leads = db.query(CMLead).filter(CMLead.id.in_(req.lead_ids)).all()
    sent = []
    skipped = []
    actor = current_user.full_name
    channel = req.channel or "both"

    for l in leads:
        if l.status == "CANCEL":
            skipped.append({"id": l.id, "name": l.name, "reason": "Status CANCEL"})
            continue
        if not l.ermis_chat_url:
            skipped.append({"id": l.id, "name": l.name, "reason": "Δεν υπάρχει link ΕΡΜΗΣ"})
            continue
        if l.ermis_status in ("eligible", "ineligible"):
            skipped.append({"id": l.id, "name": l.name, "reason": f"Ήδη ολοκληρώθηκε: {l.ermis_status}"})
            continue

        chat_url = l.ermis_chat_url
        name = l.name or "συνεργάτη"
        prog_display = l.program_title or l.service_type or l.program
        prog_label = f"«{prog_display}»" if prog_display else "που σας ενδιαφέρει"
        _art = _consultant_article(l.assigned_name).capitalize()
        _consultant_gr = _consultant_display(l.assigned_name)
        consultant_line = (f"📞 {_art} {_consultant_short(l.assigned_name)} από την i-Mentor θα επικοινωνήσει σύντομα μαζί σας.\n"
                           if l.assigned_name else "")
        viber_msg = (
            f"Αγαπητέ/ή {name},\n\n"
            f"📩 Λάβαμε το ενδιαφέρον σας για το πρόγραμμα {prog_label}.\n"
            "━━━━━━━━━━━━━━━\n"
            "🤖 Μιλήστε τώρα με τον «ΕΡΜΗ», τον ψηφιακό μας σύμβουλο, που κάνει\n"
            "✅ ΔΩΡΕΑΝ έλεγχο επιλεξιμότητας\n"
            "⏱️ σε δευτερόλεπτα (~2 λεπτά)\n"
            "━━━━━━━━━━━━━━━\n"
            f"👉 Ξεκινήστε εδώ: {chat_url}\n\n"
            f"{consultant_line}{_booking_line(db, l)}"
            "i-Mentor Consulting"
        )
        email_subject = _ermis_email_subject(prog_label)
        email_html = _build_ermis_email(db, l, prog_label, chat_url)

        ch_sent = []
        if channel in ("viber", "both") and l.phone:
            ok, _ = _send_viber(l.phone, viber_msg, l.name or "", actor, l.service_type or "")
            db.add(CMLeadNotificationLog(lead_id=l.id, notification_type="ermis_link",
                                         recipient_name=l.name or "", recipient_contact=l.phone,
                                         subject="ΕΡΜΗΣ link (bulk resend)", content=viber_msg,
                                         status="sent" if ok else "failed", sent_by=actor))
            if ok: ch_sent.append("Viber")
        if channel in ("email", "both") and l.email:
            ok, _err = _send_email(l.email, email_subject, viber_msg, html_override=email_html)
            if not ok:
                log.warning("ΕΡΜΗΣ email FAILED lead=%s to=%s: %s", l.id, l.email, _err)
            db.add(CMLeadNotificationLog(lead_id=l.id, notification_type="ermis_link",
                                         recipient_name=l.name or "", recipient_contact=l.email,
                                         subject=email_subject, content=email_subject,
                                         status="sent" if ok else "failed", sent_by=actor))
            if ok: ch_sent.append("Email")

        if ch_sent:
            l.ermis_status = "reminded"
        sent.append({"id": l.id, "name": l.name, "sent": ch_sent})
        log.info("Bulk ΕΡΜΗΣ resend: lead %s → %s", l.id, ch_sent)

    db.commit()
    return {"ok": True, "sent": len(sent), "skipped": skipped, "details": sent}


@router.post("/{lead_id}/ermis/start")
def start_ermis(
    lead_id: int,
    req: ErmisStartIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    if not _shared_secret():
        raise HTTPException(status_code=500, detail="IMENTOR_PORTAL_API_KEY δεν έχει ρυθμιστεί")
    # Force send_link=False for LOGISTIS leads — they handle all client messaging
    if (l.source or "").upper().startswith("LOGISTIS") and req.send_link:
        req = req.copy(update={"send_link": False})

    # LOGISTIS requires ΑΦΜ (for the ΑΑΔΕ lookup) + a program identifier.
    # program_title (exact name) is preferred; program (category) is the fallback.
    missing = []
    if not (l.afm or "").strip():
        missing.append("ΑΦΜ")
    if not (l.program_title or l.service_type or l.program or "").strip():
        missing.append("Πρόγραμμα")
    if missing:
        raise HTTPException(
            status_code=400,
            detail=f"Λείπει {' και '.join(missing)} από το lead. Συμπληρώστε το (Επεξεργασία) πριν την έναρξη ΕΡΜΗΣ.",
        )

    # Mark as starting and return immediately; the LOGISTIS call + link send run in
    # a background thread so the web request never blocks on a slow upstream.
    l.ermis_status = "starting"
    l.ermis_started_at = datetime.utcnow()
    db.commit()

    threading.Thread(
        target=_process_ermis_session,
        args=(l.id, bool(req.send_link), req.channel or "both", current_user.full_name),
        daemon=True,
    ).start()

    return {"ok": True, "status": "starting"}


@router.post("/{lead_id}/ermis/fetch-transcript")
def fetch_ermis_transcript(
    lead_id: int,
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Pull the ERMIS transcript from LOGISTIS for a single lead."""
    from routes.cm_leads import _fetch_logistis_transcript
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Lead δεν βρέθηκε")
    if not l.portal_case_number:
        raise HTTPException(status_code=400, detail="Δεν υπάρχει portal_case_number για αυτό το lead")
    transcript = _fetch_logistis_transcript(l.portal_case_number)
    if not transcript:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκε transcript από LOGISTIS")
    l.ermis_transcript = transcript
    db.commit()
    return {"ok": True}


@router.post("/{lead_id}/ermis/resend-link")
def resend_ermis_link(
    lead_id: int,
    req: ErmisStartIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Re-send the existing ΕΡΜΗΣ chat link (Viber + Email) without creating a new session.
    For leads with ermis_status = starting | in_progress that haven't replied yet."""
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    if (l.source or "").upper().startswith("LOGISTIS"):
        raise HTTPException(status_code=400, detail="Το LOGISTIS διαχειρίζεται την αποστολή για αυτό το lead — δεν αποστέλλεται από εδώ")
    if not l.ermis_chat_url:
        raise HTTPException(status_code=400, detail="Δεν υπάρχει ενεργός σύνδεσμος ΕΡΜΗΣ για αυτό το lead")

    chat_url = l.ermis_chat_url
    name = l.name or "συνεργάτη"
    prog_display = l.program_title or l.service_type or l.program
    prog_label = f"«{prog_display}»" if prog_display else "που σας ενδιαφέρει"
    _art = _consultant_article(l.assigned_name).capitalize()
    _consultant_gr = _consultant_display(l.assigned_name)
    consultant_line = (f"📞 {_art} {_consultant_short(l.assigned_name)} από την i-Mentor θα επικοινωνήσει σύντομα μαζί σας.\n"
                       if l.assigned_name else "")

    viber_msg = (
        f"Αγαπητέ/ή {name},\n\n"
        f"📩 Λάβαμε το ενδιαφέρον σας για το πρόγραμμα {prog_label}.\n"
        "━━━━━━━━━━━━━━━\n"
        "🤖 Μιλήστε τώρα με τον «ΕΡΜΗ», τον ψηφιακό μας σύμβουλο, που κάνει\n"
        "✅ ΔΩΡΕΑΝ έλεγχο επιλεξιμότητας\n"
        "⏱️ σε δευτερόλεπτα (~2 λεπτά)\n"
        "━━━━━━━━━━━━━━━\n"
        f"👉 Ξεκινήστε εδώ: {chat_url}\n\n"
        f"{consultant_line}{_booking_line(db, l)}"
        "i-Mentor Consulting"
    )
    email_subject = _ermis_email_subject(prog_label)
    email_html = _build_ermis_email(db, l, prog_label, chat_url)

    ch = (req.channel or "both")
    sent = []
    if ch in ("viber", "both") and l.phone:
        ok, _ = _send_viber(l.phone, viber_msg, l.name or "", current_user.full_name, l.service_type or "")
        db.add(CMLeadNotificationLog(lead_id=l.id, notification_type="ermis_link",
                                     recipient_name=l.name or "", recipient_contact=l.phone,
                                     subject="ΕΡΜΗΣ link (resend)", content=viber_msg,
                                     status="sent" if ok else "failed", sent_by=current_user.full_name))
        if ok: sent.append("Viber")
    if ch in ("email", "both") and l.email:
        ok, _err = _send_email(l.email, email_subject, viber_msg, html_override=email_html)
        if not ok:
            log.warning("ΕΡΜΗΣ email FAILED lead=%s to=%s: %s", l.id, l.email, _err)
        db.add(CMLeadNotificationLog(lead_id=l.id, notification_type="ermis_link",
                                     recipient_name=l.name or "", recipient_contact=l.email,
                                     subject=email_subject, content=email_subject,
                                     status="sent" if ok else "failed", sent_by=current_user.full_name))
        if ok: sent.append("Email")
    if sent:
        l.ermis_status = "reminded"
    db.commit()
    return {"ok": True, "sent": sent}


@router.get("/{lead_id}/ermis/transcript")
def get_transcript(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    transcript = None
    if l.ermis_transcript:
        try:
            transcript = json.loads(l.ermis_transcript)
        except (ValueError, TypeError):
            transcript = l.ermis_transcript
    return {
        "lead_id": l.id,
        "ermis_status": l.ermis_status,
        "chat_url": l.ermis_chat_url,
        "transcript": transcript,
        "started_at": l.ermis_started_at.isoformat() if l.ermis_started_at else None,
        "completed_at": l.ermis_completed_at.isoformat() if l.ermis_completed_at else None,
    }


class ErmisWebhookIn(BaseModel):
    event: str
    token: Optional[str] = None
    leadRef: Optional[str] = None
    afm: Optional[str] = None
    # Optional contact fields (ΓΕΜΗ prospects that we auto-create)
    name: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    program: Optional[str] = None
    serviceType: Optional[str] = None
    eligibility: Optional[str] = None       # eligible | ineligible
    transcript: Optional[object] = None     # list[{role,text,ts}] or markdown string
    # AADE business data LOGISTIS fetched + created (regdate, address, ΚΑΔ list…)
    business: Optional[dict] = None
    # Automatic program matching result [{title, status}]
    matchedPrograms: Optional[list] = None
    completedAt: Optional[str] = None


# ── In-memory ring buffer for ΕΡΜΗΣ webhook hits (diagnostic; lost on restart) ──
_recent_ermis_hits: list = []


def _record_ermis_hit(**kw) -> None:
    from datetime import datetime as _dt
    kw["at"] = _dt.utcnow().isoformat() + "Z"
    _recent_ermis_hits.insert(0, kw)
    del _recent_ermis_hits[100:]


@router.get("/ermis/webhook-log")
def ermis_webhook_log(current_user: CMUser = Depends(get_current_user)):
    """Last 100 inbound ermis webhook hits — event, token, afm, leadRef, resolved lead_id, outcome."""
    return {"hits": _recent_ermis_hits}


@router.post("/ermis/webhook")
def ermis_webhook(
    payload: ErmisWebhookIn,
    _key: None = Depends(_verify_portal_key),
    db: Session = Depends(get_db),
):
    from routes.cm_leads import normalize_afm, clean_email, clean_phone, find_gemi_lead, program_category_from_title
    biz_data = payload.business or {}
    afm = normalize_afm(payload.afm or biz_data.get("afm"))

    # Resolve lead: token → leadRef → ΑΦΜ. If none, auto-create (ΓΕΜΗ prospect that
    # completed ΕΡΜΗΣ via email campaign — no leadRef of ours).
    lead = None
    if payload.leadRef:
        try:
            lead = db.query(CMLead).filter(CMLead.id == int(payload.leadRef)).first()
        except (ValueError, TypeError):
            lead = None
    # ΓΕΜΗ: resolve by token, else by ΑΦΜ + program (NOT ΑΦΜ alone — the same client
    # can have one lead per program).
    if lead is None:
        lead = find_gemi_lead(db, afm, program_title=payload.program,
                              program_category=program_category_from_title(payload.program),
                              token=payload.token)

    created = False
    if lead is None:
        if not afm:
            raise HTTPException(status_code=404, detail="Δεν βρέθηκε lead και λείπει ΑΦΜ για δημιουργία")
        # ermis.progress is a status ping — never auto-create a lead for it
        if payload.event == "ermis.progress":
            log.info("ΕΡΜΗΣ progress event: no lead found for AFM %s — skipping auto-create", afm)
            return {"ok": True, "lead_id": None, "ermis_status": "not_found", "created": False}
        # Auto-create a HOT lead from the ΓΕΜΗ prospect. No Viber/Email/link is sent
        # (the ΕΡΜΗΣ conversation is already done) — only a consultant call is needed.
        # ΓΕΜΗ leads are auto-assigned to Ελευθερία.
        from models_cases import CMUser as _CMUser
        _agent = db.query(_CMUser).filter(_CMUser.full_name.ilike("%Ελευθερία%")).first()
        lead = CMLead(
            name=payload.name or biz_data.get("onomasia") or f"ΓΕΜΗ {afm}",
            afm=afm,
            phone=clean_phone(payload.phone),
            email=clean_email(payload.email),
            program=program_category_from_title(payload.program),
            program_title=(payload.program or "").strip() or None,
            service_type=payload.serviceType or None,
            status="HOT",
            source="LOGISTIS ΓΕΜΗ",
            assigned_agent_id=_agent.id if _agent else None,
            assigned_name=_agent.full_name if _agent else "ELEFTHERIA",
            ermis_token=payload.token or None,
            next_call_date=date.today(),
        )
        db.add(lead)
        db.flush()
        created = True
    else:
        # Backfill program_title/token on an existing lead so future events match it.
        if payload.program and not lead.program_title:
            lead.program_title = payload.program.strip()
        if payload.token and not lead.ermis_token:
            lead.ermis_token = payload.token

    # Store the AADE business profile + program matching LOGISTIS returned.
    # Keyed by AFM in the shared CMBusinessProfile cache (reused across the app).
    afm = afm or (lead.afm or "").strip()
    if (payload.business is not None or payload.matchedPrograms is not None) and afm:
        biz = dict(payload.business or {})
        biz["afm"] = afm
        if payload.matchedPrograms is not None:
            biz["matchedPrograms"] = payload.matchedPrograms
        try:
            _upsert_business_profile(db, biz)
        except Exception as exc:
            log.exception("ΕΡΜΗΣ business upsert failed: %s", exc)
        if not lead.afm:
            lead.afm = afm
        # Re-run eligibility check now that business profile is populated
        from routes.cm_leads import mikropistoseis_cancel_check
        mikropistoseis_cancel_check(lead, db)

    if payload.transcript is not None:
        if isinstance(payload.transcript, str):
            lead.ermis_transcript = payload.transcript
        else:
            lead.ermis_transcript = json.dumps(payload.transcript, ensure_ascii=False)

    if payload.event == "ermis.completed":
        elig = (payload.eligibility or "").strip().lower()
        lead.ermis_status = "eligible" if elig == "eligible" else ("ineligible" if elig == "ineligible" else lead.ermis_status)
        lead.ermis_completed_at = datetime.utcnow()
        if lead.ermis_status == "ineligible":
            # LOGISTIS ineligible result (including corrections for previously-eligible leads)
            prev_status = lead.status
            lead.status = "CANCEL"
            # Record the correction as a comment so it's visible in lead history
            try:
                from models_cases import CMLeadComment
                _note = "ΕΡΜΗΣ/LOGISTIS: Αποτέλεσμα μη επιλεξιμότητας (ineligible)"
                if prev_status and prev_status != "CANCEL":
                    _note += f" — διόρθωση από προηγούμενη κατάσταση '{prev_status}'"
                db.add(CMLeadComment(lead_id=lead.id, author_name="ΕΡΜΗΣ", content=_note))
                log.info("ΕΡΜΗΣ ineligible → lead %s set CANCEL (was %s)", lead.id, prev_status)
            except Exception as _ce:
                log.warning("ΕΡΜΗΣ ineligible comment failed: %s", _ce)
        elif lead.ermis_status == "eligible" and lead.status in ("NEW LEAD", "CALL"):
            # Nudge a completed-eligible lead up the pipeline if still fresh
            lead.status = "HOT"
        elif lead.ermis_status == "eligible" and lead.status == "CANCEL":
            # An earlier automatic cancellation is overturned by a later eligible result —
            # unless a consultant has touched the lead (any non-ΕΡΜΗΣ comment).
            from models_cases import CMLeadComment as _CLC
            from sqlalchemy import or_ as _or
            human = (db.query(_CLC.id).filter(_CLC.lead_id == lead.id,
                                              _or(_CLC.author_name.is_(None), _CLC.author_name != "ΕΡΜΗΣ")).first())
            if not human:
                lead.status = "HOT"
                try:
                    db.add(_CLC(lead_id=lead.id, author_name="ΕΡΜΗΣ",
                                content="ΕΡΜΗΣ/LOGISTIS: Νεότερο αποτέλεσμα επιλεξιμότητας (eligible) — επαναφορά από ακύρωση"))
                except Exception:
                    pass

        # Rescue: if the transcript landed on the wrong lead, copy it to a better one.
        # Cases covered:
        # 1. Landed on low-status (CANCEL/CALL/NEW LEAD) but a HOT lead exists → copy up
        # 2. Landed on auto-created ΓΕΜΗ lead (no portal link, ELEFTHERIA) but the real
        #    accepted lead (has portal_case_number, different consultant) also exists for
        #    same AFM+program — handles the race where accept_assignment fires AFTER webhook
        if lead.ermis_transcript and afm:
            _prog_cat = (lead.program or "").strip()
            from routes.cm_leads import _GEMI_STATUS_RANK, _is_logistis_lead
            rival_cands = db.query(CMLead).filter(
                CMLead.afm == afm, CMLead.id != lead.id,
            ).all()
            _my_rank = _GEMI_STATUS_RANK.get(lead.status or "", 0)
            better = [
                l for l in rival_cands
                if _is_logistis_lead(l)
                and (l.program or "") == _prog_cat
                and not l.ermis_transcript
                and (
                    # higher status → always prefer
                    _GEMI_STATUS_RANK.get(l.status or "", 0) > _my_rank
                    # same status but has a portal case link (was accepted) and we don't
                    or (
                        _GEMI_STATUS_RANK.get(l.status or "", 0) == _my_rank
                        and l.portal_case_number
                        and not lead.portal_case_number
                    )
                )
            ]
            if better:
                target = max(better, key=lambda l: (
                    _GEMI_STATUS_RANK.get(l.status or "", 0),
                    1 if l.portal_case_number else 0,
                    l.id,
                ))
                target.ermis_transcript = lead.ermis_transcript
                target.ermis_status = lead.ermis_status
                target.ermis_completed_at = lead.ermis_completed_at
                if payload.token and not target.ermis_token:
                    target.ermis_token = payload.token
                log.info(
                    "ΕΡΜΗΣ rescue: transcript from lead %s (status=%s, portal=%s) → lead %s (status=%s, portal=%s)",
                    lead.id, lead.status, lead.portal_case_number,
                    target.id, target.status, target.portal_case_number,
                )

            # Cross-program share: the same client may have leads for OTHER programs.
            # Copy the transcript to those sibling LOGISTIS leads so every consultant
            # handling this client can see the ΕΡΜΗΣ screening result.
            # We add a header note so it's clear the conversation was for a different program.
            prog_label = lead.program_title or lead.program or ""
            annotated_transcript = lead.ermis_transcript
            if prog_label:
                try:
                    raw = json.loads(lead.ermis_transcript) if lead.ermis_transcript.startswith("[") else None
                except Exception:
                    raw = None
                if raw is not None:
                    header_msg = {
                        "role": "system",
                        "text": f"[Η παρακάτω συνομιλία ΕΡΜΗΣ αφορά το πρόγραμμα «{prog_label}» του ίδιου πελάτη.]",
                        "ts": None,
                    }
                    annotated_transcript = json.dumps([header_msg] + raw, ensure_ascii=False)
                else:
                    annotated_transcript = (
                        f"[Η παρακάτω συνομιλία ΕΡΜΗΣ αφορά το πρόγραμμα «{prog_label}» του ίδιου πελάτη.]\n\n"
                        + lead.ermis_transcript
                    )
            siblings = [
                l for l in rival_cands
                if _is_logistis_lead(l)
                and (l.program or "") != _prog_cat
                and not l.ermis_transcript
                # Skip leads with an active CM-initiated ΕΡΜΗΣ session
                and not l.ermis_chat_url
                # Skip leads that have their own LOGISTIS case — LOGISTIS will send their webhook separately
                and not getattr(l, "portal_case_number", None)
            ]
            for sib in siblings:
                sib.ermis_transcript = annotated_transcript
                # Do NOT copy ermis_status — eligibility is program-specific.
                # The sibling gets the transcript for reference only and will run its own ΕΡΜΗΣ session.
                log.info(
                    "ΕΡΜΗΣ cross-program share: transcript from lead %s (%s) → lead %s (%s), same AFM %s",
                    lead.id, prog_label, sib.id, sib.program or sib.program_title, afm,
                )

    elif payload.event in ("ermis.progress", "ermis.business_ready"):
        if not lead.ermis_status or lead.ermis_status == "starting":
            lead.ermis_status = "in_progress"

        if payload.event == "ermis.business_ready":
            # Create sibling leads for additionally eligible programs and send ONE
            # combined multi-program message.  db.commit() is called inside.
            _on_business_ready(db, lead, payload, afm)

    db.commit()
    _record_ermis_hit(
        event=payload.event,
        token=payload.token,
        afm=afm,
        leadRef=payload.leadRef,
        program=payload.program,
        eligibility=payload.eligibility,
        resolved_lead_id=lead.id,
        created=created,
        outcome=f"lead #{lead.id} ermis_status={lead.ermis_status}",
    )
    return {"ok": True, "lead_id": lead.id, "ermis_status": lead.ermis_status, "created": created}


@router.get("/{lead_id}/ermis/debug")
def ermis_debug(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Diagnostic: show all ΕΡΜΗΣ-related fields on this lead plus any same-AFM leads
    that have a transcript (to find where a missing conversation ended up)."""
    from routes.cm_leads import _is_logistis_lead
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")

    siblings = []
    if l.afm:
        others = db.query(CMLead).filter(CMLead.afm == l.afm, CMLead.id != l.id).all()
        for o in others:
            siblings.append({
                "id": o.id,
                "name": o.name,
                "status": o.status,
                "source": o.source,
                "program": o.program,
                "program_title": o.program_title,
                "ermis_token": o.ermis_token,
                "ermis_status": o.ermis_status,
                "ermis_transcript_len": len(o.ermis_transcript or ""),
                "is_logistis_lead": _is_logistis_lead(o),
                "created_at": o.created_at.isoformat() if o.created_at else None,
            })

    # Last 20 hits from the ring buffer that mention this lead or its AFM
    related_hits = [
        h for h in _recent_ermis_hits
        if str(lead_id) in str(h.get("resolved_lead_id", ""))
        or (l.afm and h.get("afm") == l.afm)
    ][:20]

    return {
        "lead": {
            "id": l.id,
            "name": l.name,
            "afm": l.afm,
            "status": l.status,
            "source": l.source,
            "program": l.program,
            "program_title": l.program_title,
            "ermis_token": l.ermis_token,
            "ermis_chat_url": l.ermis_chat_url,
            "ermis_status": l.ermis_status,
            "ermis_error": l.ermis_error,
            "ermis_started_at": l.ermis_started_at.isoformat() if l.ermis_started_at else None,
            "ermis_completed_at": l.ermis_completed_at.isoformat() if l.ermis_completed_at else None,
            "ermis_transcript_len": len(l.ermis_transcript or ""),
            "ermis_transcript_preview": (l.ermis_transcript or "")[:300] or None,
        },
        "same_afm_leads": siblings,
        "recent_ermis_hits_for_afm": related_hits,
    }


@router.post("/{lead_id}/ermis/sync-siblings")
def ermis_sync_siblings(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Copy this lead's ΕΡΜΗΣ transcript to sibling leads (same AFM, different program)
    that don't yet have a transcript. Used to backfill when a client has multiple program
    leads and the webhook only updated one of them."""
    from routes.cm_leads import _is_logistis_lead
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    if not l.ermis_transcript:
        raise HTTPException(status_code=400, detail="Αυτό το lead δεν έχει συνομιλία ΕΡΜΗΣ")
    if not l.afm:
        raise HTTPException(status_code=400, detail="Αυτό το lead δεν έχει ΑΦΜ")

    prog_label = l.program_title or l.program or ""
    try:
        raw = json.loads(l.ermis_transcript) if l.ermis_transcript.startswith("[") else None
    except Exception:
        raw = None
    if raw is not None:
        header_msg = {
            "role": "system",
            "text": f"[Η παρακάτω συνομιλία ΕΡΜΗΣ αφορά το πρόγραμμα «{prog_label}» του ίδιου πελάτη.]",
            "ts": None,
        }
        annotated_transcript = json.dumps([header_msg] + raw, ensure_ascii=False)
    else:
        annotated_transcript = (
            f"[Η παρακάτω συνομιλία ΕΡΜΗΣ αφορά το πρόγραμμα «{prog_label}» του ίδιου πελάτη.]\n\n"
            + l.ermis_transcript
        )

    _prog_cat = (l.program or "").strip()
    others = db.query(CMLead).filter(CMLead.afm == l.afm, CMLead.id != l.id).all()
    updated = []
    for sib in others:
        if not sib.ermis_transcript:
            sib.ermis_transcript = annotated_transcript
            # Do NOT copy ermis_status — eligibility is program-specific
            updated.append({"id": sib.id, "program": sib.program, "program_title": sib.program_title})
            log.info(
                "ΕΡΜΗΣ sync-siblings: transcript from lead %s (%s) → lead %s (%s)",
                l.id, prog_label, sib.id, sib.program or sib.program_title,
            )

    db.commit()
    return {"ok": True, "source_lead_id": lead_id, "updated_siblings": updated}


@router.post("/{lead_id}/ermis/pull-from-sibling")
def ermis_pull_from_sibling(
    lead_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Pull ΕΡΜΗΣ transcript from a sibling lead (same AFM, any program) that already has one.
    Useful when a client has multiple leads and the transcript landed on one of them."""
    l = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not l:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    if l.ermis_transcript:
        raise HTTPException(status_code=400, detail="Αυτό το lead έχει ήδη συνομιλία ΕΡΜΗΣ")
    if not l.afm:
        raise HTTPException(status_code=400, detail="Αυτό το lead δεν έχει ΑΦΜ")

    siblings_with_transcript = db.query(CMLead).filter(
        CMLead.afm == l.afm,
        CMLead.id != l.id,
        CMLead.ermis_transcript.isnot(None),
    ).all()

    if not siblings_with_transcript:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκε άλλο lead με ΕΡΜΗΣ για αυτόν τον ΑΦΜ")

    # Pick the most recently completed sibling
    source = max(
        siblings_with_transcript,
        key=lambda s: (s.ermis_completed_at or datetime.min, s.id),
    )
    prog_label = source.program_title or source.program or ""
    try:
        raw = json.loads(source.ermis_transcript) if source.ermis_transcript.startswith("[") else None
    except Exception:
        raw = None

    if raw is not None:
        # Strip any existing system header to avoid double-wrapping on re-pull
        filtered = [m for m in raw if not (m.get("role") == "system" and "αφορά το πρόγραμμα" in (m.get("text") or ""))]
        header_msg = {
            "role": "system",
            "text": f"[Η παρακάτω συνομιλία ΕΡΜΗΣ αφορά το πρόγραμμα «{prog_label}» του ίδιου πελάτη.]",
            "ts": None,
        }
        annotated = json.dumps([header_msg] + filtered, ensure_ascii=False)
    else:
        annotated = (
            f"[Η παρακάτω συνομιλία ΕΡΜΗΣ αφορά το πρόγραμμα «{prog_label}» του ίδιου πελάτη.]\n\n"
            + source.ermis_transcript
        )

    l.ermis_transcript = annotated
    # Do NOT copy ermis_status — eligibility is program-specific
    db.commit()
    log.info(
        "ΕΡΜΗΣ pull-from-sibling: transcript from lead %s (%s) → lead %s (%s)",
        source.id, prog_label, l.id, l.program or l.program_title,
    )
    return {"ok": True, "source_lead_id": source.id, "source_program": prog_label}


@router.post("/ermis/backfill-all-siblings")
def ermis_backfill_all_siblings(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """One-time backfill: for every lead that has an ΕΡΜΗΣ transcript, propagate it to
    same-AFM sibling leads that don't have one yet. Safe to run multiple times."""
    sources = db.query(CMLead).filter(
        CMLead.ermis_transcript.isnot(None),
        CMLead.afm.isnot(None),
    ).all()

    total_updated = []
    for source in sources:
        prog_label = source.program_title or source.program or ""
        try:
            raw = json.loads(source.ermis_transcript) if source.ermis_transcript.startswith("[") else None
        except Exception:
            raw = None

        if raw is not None:
            filtered = [m for m in raw if not (m.get("role") == "system" and "αφορά το πρόγραμμα" in (m.get("text") or ""))]
            header_msg = {
                "role": "system",
                "text": f"[Η παρακάτω συνομιλία ΕΡΜΗΣ αφορά το πρόγραμμα «{prog_label}» του ίδιου πελάτη.]",
                "ts": None,
            }
            annotated = json.dumps([header_msg] + filtered, ensure_ascii=False)
        else:
            annotated = (
                f"[Η παρακάτω συνομιλία ΕΡΜΗΣ αφορά το πρόγραμμα «{prog_label}» του ίδιου πελάτη.]\n\n"
                + source.ermis_transcript
            )

        siblings = db.query(CMLead).filter(
            CMLead.afm == source.afm,
            CMLead.id != source.id,
            CMLead.ermis_transcript.is_(None),
            # Skip leads with an active session — they will receive their own webhook
            CMLead.ermis_chat_url.is_(None),
            # Skip leads with their own LOGISTIS case — LOGISTIS will send their webhook separately
            CMLead.portal_case_number.is_(None),
        ).all()

        for sib in siblings:
            sib.ermis_transcript = annotated
            # Do NOT copy ermis_status — eligibility is program-specific
            total_updated.append({
                "source_lead_id": source.id,
                "source_program": prog_label,
                "target_lead_id": sib.id,
                "target_program": sib.program or sib.program_title,
                "afm": source.afm,
            })
            log.info(
                "ΕΡΜΗΣ backfill: transcript from lead %s (%s) → lead %s (%s), AFM %s",
                source.id, prog_label, sib.id, sib.program or sib.program_title, source.afm,
            )

    db.commit()
    return {"ok": True, "total_updated": len(total_updated), "details": total_updated}
