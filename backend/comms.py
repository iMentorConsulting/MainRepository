"""Omni-channel communication timeline for a lead (read-only, fetched live).

 • Viber  — via Chatwoot: every conversation of the contact whose phone matches the lead's.
 • Email  — via Gmail: every message to/from the lead's email address (last N days).

Nothing is copied into our database: each request asks Chatwoot / Gmail and the result is
cached for a short time.  Only authenticated CM users can read it.

Configuration (Railway variables):
  CHATWOOT_URL, CHATWOOT_API_TOKEN, CHATWOOT_ACCOUNT_ID, CHATWOOT_VIBER_INBOX_ID  (already used for Viber logging)
  GOOGLE_SERVICE_ACCOUNT_JSON  (already used for sending)  — plus the gmail.readonly scope in domain-wide delegation
  COMMS_GMAIL_MAILBOXES        comma-separated mailboxes to search (falls back to SMTP_USER)
"""
import base64
import html as _html
import json
import logging
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Optional

import requests
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from auth_cases import get_current_user
from database import get_db
from models_cases import CMLead, CMUser

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/cm/comms", tags=["comms"])

DEFAULT_DAYS = 90
MAX_DAYS = 365
GMAIL_MAX_MESSAGES = 40
CHATWOOT_MAX_PAGES = 6
_TTL = 60            # seconds
_cache: dict = {}


def _cached(key, fn):
    now = time.time()
    hit = _cache.get(key)
    if hit and now - hit[0] < _TTL:
        return hit[1]
    val = fn()
    _cache[key] = (now, val)
    if len(_cache) > 500:
        for k in [k for k, (t, _) in _cache.items() if now - t > _TTL][:250]:
            _cache.pop(k, None)
    return val


# ── helpers ───────────────────────────────────────────────────────────────────

def _digits(p: Optional[str]) -> str:
    return re.sub(r"\D", "", p or "")


def _last10(p: Optional[str]) -> str:
    d = _digits(p)
    return d[-10:] if len(d) >= 10 else d


def _safe_email(e: Optional[str]) -> Optional[str]:
    e = (e or "").strip().lower()
    return e if re.fullmatch(r"[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}", e) else None


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


# ── Chatwoot (Viber) ──────────────────────────────────────────────────────────

def _chatwoot_cfg():
    base = os.getenv("CHATWOOT_URL", "https://chat.i-mentor.gr").rstrip("/")
    token = os.getenv("CHATWOOT_API_TOKEN", "")
    acc = os.getenv("CHATWOOT_ACCOUNT_ID", "1")
    viber_inbox = str(os.getenv("CHATWOOT_VIBER_INBOX_ID", "1"))
    return base, token, acc, viber_inbox


def _chatwoot_contact_ids(api: str, headers: dict, phone: str) -> list:
    key = _last10(phone)
    if len(key) < 10:
        return []
    ids, seen = [], set()
    for q in (key, f"+30{key}"):
        r = requests.get(f"{api}/contacts/search", params={"q": q, "include_contacts": "true"},
                         headers=headers, timeout=15)
        if not r.ok:
            continue
        body = r.json()
        if isinstance(body, list):
            hits = body
        else:
            payload = body.get("payload")
            if isinstance(payload, list):
                hits = payload
            elif isinstance(payload, dict):
                hits = payload.get("contacts", [])
            else:
                hits = body.get("contacts", [])
        for h in hits:
            if _last10(h.get("phone_number")) == key and h["id"] not in seen:
                seen.add(h["id"])
                ids.append(h["id"])
    return ids


