"""Unified inbox: Viber (Chatwoot/Infobip) + email (Gmail) inside the Case Management app.

Phase 1 — capture + notify : Chatwoot webhook and a Gmail poller store every message in
                             cm_inbox_messages and match it to a lead (phone / email).
Phase 2 — read sync        : opening a conversation in CM marks it read in Chatwoot and in Gmail.
Phase 3 — reply            : send Viber (Infobip bridge) or email (Gmail, same thread) from CM.

Visibility: a consultant sees only the leads assigned to them; admins see everything.
"""
import base64
import hashlib
import hmac
import html as _html
import json
import logging
import os
import re
import time
import uuid
from datetime import datetime, timedelta, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import getaddresses, parseaddr, parsedate_to_datetime
from typing import Optional

import requests
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy import and_, case, func, or_
from sqlalchemy.orm import Session

from auth_cases import get_current_user, SECRET
from database import get_db
from models_cases import CMInboxHydration, CMInboxMessage, CMLead, CMUser

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/cm/inbox", tags=["inbox"])
router_public = APIRouter(prefix="/api/inbox", tags=["inbox-public"])

HYDRATE_DAYS = 90
_gmail_skipped: dict = {}          # message ids already inspected and ignored (not a lead's mail)


# ── generic helpers ───────────────────────────────────────────────────────────

def _utcnow() -> datetime:
    return datetime.utcnow()


def _digits(p) -> str:
    return re.sub(r"\D", "", p or "")


def _last10(p) -> str:
    d = _digits(p)
    return d[-10:] if len(d) >= 10 else d


def _to_naive_utc(ts) -> datetime:
    if isinstance(ts, (int, float)):
        return datetime.fromtimestamp(ts, tz=timezone.utc).replace(tzinfo=None)
    if isinstance(ts, str):
        t = ts.strip()
        if re.fullmatch(r"\d{9,}(\.\d+)?", t):
            return _to_naive_utc(float(t))
        try:
            d = datetime.fromisoformat(t.replace("Z", "+00:00"))
            return d.astimezone(timezone.utc).replace(tzinfo=None) if d.tzinfo else d
        except ValueError:
            pass
    return _utcnow()


def _webhook_secret() -> str:
    return hashlib.sha256(f"chatwoot-webhook:{SECRET}".encode()).hexdigest()[:32]


def _is_admin(u: CMUser) -> bool:
    return (u.role or "") == "admin"


def _dept_programs(db: Session, u: CMUser) -> list:
    from departments import dept_programs
    return dept_programs(db, getattr(u, "department", None))


def _scope_condition(db: Session, u: CMUser):
    """Leads whose unread messages/notifications concern this user: their own assigned leads plus every lead
    of their department's programs (admins: everything)."""
    conds = [CMLead.assigned_agent_id == u.id]
    progs = _dept_programs(db, u)
    if progs:
        conds.append(CMLead.program.in_(progs))
    return or_(*conds)


def _in_scope(db: Session, u: CMUser, lead: CMLead) -> bool:
    if _is_admin(u) or lead.assigned_agent_id == u.id:
        return True
    return bool(lead.program) and lead.program in _dept_programs(db, u)


def _visible_lead_ids_subq(db: Session, u: CMUser):
    q = db.query(CMLead.id)
    if not _is_admin(u):
        q = q.filter(_scope_condition(db, u))
    return q.subquery()


# ── lead matching ─────────────────────────────────────────────────────────────

def match_lead(db: Session, phone: Optional[str] = None, email: Optional[str] = None) -> Optional[CMLead]:
    """Best lead for a phone / email: open leads first, newest first."""
    q = db.query(CMLead)
    if phone:
        key = _last10(phone)
        if len(key) < 10:
            return None
        pn = func.right(func.regexp_replace(func.coalesce(CMLead.phone, ""), r"\D", "", "g"), 10)
        pn2 = func.right(func.regexp_replace(func.coalesce(CMLead.phone2, ""), r"\D", "", "g"), 10)
        q = q.filter(or_(pn == key, pn2 == key))
    elif email:
        q = q.filter(func.lower(CMLead.email) == email.strip().lower())
    else:
        return None
    closed = case((CMLead.status.in_(("CANCEL", "DEAL")), 1), else_=0)
    return q.order_by(closed, CMLead.created_at.desc()).first()


def client_conditions(lead: CMLead) -> list:
    """SQL conditions that match every lead of the SAME client (same phone, email or ΑΦΜ)."""
    conds = []
    for ph in (lead.phone, lead.phone2):
        key = _last10(ph)
        if len(key) == 10:
            conds.append(func.right(func.regexp_replace(func.coalesce(CMLead.phone, ""), r"\D", "", "g"), 10) == key)
            conds.append(func.right(func.regexp_replace(func.coalesce(CMLead.phone2, ""), r"\D", "", "g"), 10) == key)
    em = (lead.email or "").strip().lower()
    if em:
        conds.append(func.lower(CMLead.email) == em)
    if lead.afm:
        conds.append(CMLead.afm == lead.afm)
    return conds


def client_leads(db: Session, lead: CMLead) -> list:
    conds = client_conditions(lead)
    if not conds:
        return [lead]
    rows = db.query(CMLead).filter(or_(*conds)).order_by(CMLead.created_at.desc()).all()
    return rows or [lead]


# ── storing ───────────────────────────────────────────────────────────────────

def _norm_text(t: str) -> str:
    return re.sub(r"\s+", " ", (t or "").strip())