def fetch_viber(phone: str, since_ts: float) -> dict:
    base, token, acc, viber_inbox = _chatwoot_cfg()
    if not token:
        return {"status": "not_configured", "items": [],
                "hint": "Λείπει το CHATWOOT_API_TOKEN στις μεταβλητές του Railway."}
    if not phone:
        return {"status": "no_phone", "items": []}
    headers = {"api_access_token": token}
    api = f"{base}/api/v1/accounts/{acc}"
    items = []
    try:
        for cid in _chatwoot_contact_ids(api, headers, phone):
            r = requests.get(f"{api}/contacts/{cid}/conversations", headers=headers, timeout=15)
            if not r.ok:
                continue
            body = r.json()
            convs = body if isinstance(body, list) else body.get("payload", [])
            for conv in convs:
                conv_id = conv.get("id")
                inbox = str(conv.get("inbox_id"))
                label = "Viber" if inbox == viber_inbox else f"Chatwoot #{inbox}"
                before = None
                for _ in range(CHATWOOT_MAX_PAGES):
                    params = {"before": before} if before else {}
                    mr = requests.get(f"{api}/conversations/{conv_id}/messages", params=params,
                                      headers=headers, timeout=20)
                    if not mr.ok:
                        break
                    mb = mr.json()
                    msgs = mb.get("payload", mb) if isinstance(mb, dict) else mb
                    if not msgs:
                        break
                    oldest = None
                    for m in msgs:
                        ts = m.get("created_at") or 0
                        oldest = ts if oldest is None else min(oldest, ts)
                        if m.get("private") or m.get("message_type") == 2 or ts < since_ts:
                            continue
                        sender = m.get("sender") or {}
                        atts = [{"type": a.get("file_type"), "url": a.get("data_url") or a.get("thumb_url")}
                                for a in (m.get("attachments") or [])]
                        items.append({
                            "channel": "viber", "channel_label": label,
                            "direction": "in" if m.get("message_type") == 0 else "out",
                            "ts": _iso(ts), "_t": ts,
                            "text": m.get("content") or "",
                            "author": sender.get("name") or "",
                            "attachments": atts,
                            "id": f"cw-{conv_id}-{m.get('id')}",
                        })
                    if oldest is None or oldest < since_ts or len(msgs) < 20:
                        break
                    before = min(m.get("id") for m in msgs)
    except Exception as exc:
        log.exception("[comms] Chatwoot fetch failed")
        return {"status": "error", "items": [], "hint": f"Σφάλμα Chatwoot: {exc}"[:300]}
    seen, uniq = set(), []
    for it in items:
        if it["id"] not in seen:
            seen.add(it["id"])
            uniq.append(it)
    uniq.sort(key=lambda x: x["_t"])
    return {"status": "ok", "items": uniq}


# ── Gmail ─────────────────────────────────────────────────────────────────────

def _mailboxes() -> list:
    raw = os.getenv("COMMS_GMAIL_MAILBOXES") or os.getenv("SMTP_USER", "")
    return [m.strip().lower() for m in raw.split(",") if m.strip()]


def _gmail_service(mailbox: str):
    from google.oauth2.service_account import Credentials
    from googleapiclient.discovery import build
    sa = os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON", "")
    if not sa:
        raise RuntimeError("GOOGLE_SERVICE_ACCOUNT_JSON δεν έχει ρυθμιστεί")
    creds = Credentials.from_service_account_info(
        json.loads(sa), scopes=["https://www.googleapis.com/auth/gmail.readonly"]
    ).with_subject(mailbox)
    return build("gmail", "v1", credentials=creds, cache_discovery=False)


def _hdr(headers: list, name: str) -> str:
    for h in headers or []:
        if h.get("name", "").lower() == name.lower():
            return h.get("value", "")
    return ""


def _msg_meta(mailbox: str, mid: str) -> Optional[dict]:
    svc = _gmail_service(mailbox)
    m = svc.users().messages().get(
        userId="me", id=mid, format="metadata",
        metadataHeaders=["From", "To", "Cc", "Subject", "Date"]).execute()
    hs = m.get("payload", {}).get("headers", [])
    frm = _hdr(hs, "From")
    try:
        ts = parsedate_to_datetime(_hdr(hs, "Date")).timestamp()
    except Exception:
        ts = int(m.get("internalDate", "0")) / 1000
    direction = "out" if mailbox in frm.lower() or "SENT" in (m.get("labelIds") or []) else "in"
    return {
        "channel": "email", "channel_label": "Email", "mailbox": mailbox,
        "direction": direction, "ts": _iso(ts), "_t": ts,
        "subject": _hdr(hs, "Subject") or "(χωρίς θέμα)",
        "from": frm, "to": _hdr(hs, "To"),
        "snippet": _html.unescape(m.get("snippet", "")),
        "id": f"gm-{mailbox}-{mid}", "message_id": mid,
    }


def _safe(fn):
    try:
        return fn()
    except Exception:
        log.exception("[comms] gmail message fetch failed")
        return None