def ingest(db: Session, rec: dict) -> Optional[CMInboxMessage]:
    """Insert a message (idempotent on channel+external_id).  Returns the row, or None when it
    already existed."""
    ch, ext = rec["channel"], rec["external_id"]
    if db.query(CMInboxMessage.id).filter(CMInboxMessage.channel == ch, CMInboxMessage.external_id == ext).first():
        return None
    # A Viber message we sent from CM comes back from Chatwoot with its own id → adopt it
    if ch == "viber" and rec["direction"] == "out" and rec.get("lead_id"):
        near = (db.query(CMInboxMessage)
                .filter(CMInboxMessage.channel == "viber", CMInboxMessage.direction == "out",
                        CMInboxMessage.lead_id == rec["lead_id"], CMInboxMessage.external_id.like("cm-%"),
                        CMInboxMessage.ts >= rec["ts"] - timedelta(minutes=10),
                        CMInboxMessage.ts <= rec["ts"] + timedelta(minutes=10)).all())
        for m in near:
            if _norm_text(m.text) == _norm_text(rec.get("text")):
                m.external_id = ext
                m.conv_ref = rec.get("conv_ref") or m.conv_ref
                db.commit()
                return None
    row = CMInboxMessage(
        lead_id=rec.get("lead_id"), channel=ch, direction=rec["direction"], external_id=ext,
        conv_ref=rec.get("conv_ref"), contact=rec.get("contact"), contact_name=rec.get("contact_name"),
        subject=rec.get("subject"), text=rec.get("text"), attachments=rec.get("attachments"),
        mailbox=rec.get("mailbox"), rfc_message_id=rec.get("rfc_message_id"), ts=rec["ts"],
        is_read=bool(rec.get("is_read", rec["direction"] == "out")), sent_by=rec.get("sent_by"),
        is_backlog=bool(rec.get("is_backlog", False)),
    )
    db.add(row)
    if rec["direction"] == "out" and rec.get("lead_id"):
        # an answer was sent (from CM, Gmail or Chatwoot): what the client wrote before it is handled
        pend = db.query(CMInboxMessage).filter(
            CMInboxMessage.lead_id == rec["lead_id"], CMInboxMessage.channel == ch,
            CMInboxMessage.direction == "in", CMInboxMessage.is_read.is_(False),
            CMInboxMessage.ts <= rec["ts"])
        if rec.get("conv_ref") and ch == "email":
            pend = pend.filter(CMInboxMessage.conv_ref == rec["conv_ref"])
        for m in pend.all():
            m.is_read = True
            m.read_at = _utcnow()
    if rec["direction"] == "in" and rec.get("lead_id"):
        lead = db.query(CMLead).filter(CMLead.id == rec["lead_id"]).first()
        if lead and (lead.last_inbound_at is None or lead.last_inbound_at < rec["ts"]):
            lead.last_inbound_at = rec["ts"]
    db.commit()
    return row


# ── Chatwoot ──────────────────────────────────────────────────────────────────

def _cw():
    base = os.getenv("CHATWOOT_URL", "https://chat.i-mentor.gr").rstrip("/")
    token = os.getenv("CHATWOOT_API_TOKEN", "")
    acc = os.getenv("CHATWOOT_ACCOUNT_ID", "1")
    inbox = str(os.getenv("CHATWOOT_VIBER_INBOX_ID", "1"))
    return base, token, acc, inbox


@router_public.post("/chatwoot/{secret}")
async def chatwoot_webhook(secret: str, request: Request, db: Session = Depends(get_db)):
    """Chatwoot → CM: one POST per message (event message_created)."""
    if not hmac.compare_digest(secret, _webhook_secret()):
        raise HTTPException(status_code=404, detail="Not found")
    try:
        p = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON")
    if p.get("event") != "message_created" or p.get("private"):
        return {"ok": True, "skipped": True}
    base, token, acc, viber_inbox = _cw()
    conv = p.get("conversation") or {}
    inbox_id = str((p.get("inbox") or {}).get("id") or conv.get("inbox_id") or "")
    if inbox_id and inbox_id != viber_inbox:
        return {"ok": True, "skipped": "other inbox"}
    mt = p.get("message_type")
    if mt in (2, "activity"):
        return {"ok": True, "skipped": "activity"}
    direction = "in" if mt in (0, "incoming") else "out"
    sender = p.get("sender") or {}
    meta_sender = ((conv.get("meta") or {}).get("sender")) or {}
    contact_obj = sender if str(sender.get("type", "")).lower() == "contact" else meta_sender
    phone = contact_obj.get("phone_number") or meta_sender.get("phone_number")
    name = contact_obj.get("name") or meta_sender.get("name") or ""
    if not phone:
        return {"ok": True, "skipped": "no phone"}
    conv_id = conv.get("id") or p.get("conversation_id")
    lead = match_lead(db, phone=phone)
    atts = [{"type": a.get("file_type"), "url": a.get("data_url") or a.get("thumb_url")}
            for a in (p.get("attachments") or [])]
    row = ingest(db, {
        "channel": "viber", "direction": direction, "external_id": f"cw-{conv_id}-{p.get('id')}",
        "conv_ref": str(conv_id), "contact": _digits(phone), "contact_name": name,
        "text": p.get("content") or "", "attachments": atts or None,
        "ts": _to_naive_utc(p.get("created_at")), "lead_id": lead.id if lead else None,
        "is_read": direction == "out", "sent_by": (sender.get("name") if direction == "out" else None),
    })
    return {"ok": True, "stored": bool(row), "lead_id": lead.id if lead else None}


def _cw_mark_read(conv_ids: set) -> list:
    base, token, acc, _ = _cw()
    errs = []
    if not token:
        return ["Chatwoot: λείπει το API token"]
    for cid in conv_ids:
        try:
            r = requests.post(f"{base}/api/v1/accounts/{acc}/conversations/{cid}/update_last_seen",
                              headers={"api_access_token": token}, timeout=15)
            if not r.ok:
                errs.append(f"Chatwoot {cid}: HTTP {r.status_code}")
        except Exception as exc:
            errs.append(f"Chatwoot {cid}: {exc}")
    return errs


# ── Gmail ─────────────────────────────────────────────────────────────────────

def _mailboxes() -> list:
    raw = os.getenv("COMMS_GMAIL_MAILBOXES") or os.getenv("SMTP_USER", "")
    return [m.strip().lower() for m in raw.split(",") if m.strip()]


_SCOPE_MODIFY = "https://www.googleapis.com/auth/gmail.modify"
_SCOPE_READ = "https://www.googleapis.com/auth/gmail.readonly"
_SCOPE_SEND = "https://www.googleapis.com/auth/gmail.send"
_modify_ok = {"v": None}


def _gmail(mailbox: str, scope: str):
    from google.oauth2.service_account import Credentials
    from googleapiclient.discovery import build
    sa = os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON", "")
    if not sa:
        raise RuntimeError("GOOGLE_SERVICE_ACCOUNT_JSON δεν έχει ρυθμιστεί")
    creds = Credentials.from_service_account_info(json.loads(sa), scopes=[scope]).with_subject(mailbox)
    return build("gmail", "v1", credentials=creds, cache_discovery=False)


def _gmail_read(mailbox: str):
    """Prefer gmail.modify (lets us mark read); fall back to readonly if it isn't authorised."""
    if _modify_ok["v"] is True:
        return _gmail(mailbox, _SCOPE_MODIFY)
    if _modify_ok["v"] is None:
        try:
            svc = _gmail(mailbox, _SCOPE_MODIFY)
            svc.users().getProfile(userId="me").execute()      # probes the authorisation once
            _modify_ok["v"] = True
            return svc
        except Exception as exc:
            if "unauthorized_client" in str(exc) or "invalid_grant" in str(exc) or "Client is unauthorized" in str(exc):
                _modify_ok["v"] = False
            else:
                raise
    return _gmail(mailbox, _SCOPE_READ)


def _hdr(headers, name):
    for h in headers or []:
        if h.get("name", "").lower() == name.lower():
            return h.get("value", "")
    return ""


def _body_text(payload: dict) -> str:
    def dec(d):
        return base64.urlsafe_b64decode(d.encode() + b"=" * (-len(d) % 4)).decode("utf-8", "replace")
    plain, htm = [], []

    def walk(p):
        mt = p.get("mimeType", "")
        data = (p.get("body") or {}).get("data")
        if data and mt == "text/plain":
            plain.append(dec(data))
        elif data and mt == "text/html":
            htm.append(dec(data))
        for c in p.get("parts") or []:
            walk(c)
    walk(payload)
    if plain:
        return "\n".join(plain).strip()
    if htm:
        t = re.sub(r"(?is)<(script|style).*?>.*?</\1>", "", "\n".join(htm))
        t = re.sub(r"(?i)<br\s*/?>|</p>|</div>", "\n", t)
        return _html.unescape(re.sub(r"<[^>]+>", "", t)).strip()
    return ""


def _attachment_names(payload: dict) -> list:
    out = []

    def walk(p):
        if p.get("filename"):
            out.append(p["filename"])
        for c in p.get("parts") or []:
            walk(c)
    walk(payload)
    return out


def parse_gmail(msg: dict, mailbox: str) -> dict:
    """Gmail 'full' message → neutral record (without lead match)."""
    pl = msg.get("payload", {})
    hs = pl.get("headers", [])
    frm_name, frm = parseaddr(_hdr(hs, "From"))
    frm = (frm or "").lower()
    tos = [a.lower() for _, a in getaddresses([_hdr(hs, "To"), _hdr(hs, "Cc")]) if a]
    try:
        ts = _to_naive_utc(parsedate_to_datetime(_hdr(hs, "Date")).timestamp())
    except Exception:
        ts = _to_naive_utc(int(msg.get("internalDate", "0")) / 1000)
    own_domains = {m.split("@")[-1] for m in _mailboxes()} | {mailbox.split("@")[-1]}
    is_own = lambda a: bool(a) and (a == mailbox or a.split("@")[-1] in own_domains)
    # sent by us: from the mailbox, from any address of our own domain (aliases / colleagues), or labelled SENT
    out = is_own(frm) or "SENT" in (msg.get("labelIds") or [])
    others = [a for a in ([frm] + tos) if a and not is_own(a)]
    atts = _attachment_names(pl)
    return {
        "channel": "email", "direction": "out" if out else "in",
        "external_id": f"gm-{mailbox}-{msg['id']}", "conv_ref": msg.get("threadId"),
        "contact": None, "contact_name": frm_name or "", "counterparts": others,
        "subject": _hdr(hs, "Subject") or "(χωρίς θέμα)", "text": _body_text(pl)[:30000],
        "attachments": [{"type": "file", "name": n} for n in atts] or None,
        "mailbox": mailbox, "rfc_message_id": _hdr(hs, "Message-ID"),
        "ts": ts, "is_read": (out or "UNREAD" not in (msg.get("labelIds") or [])),
        "from": frm, "to": ", ".join(tos),
    }


def _store_gmail(db: Session, rec: dict, lead_by_email: dict, force_read: bool = False):
    lead = None
    contact = None
    for addr in rec["counterparts"]:
        if addr in lead_by_email:
            contact = addr
            lead = lead_by_email[addr]
            break
    if not lead:
        return None
    rec = {**rec, "lead_id": lead, "contact": contact}
    if force_read:
        rec["is_read"] = True
    return ingest(db, rec)


def _lead_email_map(db: Session) -> dict:
    rows = db.query(CMLead.id, func.lower(CMLead.email), CMLead.status).filter(CMLead.email.isnot(None)).order_by(CMLead.created_at).all()
    m = {}
    for lid, em, st in rows:
        if em:
            if em not in m or st not in ("CANCEL", "DEAL"):
                m[em.strip()] = lid
    return m


def poll_gmail(session_factory) -> dict:
    """Scheduler (every minute): pull new mail for configured mailboxes and store the ones that
    belong to a lead.  The very first run stores everything as already read (no flood)."""
    boxes = _mailboxes()
    if not boxes or not os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON"):
        return {"skipped": "not configured"}
    stored = 0
    with session_factory() as db:
        from models_cases import CMAppSetting
        first = db.query(CMAppSetting).filter(CMAppSetting.key == "inbox_gmail_started").first() is None
        emap = _lead_email_map(db)
        for mailbox in boxes:
            try:
                svc = _gmail_read(mailbox)
                resp = svc.users().messages().list(userId="me", q="newer_than:2d -in:spam -in:trash -in:drafts",
                                                   maxResults=100).execute()
                ids = [m["id"] for m in resp.get("messages", [])]
                have = {e for (e,) in db.query(CMInboxMessage.external_id).filter(
                    CMInboxMessage.external_id.in_([f"gm-{mailbox}-{i}" for i in ids])).all()} if ids else set()
                for mid in ids:
                    if f"gm-{mailbox}-{mid}" in have or (mailbox, mid) in _gmail_skipped:
                        continue
                    msg = svc.users().messages().get(userId="me", id=mid, format="full").execute()
                    rec = parse_gmail(msg, mailbox)
                    if _store_gmail(db, rec, emap, force_read=first):
                        stored += 1
                    else:
                        _gmail_skipped[(mailbox, mid)] = 1
                        if len(_gmail_skipped) > 8000:
                            for k in list(_gmail_skipped)[:4000]:
                                _gmail_skipped.pop(k, None)
                _sync_gmail_read_state(db, svc, mailbox)
            except Exception:
                log.exception("[inbox] gmail poll failed for %s", mailbox)
        if first:
            db.add(CMAppSetting(key="inbox_gmail_started", value=json.dumps(_utcnow().isoformat())))
            db.commit()
    return {"stored": stored}


def _sync_gmail_read_state(db: Session, svc, mailbox: str) -> int:
    """If a consultant read (or answered) an email directly in Gmail, mark it read in CM too."""
    since = _utcnow() - timedelta(days=30)
    rows = (db.query(CMInboxMessage).filter(
        CMInboxMessage.channel == "email", CMInboxMessage.direction == "in",
        CMInboxMessage.is_read.is_(False), CMInboxMessage.mailbox == mailbox,
        CMInboxMessage.ts >= since).order_by(CMInboxMessage.ts.desc()).limit(200).all())
    changed = 0
    prefix = f"gm-{mailbox}-"
    for r in rows:
        if not r.external_id.startswith(prefix):
            continue
        try:
            m = svc.users().messages().get(userId="me", id=r.external_id[len(prefix):], format="minimal").execute()
        except Exception:
            continue
        if "UNREAD" not in (m.get("labelIds") or []):
            r.is_read = True
            r.read_at = _utcnow()
            changed += 1
    if changed:
        db.commit()
    return changed