def fetch_email(email: str, since_ts: float) -> dict:
    email = _safe_email(email)
    if not email:
        return {"status": "no_email", "items": []}
    boxes = _mailboxes()
    if not boxes:
        return {"status": "not_configured", "items": [],
                "hint": "Ορίστε στο Railway τη μεταβλητή COMMS_GMAIL_MAILBOXES (π.χ. το mailbox αποστολής)."}
    after = datetime.fromtimestamp(since_ts, tz=timezone.utc).strftime("%Y/%m/%d")
    q = f"(from:{email} OR to:{email} OR cc:{email}) after:{after}"
    items, errors = [], []
    for mailbox in boxes:
        try:
            svc = _gmail_service(mailbox)
            ids, page = [], None
            while len(ids) < GMAIL_MAX_MESSAGES:
                resp = svc.users().messages().list(userId="me", q=q, maxResults=GMAIL_MAX_MESSAGES,
                                                   pageToken=page).execute()
                ids += [m["id"] for m in resp.get("messages", [])]
                page = resp.get("nextPageToken")
                if not page:
                    break
            ids = ids[:GMAIL_MAX_MESSAGES]
            with ThreadPoolExecutor(max_workers=8) as ex:
                for meta in ex.map(lambda i: _safe(lambda: _msg_meta(mailbox, i)), ids):
                    if meta:
                        items.append(meta)
        except Exception as exc:
            msg = str(exc)
            log.warning("[comms] Gmail %s failed: %s", mailbox, msg[:200])
            if "unauthorized_client" in msg or "Client is unauthorized" in msg:
                errors.append({"mailbox": mailbox, "code": "not_authorized",
                               "hint": "Η service account δεν έχει εξουσιοδότηση ανάγνωσης Gmail. Στο Google Workspace "
                                       "(Security → API controls → Domain-wide delegation) προσθέστε στο client της "
                                       "service account το scope https://www.googleapis.com/auth/gmail.readonly"})
            else:
                errors.append({"mailbox": mailbox, "code": "error", "hint": msg[:200]})
    items.sort(key=lambda x: x["_t"])
    return {"status": "ok" if (items or not errors) else "error", "items": items, "errors": errors}


def _extract_body(payload: dict) -> str:
    def decode(data):
        return base64.urlsafe_b64decode(data.encode() + b"=" * (-len(data) % 4)).decode("utf-8", "replace")
    plain, htm = [], []

    def walk(p):
        mt = p.get("mimeType", "")
        data = (p.get("body") or {}).get("data")
        if data and mt == "text/plain":
            plain.append(decode(data))
        elif data and mt == "text/html":
            htm.append(decode(data))
        for c in p.get("parts") or []:
            walk(c)
    walk(payload)
    if plain:
        return "\n".join(plain)
    if htm:
        t = re.sub(r"(?is)<(script|style).*?>.*?</\1>", "", "\n".join(htm))
        t = re.sub(r"(?i)<br\s*/?>|</p>|</div>", "\n", t)
        return _html.unescape(re.sub(r"<[^>]+>", "", t)).strip()
    return ""


# ── API ───────────────────────────────────────────────────────────────────────

@router.get("/status")
def status(_: CMUser = Depends(get_current_user)):
    base, token, acc, inbox = _chatwoot_cfg()
    return {
        "chatwoot": {"configured": bool(token), "url": base, "viber_inbox_id": inbox},
        "gmail": {"configured": bool(os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON")) and bool(_mailboxes()),
                  "mailboxes": _mailboxes()},
    }


@router.get("/lead/{lead_id}")
def lead_timeline(
    lead_id: int,
    days: int = Query(DEFAULT_DAYS, ge=1, le=MAX_DAYS),
    channels: str = Query("viber,email"),
    _: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    lead = db.query(CMLead).filter(CMLead.id == lead_id).first()
    if not lead:
        raise HTTPException(status_code=404, detail="Το lead δεν βρέθηκε")
    since = time.time() - days * 86400
    want = {c.strip() for c in channels.split(",")}
    out = {"lead_id": lead_id, "days": days, "viber": None, "email": None}
    if "viber" in want:
        merged = {"status": "no_phone", "items": []}
        for ph in [p for p in (lead.phone, lead.phone2) if p]:
            r = _cached(("viber", _last10(ph), days), lambda ph=ph: fetch_viber(ph, since))
            if r["status"] == "no_phone":
                continue
            if merged["status"] == "no_phone":
                merged = {**r, "items": list(r["items"])}
            else:
                merged["items"] = sorted(merged["items"] + r["items"], key=lambda x: x["_t"])
        out["viber"] = merged
    if "email" in want:
        out["email"] = _cached(("email", (lead.email or "").lower(), days),
                               lambda: fetch_email(lead.email, since))
    for ch in ("viber", "email"):
        if out[ch]:
            out[ch] = {**out[ch], "items": [{k: v for k, v in it.items() if k != "_t"} for it in out[ch]["items"]]}
    return out


@router.get("/email/{mailbox}/{message_id}")
def email_body(mailbox: str, message_id: str, _: CMUser = Depends(get_current_user)):
    mailbox = mailbox.strip().lower()
    if mailbox not in _mailboxes():
        raise HTTPException(status_code=404, detail="Άγνωστο mailbox")
    if not re.fullmatch(r"[A-Za-z0-9]+", message_id):
        raise HTTPException(status_code=400, detail="Μη έγκυρο id")
    try:
        svc = _gmail_service(mailbox)
        m = svc.users().messages().get(userId="me", id=message_id, format="full").execute()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gmail: {str(exc)[:200]}")
    atts = []

    def walk(p):
        if p.get("filename"):
            atts.append(p["filename"])
        for c in p.get("parts") or []:
            walk(c)
    walk(m.get("payload", {}))
    return {"body": _extract_body(m.get("payload", {}))[:30000], "attachments": atts}