def _gmail_mark_read(db: Session, rows: list, unread: bool = False) -> list:
    """Remove (default) or add the UNREAD label on the Gmail copies of these messages."""
    errs = []
    by_box: dict = {}
    for r in rows:
        prefix = f"gm-{r.mailbox}-"
        if r.channel == "email" and r.mailbox and r.external_id.startswith(prefix):
            # external_id = gm-<mailbox>-<gmail id>; the mailbox itself may contain "-"
            by_box.setdefault(r.mailbox, []).append(r.external_id[len(prefix):])
    for mailbox, ids in by_box.items():
        try:
            svc = _gmail(mailbox, _SCOPE_MODIFY)
            body = {"ids": ids, "addLabelIds": ["UNREAD"]} if unread else {"ids": ids, "removeLabelIds": ["UNREAD"]}
            svc.users().messages().batchModify(userId="me", body=body).execute()
        except Exception as exc:
            msg = str(exc)
            if "unauthorized_client" in msg or "Client is unauthorized" in msg:
                errs.append("Gmail: χρειάζεται εξουσιοδότηση gmail.modify (δείτε οδηγία).")
            else:
                errs.append(f"Gmail: {msg[:150]}")
    return errs


# ── hydration (copy recent history into the table the first time a thread is opened) ──

def hydrate_lead(db: Session, lead: CMLead) -> None:
    if db.query(CMInboxHydration).filter(CMInboxHydration.lead_id == lead.id).first():
        return
    import comms
    since = time.time() - HYDRATE_DAYS * 86400
    for ph in [p for p in (lead.phone, lead.phone2) if p]:
        res = comms.fetch_viber(ph, since)
        for it in res.get("items", []):
            _id = it["id"]
            conv = _id.split("-")[1] if _id.startswith("cw-") else None
            ingest(db, {"channel": "viber", "direction": it["direction"], "external_id": _id, "conv_ref": conv,
                        "contact": _digits(ph), "contact_name": lead.name, "text": it["text"],
                        "attachments": it.get("attachments") or None, "ts": _to_naive_utc(it["_t"]),
                        "lead_id": lead.id, "is_read": True, "sent_by": it.get("author") if it["direction"] == "out" else None})
    em = (lead.email or "").strip().lower()
    if em and comms._safe_email(em):
        for mailbox in _mailboxes():
            try:
                svc = _gmail_read(mailbox)
                after = datetime.utcfromtimestamp(since).strftime("%Y/%m/%d")
                q = f"(from:{em} OR to:{em} OR cc:{em}) after:{after}"
                ids = [m["id"] for m in svc.users().messages().list(userId="me", q=q, maxResults=40).execute().get("messages", [])]
                for mid in ids:
                    msg = svc.users().messages().get(userId="me", id=mid, format="full").execute()
                    rec = parse_gmail(msg, mailbox)
                    ingest(db, {**rec, "lead_id": lead.id, "contact": em, "is_read": True})
            except Exception:
                log.exception("[inbox] hydrate gmail failed lead=%s", lead.id)
    db.add(CMInboxHydration(lead_id=lead.id))
    db.commit()


# ── Chatwoot → CM read state ──────────────────────────────────────────────────

def sync_chatwoot_read_state(session_factory) -> int:
    """If a consultant opened a conversation in Chatwoot, the client messages up to that moment are read here too."""
    base, token, acc, _ = _cw()
    if not token:
        return 0
    changed = 0
    with session_factory() as db:
        since = _utcnow() - timedelta(days=30)
        rows = (db.query(CMInboxMessage).filter(
            CMInboxMessage.channel == "viber", CMInboxMessage.direction == "in",
            CMInboxMessage.is_read.is_(False), CMInboxMessage.ts >= since,
            CMInboxMessage.conv_ref.isnot(None)).all())
        by_conv: dict = {}
        for r in rows:
            by_conv.setdefault(r.conv_ref, []).append(r)
        for cid, msgs in list(by_conv.items())[:150]:
            try:
                rr = requests.get(f"{base}/api/v1/accounts/{acc}/conversations/{cid}",
                                  headers={"api_access_token": token}, timeout=15)
                if not rr.ok:
                    continue
                body = rr.json()
                seen = (body.get("payload") if isinstance(body.get("payload"), dict) else body).get("agent_last_seen_at")
                if not seen:
                    continue
                seen_dt = _to_naive_utc(seen)
                for m in msgs:
                    if m.ts <= seen_dt:
                        m.is_read = True
                        m.read_at = _utcnow()
                        changed += 1
            except Exception:
                log.exception("[inbox] chatwoot read-state sync failed for conv %s", cid)
        if changed:
            db.commit()
    return changed


# ── Unread backlog import (admin; last 30 days) ──────────────────────────────

import threading

BACKLOG_DAYS = 30
_backlog = {"state": "idle", "dry_run": None, "result": None, "error": None}


def _gmail_backlog(db: Session, emap: dict, dry: bool) -> dict:
    res = {"found": 0, "matched": 0, "unmatched_ignored": 0, "already_answered": 0, "already_stored": 0}
    for mailbox in _mailboxes():
        svc = _gmail_read(mailbox)
        q = f"in:inbox is:unread newer_than:{BACKLOG_DAYS}d -in:spam -in:trash -in:drafts"
        ids, page = [], None
        while len(ids) < 600:
            resp = svc.users().messages().list(userId="me", q=q, maxResults=100, pageToken=page).execute()
            ids += [m["id"] for m in resp.get("messages", [])]
            page = resp.get("nextPageToken")
            if not page:
                break
        res["found"] += len(ids)
        for mid in ids:
            ext = f"gm-{mailbox}-{mid}"
            existing = db.query(CMInboxMessage).filter(CMInboxMessage.channel == "email",
                                                      CMInboxMessage.external_id == ext).first()
            if existing:
                # stored earlier as "read" by the first-run rule, but still unread in Gmail → backlog
                if existing.is_read and existing.read_by is None and existing.direction == "in":
                    res["matched"] += 1
                    if not dry:
                        existing.is_read = False
                        existing.read_at = None
                        existing.is_backlog = True
                        db.commit()
                else:
                    res["already_stored"] += 1
                continue
            msg = svc.users().messages().get(userId="me", id=mid, format="full").execute()
            rec = parse_gmail(msg, mailbox)
            if rec["direction"] == "out":
                continue
            lead_id, contact = None, None
            for a in rec["counterparts"]:
                if a in emap:
                    lead_id, contact = emap[a], a
                    break
            if not lead_id:
                res["unmatched_ignored"] += 1
                continue
            th = svc.users().threads().get(userId="me", id=msg["threadId"], format="metadata",
                                           metadataHeaders=["From"]).execute()
            my_ts = int(msg.get("internalDate", "0"))
            if any("SENT" in (m.get("labelIds") or []) and int(m.get("internalDate", "0")) > my_ts
                   for m in th.get("messages", [])):
                res["already_answered"] += 1
                continue
            res["matched"] += 1
            if not dry:
                ingest(db, {**rec, "lead_id": lead_id, "contact": contact, "is_read": False, "is_backlog": True})
    return res


def _chatwoot_backlog(db: Session, dry: bool) -> dict:
    res = {"conversations_unread": 0, "messages": 0, "matched_leads": 0, "no_lead": 0, "already_answered": 0}
    base, token, acc, viber_inbox = _cw()
    if not token:
        res["error"] = "Λείπει το CHATWOOT_API_TOKEN"
        return res
    api = f"{base}/api/v1/accounts/{acc}"
    h = {"api_access_token": token}
    cutoff = time.time() - BACKLOG_DAYS * 86400
    convs = []
    for page in range(1, 31):
        r = requests.get(f"{api}/conversations", params={"inbox_id": viber_inbox, "status": "all",
                                                         "assignee_type": "all", "page": page}, headers=h, timeout=25)
        if not r.ok:
            res["error"] = f"Chatwoot HTTP {r.status_code}"
            break
        b = r.json()
        d = b.get("data", b) if isinstance(b, dict) else {}
        payload = d.get("payload") if isinstance(d, dict) else None
        if not payload:
            break
        convs += payload
        if all((c.get("last_activity_at") or 0) < cutoff for c in payload):
            break
    for c in convs:
        if (c.get("last_activity_at") or 0) < cutoff:
            continue
        seen = c.get("agent_last_seen_at") or 0
        cid = c.get("id")
        sender = (c.get("meta") or {}).get("sender") or {}
        phone = sender.get("phone_number")
        if not phone:
            continue
        mr = requests.get(f"{api}/conversations/{cid}/messages", headers=h, timeout=25)
        if not mr.ok:
            continue
        mb = mr.json()
        msgs = mb.get("payload", mb) if isinstance(mb, dict) else mb
        real = sorted([m for m in msgs if m.get("message_type") in (0, 1, 3) and not m.get("private")],
                      key=lambda m: m.get("created_at") or 0)
        pending = [m for m in real if m.get("message_type") == 0 and (m.get("created_at") or 0) > seen
                   and (m.get("created_at") or 0) >= cutoff]
        if not pending:
            continue
        if real and real[-1].get("message_type") != 0:
            res["already_answered"] += 1       # we answered last
            continue
        res["conversations_unread"] += 1
        res["messages"] += len(pending)
        lead = match_lead(db, phone=phone)
        res["matched_leads" if lead else "no_lead"] += 1
        if dry:
            continue
        for m in pending[-20:]:
            ingest(db, {"channel": "viber", "direction": "in", "external_id": f"cw-{cid}-{m.get('id')}",
                        "conv_ref": str(cid), "contact": _digits(phone), "contact_name": sender.get("name") or "",
                        "text": m.get("content") or "",
                        "attachments": [{"type": a.get("file_type"), "url": a.get("data_url") or a.get("thumb_url")}
                                        for a in (m.get("attachments") or [])] or None,
                        "ts": _to_naive_utc(m.get("created_at")), "lead_id": lead.id if lead else None,
                        "is_read": False, "is_backlog": True})
    return res


def start_backlog(session_factory, dry: bool) -> bool:
    if _backlog["state"] == "running":
        return False
    _backlog.update(state="running", dry_run=dry, result=None, error=None)

    def work():
        try:
            with session_factory() as db:
                emap = _lead_email_map(db)
                e = _gmail_backlog(db, emap, dry) if _mailboxes() else {"error": "Δεν έχει οριστεί mailbox"}
                v = _chatwoot_backlog(db, dry)
            _backlog.update(state="done", result={"emails": e, "viber": v})
        except Exception as exc:
            log.exception("[inbox] backlog failed")
            _backlog.update(state="error", error=str(exc)[:300])

    threading.Thread(target=work, daemon=True).start()
    return True


class BacklogIn(BaseModel):
    dry_run: bool = True


@router.post("/backlog/start")
def backlog_start(body: BacklogIn, user: CMUser = Depends(get_current_user)):
    if not _is_admin(user):
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    from database import SessionLocal
    if not start_backlog(SessionLocal, body.dry_run):
        raise HTTPException(status_code=409, detail="Εκτελείται ήδη")
    return {"started": True}


@router.get("/backlog/status")
def backlog_status(user: CMUser = Depends(get_current_user)):
    if not _is_admin(user):
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    return dict(_backlog)


# ── API: summary / list / thread / read / send ────────────────────────────────

def _msg_dict(m: CMInboxMessage) -> dict:
    return {
        "id": m.id, "channel": m.channel, "direction": m.direction,
        "ts": m.ts.isoformat() + "Z", "subject": m.subject, "text": m.text,
        "attachments": m.attachments or [], "is_read": bool(m.is_read), "sent_by": m.sent_by,
        "contact_name": m.contact_name,
    }


def _snippet(m: CMInboxMessage) -> str:
    t = m.text or m.subject or ""
    if not t and m.attachments:
        t = "🖼️ Εικόνα" if any((a.get("type") or "").lower() == "image" for a in m.attachments) else "📎 Συνημμένο"
    t = re.sub(r"\s+", " ", t).strip()
    return t[:140]


@router.get("/summary")
def summary(user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    """Cheap, polled every few seconds by the app shell."""
    base = db.query(CMInboxMessage).filter(CMInboxMessage.direction == "in", CMInboxMessage.is_read.is_(False))
    if not _is_admin(user):
        vis = _visible_lead_ids_subq(db, user)
        base = base.filter(CMInboxMessage.lead_id.in_(db.query(vis.c.id)))
    rows = base.with_entities(CMInboxMessage.lead_id, func.count(CMInboxMessage.id)).group_by(CMInboxMessage.lead_id).all()
    by_lead = {str(l): n for l, n in rows if l}
    nolead = sum(n for l, n in rows if not l) if _is_admin(user) else 0
    latest = (base.filter(CMInboxMessage.is_backlog.isnot(True))
              .order_by(CMInboxMessage.ts.desc()).limit(8).all())
    names, progs, counts = {}, {}, {}
    ids = {m.lead_id for m in latest if m.lead_id}
    if ids:
        for lead in db.query(CMLead).filter(CMLead.id.in_(ids)).all():
            names[lead.id] = lead.name
            progs[lead.id] = lead.program_title or lead.program
            counts[lead.id] = len(client_leads(db, lead))
    return {
        "unread_total": sum(by_lead.values()) + nolead,
        "unread_by_lead": by_lead,
        "unread_nolead": nolead,
        "latest": [{"id": m.id, "lead_id": m.lead_id, "channel": m.channel,
                    "name": (names.get(m.lead_id) if m.lead_id else None) or m.contact_name or m.contact or "Άγνωστος",
                    "program": progs.get(m.lead_id), "lead_count": counts.get(m.lead_id, 1),
                    "snippet": _snippet(m), "ts": m.ts.isoformat() + "Z"} for m in latest],
    }


@router.get("/conversations")
def conversations(
    filter: str = Query("all"),
    q: Optional[str] = None,
    limit: int = Query(80, le=200),
    user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    M = CMInboxMessage
    if filter == "nolead":
        if not _is_admin(user):
            return []
        rows = (db.query(M.contact, func.max(M.ts).label("last"), func.count(M.id),
                         func.sum(case((and_(M.direction == "in", M.is_read.is_(False)), 1), else_=0)), M.channel)
                .filter(M.lead_id.is_(None)).group_by(M.contact, M.channel)
                .order_by(func.max(M.ts).desc()).limit(limit).all())
        out = []
        for contact, last, n, unread, ch in rows:
            lm = (db.query(M).filter(M.lead_id.is_(None), M.contact == contact, M.channel == ch)
                  .order_by(M.ts.desc()).first())
            out.append({"lead_id": None, "contact": contact, "name": lm.contact_name or contact, "channel": ch,
                        "last_ts": last.isoformat() + "Z", "snippet": _snippet(lm), "unread": int(unread or 0)})
        return out
    sub = (db.query(M.lead_id.label("lid"), func.max(M.ts).label("last"),
                    func.sum(case((and_(M.direction == "in", M.is_read.is_(False)), 1), else_=0)).label("unread"))
           .filter(M.lead_id.isnot(None)))
    if filter in ("viber", "email"):
        sub = sub.filter(M.channel == filter)
    sub = sub.group_by(M.lead_id).subquery()
    qry = (db.query(CMLead, sub.c.last, sub.c.unread).join(sub, sub.c.lid == CMLead.id))
    if not _is_admin(user):
        qry = qry.filter(_scope_condition(db, user))
    if filter == "unread":
        qry = qry.filter(sub.c.unread > 0)
    if q:
        like = f"%{q.strip()}%"
        qry = qry.filter(or_(CMLead.name.ilike(like), CMLead.phone.ilike(like), CMLead.email.ilike(like), CMLead.afm.ilike(like)))
    rows = qry.order_by((sub.c.unread > 0).desc(), sub.c.last.desc()).limit(limit).all()
    out = []
    for lead, last, unread in rows:
        lm = db.query(M).filter(M.lead_id == lead.id).order_by(M.ts.desc()).first()
        out.append({"lead_id": lead.id, "name": lead.name, "program": lead.program, "program_title": lead.program_title,
                    "status": lead.status, "assigned_name": lead.assigned_name,
                    "channel": lm.channel if lm else None, "direction": lm.direction if lm else None,
                    "snippet": _snippet(lm) if lm else "", "last_ts": last.isoformat() + "Z",
                    "unread": int(unread or 0)})
    return out


def _get_lead_or_403(db: Session, user: CMUser, lead_id: int) -> CMLead:
    """Any logged-in user may open a lead's conversation (e.g. a case of the other department);
    only unread counters / pop-ups / the Inbox list are scoped by department."""
    lead = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not lead:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    return lead


@router.get("/lead/{lead_id}")
def thread(lead_id: int, user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    lead = _get_lead_or_403(db, user, lead_id)
    hydrate_lead(db, lead)
    msgs = (db.query(CMInboxMessage).filter(CMInboxMessage.lead_id == lead_id)
            .order_by(CMInboxMessage.ts.asc()).all())
    siblings = client_leads(db, lead)      # every lead of this client, whoever it is assigned to
    return {
        "lead": {"id": lead.id, "name": lead.name, "phone": lead.phone, "email": lead.email,
                 "program": lead.program_title or lead.program, "status": lead.status,
                 "assigned_name": lead.assigned_name},
        "in_scope": _in_scope(db, user, lead),      # False = another department's lead: view only, never auto-marked read
        "client_leads": [{"id": l.id, "program": l.program_title or l.program, "status": l.status,
                          "assigned_name": l.assigned_name, "current": l.id == lead.id} for l in siblings],
        "messages": [_msg_dict(m) for m in msgs],
        "last_inbound_channel": next((m.channel for m in reversed(msgs) if m.direction == "in"), None),
    }


@router.post("/lead/{lead_id}/read")
def mark_read(lead_id: int, user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    """Phase 2: mark every unread inbound message read here, in Chatwoot and in Gmail."""
    _get_lead_or_403(db, user, lead_id)
    rows = (db.query(CMInboxMessage).filter(CMInboxMessage.lead_id == lead_id, CMInboxMessage.direction == "in",
                                            CMInboxMessage.is_read.is_(False)).all())
    if not rows:
        return {"marked": 0, "warnings": []}
    now = _utcnow()
    conv_ids = {r.conv_ref for r in rows if r.channel == "viber" and r.conv_ref}
    emails = [r for r in rows if r.channel == "email"]
    for r in rows:
        r.is_read = True
        r.read_at = now
        r.read_by = user.id
    db.commit()
    warnings = _cw_mark_read(conv_ids) if conv_ids else []
    if emails:
        warnings += _gmail_mark_read(db, emails)
    return {"marked": len(rows), "warnings": warnings}


@router.post("/lead/{lead_id}/unread")
def mark_unread(lead_id: int, user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    """Leave the conversation unread (here, in Chatwoot and in Gmail) so it is handled later.
    Targets everything the client wrote after our last reply (or, if we replied last, their latest message)."""
    _get_lead_or_403(db, user, lead_id)
    M = CMInboxMessage
    last_out = (db.query(func.max(M.ts)).filter(M.lead_id == lead_id, M.direction == "out").scalar())
    q = db.query(M).filter(M.lead_id == lead_id, M.direction == "in")
    rows = q.filter(M.ts > last_out).all() if last_out else q.all()
    if not rows:
        latest = q.order_by(M.ts.desc()).first()
        rows = [latest] if latest else []
    if not rows:
        return {"marked": 0, "warnings": []}
    for r in rows:
        r.is_read = False
        r.read_at = None
        r.read_by = None
    db.commit()
    warnings = []
    base, token, acc, _ = _cw()
    if token:
        for cid in {r.conv_ref for r in rows if r.channel == "viber" and r.conv_ref}:
            try:
                requests.post(f"{base}/api/v1/accounts/{acc}/conversations/{cid}/unread",
                              headers={"api_access_token": token}, timeout=15)
            except Exception as exc:
                log.warning("[inbox] chatwoot unread failed for %s: %s", cid, exc)
    emails = [r for r in rows if r.channel == "email"]
    if emails:
        warnings += _gmail_mark_read(db, emails, unread=True)
    return {"marked": len(rows), "warnings": warnings}


class SendIn(BaseModel):
    channel: str            # viber | email
    text: str
    subject: Optional[str] = None


def _send_gmail_reply(db: Session, lead: CMLead, user: CMUser, text: str, subject: Optional[str]) -> dict:
    boxes = _mailboxes()
    if not boxes:
        raise HTTPException(status_code=400, detail="Δεν έχει οριστεί mailbox (COMMS_GMAIL_MAILBOXES)")
    mailbox = boxes[0]
    to = (lead.email or "").strip()
    if not to:
        raise HTTPException(status_code=400, detail="Το lead δεν έχει email")
    last = (db.query(CMInboxMessage).filter(CMInboxMessage.lead_id == lead.id, CMInboxMessage.channel == "email")
            .order_by(CMInboxMessage.ts.desc()).first())
    from consultant_names import consultant_short
    who = consultant_short(user.full_name) or user.full_name
    subj = subject or (("Re: " + re.sub(r"^(re:\s*)+", "", last.subject or "", flags=re.I)) if last else "i-Mentor Consulting")
    sig_txt = f"\n\n{who}\ni-Mentor Consulting\n📞 2810 363007 · www.i-mentor.gr"
    html_body = ("<div style=\"font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1f2937;\">"
                 + _html.escape(text).replace("\n", "<br>")
                 + f"<br><br>{_html.escape(who)}<br>i-Mentor Consulting<br>"
                   "📞 <a href=\"tel:+302810363007\">2810 363007</a> · <a href=\"https://www.i-mentor.gr\">www.i-mentor.gr</a></div>")
    mime = MIMEMultipart("alternative")
    mime["To"] = to
    mime["From"] = f"{who} | i-Mentor Consulting <{mailbox}>"
    mime["Subject"] = subj
    if last and last.rfc_message_id:
        mime["In-Reply-To"] = last.rfc_message_id
        mime["References"] = last.rfc_message_id
    mime.attach(MIMEText(text + sig_txt, "plain", "utf-8"))
    mime.attach(MIMEText(html_body, "html", "utf-8"))
    raw = base64.urlsafe_b64encode(mime.as_bytes()).decode()
    body = {"raw": raw}
    if last and last.conv_ref:
        body["threadId"] = last.conv_ref
    try:
        svc = _gmail(mailbox, _SCOPE_SEND)
        sent = svc.users().messages().send(userId="me", body=body).execute()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gmail: {str(exc)[:200]}")
    row = ingest(db, {"channel": "email", "direction": "out", "external_id": f"gm-{mailbox}-{sent['id']}",
                      "conv_ref": sent.get("threadId"), "contact": to.lower(), "contact_name": lead.name,
                      "subject": subj, "text": text, "mailbox": mailbox, "ts": _utcnow(), "lead_id": lead.id,
                      "is_read": True, "sent_by": user.full_name})
    return {"ok": True}


@router.post("/lead/{lead_id}/send")
def send_message(lead_id: int, body: SendIn, user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    """Phase 3: reply to the client from CM."""
    lead = _get_lead_or_403(db, user, lead_id)
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Κενό μήνυμα")
    if body.channel == "viber":
        if not lead.phone:
            raise HTTPException(status_code=400, detail="Το lead δεν έχει τηλέφωνο")
        from routes.cm_notifications import _send_viber
        from consultant_names import consultant_short
        ok, err = _send_viber(lead.phone, text, lead.name or "", user.full_name, lead.service_type or "")
        if not ok:
            raise HTTPException(status_code=502, detail=f"Αποτυχία Viber: {err}")
        ingest(db, {"channel": "viber", "direction": "out", "external_id": f"cm-{uuid.uuid4().hex}",
                    "contact": _digits(lead.phone), "contact_name": lead.name, "text": text, "ts": _utcnow(),
                    "lead_id": lead.id, "is_read": True, "sent_by": user.full_name})
    elif body.channel == "email":
        _send_gmail_reply(db, lead, user, text, body.subject)
    else:
        raise HTTPException(status_code=400, detail="Άγνωστο κανάλι")
    # the client is being worked on → leave NEW LEAD
    if lead.status == "NEW LEAD":
        lead.status = "WORKED"
        db.commit()
    return {"ok": True}


# ── Send an image on Viber (uploaded to Chatwoot, which delivers it to the client) ──

_IMG_TYPES = {"image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp"}
_IMG_MAX = 10 * 1024 * 1024


def _cw_conversation_for(db: Session, lead: CMLead):
    """Existing Viber conversation id of this client in Chatwoot (creating contact + conversation if needed)."""
    base, token, acc, viber_inbox = _cw()
    if not token:
        raise HTTPException(status_code=400, detail="Λείπει το CHATWOOT_API_TOKEN")
    h = {"api_access_token": token, "Content-Type": "application/json"}
    api = f"{base}/api/v1/accounts/{acc}"
    last = (db.query(CMInboxMessage).filter(CMInboxMessage.lead_id == lead.id, CMInboxMessage.channel == "viber",
                                            CMInboxMessage.conv_ref.isnot(None))
            .order_by(CMInboxMessage.ts.desc()).first())
    if last and last.conv_ref:
        return last.conv_ref
    key = _last10(lead.phone)
    if len(key) < 10:
        raise HTTPException(status_code=400, detail="Το lead δεν έχει έγκυρο τηλέφωνο")
    import comms
    contact_ids = comms._chatwoot_contact_ids(api, h, lead.phone)
    contact_id = contact_ids[0] if contact_ids else None
    if contact_id:
        r = requests.get(f"{api}/contacts/{contact_id}/conversations", headers=h, timeout=15)
        if r.ok:
            body = r.json()
            for conv in (body if isinstance(body, list) else body.get("payload", [])):
                if str(conv.get("inbox_id")) == viber_inbox:
                    return str(conv["id"])
    if not contact_id:
        r = requests.post(f"{api}/contacts", headers=h, timeout=15,
                          json={"name": lead.name or key, "phone_number": f"+30{key}"})
        if not r.ok:
            raise HTTPException(status_code=502, detail=f"Chatwoot: δεν δημιουργήθηκε contact (HTTP {r.status_code})")
        b = r.json()
        contact_id = b.get("id") or (b.get("payload") or {}).get("contact", {}).get("id") or (b.get("data") or {}).get("id")
        if not contact_id:
            ids = comms._chatwoot_contact_ids(api, h, lead.phone)
            contact_id = ids[0] if ids else None
    if not contact_id:
        raise HTTPException(status_code=502, detail="Chatwoot: δεν βρέθηκε contact")
    r = requests.post(f"{api}/conversations", headers=h, timeout=15,
                      json={"inbox_id": int(viber_inbox), "contact_id": contact_id, "status": "open"})
    if not r.ok:
        raise HTTPException(status_code=502, detail=f"Chatwoot: δεν δημιουργήθηκε συνομιλία (HTTP {r.status_code})")
    return str(r.json().get("id"))


@router.post("/lead/{lead_id}/send-image")
async def send_image(
    lead_id: int,
    file: UploadFile = File(...),
    caption: str = Form(""),
    user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Send an image to the client on Viber by uploading it to the Viber inbox conversation in Chatwoot."""
    lead = _get_lead_or_403(db, user, lead_id)
    ctype = (file.content_type or "").lower()
    if ctype not in _IMG_TYPES:
        raise HTTPException(status_code=400, detail="Επιτρέπονται μόνο εικόνες JPG, PNG, GIF ή WEBP")
    data = await file.read()
    if len(data) > _IMG_MAX:
        raise HTTPException(status_code=400, detail="Η εικόνα ξεπερνά τα 10 MB")
    if not data:
        raise HTTPException(status_code=400, detail="Κενό αρχείο")
    conv_id = _cw_conversation_for(db, lead)
    base, token, acc, _ = _cw()
    url = f"{base}/api/v1/accounts/{acc}/conversations/{conv_id}/messages"
    try:
        r = requests.post(url, headers={"api_access_token": token},
                          data={"content": caption.strip()[:1000], "message_type": "outgoing", "private": "false"},
                          files={"attachments[]": (file.filename or "image", data, ctype)}, timeout=60)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Chatwoot: {str(exc)[:160]}")
    if not r.ok:
        raise HTTPException(status_code=502, detail=f"Chatwoot {_short_err(r)}")
    msg = r.json()
    atts = [{"type": a.get("file_type"), "url": a.get("data_url") or a.get("thumb_url")} for a in (msg.get("attachments") or [])]
    ingest(db, {"channel": "viber", "direction": "out", "external_id": f"cw-{conv_id}-{msg.get('id')}",
                "conv_ref": str(conv_id), "contact": _digits(lead.phone), "contact_name": lead.name,
                "text": caption.strip(), "attachments": atts or [{"type": "image", "url": None}],
                "ts": _utcnow(), "lead_id": lead.id, "is_read": True, "sent_by": user.full_name})
    if lead.status == "NEW LEAD":
        lead.status = "WORKED"
        db.commit()
    return {"ok": True, "attachments": atts}


# ── admin helpers ─────────────────────────────────────────────────────────────

def _webhook_url() -> str:
    public = os.getenv("SELF_PUBLIC_BASE_URL", "https://consult.i-mentor.gr").rstrip("/")
    return f"{public}/api/inbox/chatwoot/{_webhook_secret()}"


@router.get("/webhook-url")
def webhook_url(user: CMUser = Depends(get_current_user)):
    """The address to paste in Chatwoot → Settings → Integrations → Webhooks (manual setup)."""
    if not _is_admin(user):
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    return {"url": _webhook_url(), "events": ["message_created"]}


def _short_err(r) -> str:
    t = r.text or ""
    if "<html" in t.lower() or "cloudflare" in t.lower():
        return f"HTTP {r.status_code} (το Chatwoot/Cloudflare δεν απάντησε σωστά)"
    return f"HTTP {r.status_code}: {t[:160]}"


@router.post("/setup-chatwoot-webhook")
def setup_chatwoot_webhook(user: CMUser = Depends(get_current_user)):
    if not _is_admin(user):
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    base, token, acc, _ = _cw()
    if not token:
        raise HTTPException(status_code=400, detail="Λείπει το CHATWOOT_API_TOKEN")
    url = _webhook_url()
    api = f"{base}/api/v1/accounts/{acc}/webhooks"
    h = {"api_access_token": token}
    try:
        cur = requests.get(api, headers=h, timeout=15)
        if cur.ok:
            items = cur.json()
            items = items.get("payload", items) if isinstance(items, dict) else items
            if any((w.get("url") == url) for w in (items or [])):
                return {"ok": True, "already": True}
        r = requests.post(api, headers=h, json={"url": url, "subscriptions": ["message_created"]}, timeout=15)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Chatwoot: {str(exc)[:160]}")
    if not r.ok:
        raise HTTPException(status_code=502, detail=f"Chatwoot {_short_err(r)} — δοκιμάστε χειροκίνητη ρύθμιση με το κουμπί «URL webhook»")
    return {"ok": True, "already": False}


@router.post("/poll-now")
def poll_now(user: CMUser = Depends(get_current_user)):
    if not _is_admin(user):
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    from database import SessionLocal
    return poll_gmail(SessionLocal)


class LinkIn(BaseModel):
    contact: str
    name: Optional[str] = None
    channel: str = "viber"


@router.post("/unmatched/create-lead")
def create_lead_from_unmatched(body: LinkIn, user: CMUser = Depends(get_current_user), db: Session = Depends(get_db)):
    """Turn an unknown sender into a lead (assigned to the current admin) and attach their messages."""
    if not _is_admin(user):
        raise HTTPException(status_code=403, detail="Μόνο για διαχειριστές")
    M = CMInboxMessage
    msgs = db.query(M).filter(M.lead_id.is_(None), M.contact == body.contact, M.channel == body.channel).all()
    if not msgs:
        raise HTTPException(status_code=404, detail="Δεν βρέθηκαν μηνύματα")
    lead = CMLead(name=body.name or msgs[0].contact_name or body.contact,
                  phone=body.contact if body.channel == "viber" else None,
                  email=body.contact if body.channel == "email" else None,
                  source="Viber (εισερχόμενο)" if body.channel == "viber" else "Email (εισερχόμενο)",
                  status="NEW LEAD", assigned_agent_id=user.id, assigned_name=user.full_name)
    db.add(lead)
    db.flush()
    for m in msgs:
        m.lead_id = lead.id
    lead.last_inbound_at = max((m.ts for m in msgs if m.direction == "in"), default=None)
    db.commit()
    return {"lead_id": lead.id}
