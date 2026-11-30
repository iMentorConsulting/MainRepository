"""
Unified Inbox — Viber (Chatwoot) + email (Gmail) inside the Leads app.

Everything that is not an HTTP endpoint lives here:
  * lead matching + "same client" grouping (phone OR email OR tax id)
  * idempotent ingestion (Chatwoot webhook, Gmail poller, backfill)
  * read / unread synchronisation with Chatwoot and Gmail
  * sending (Viber through Chatwoot's Viber inbox, email through the Gmail API)

All timestamps are stored as naive UTC.
"""
import base64
import html as _html
import json
import logging
import os
import re
import threading
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import formataddr, getaddresses, make_msgid, parseaddr

from sqlalchemy import false, func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from models import AppConfig, Case, InboxMessage, Lead, ViberMessage

logger = logging.getLogger(__name__)

VIBER_MAX_CHARS = 1000
GMAIL_SCOPES = [
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/gmail.send",
]
GREEK_NAME = {"STELLA": "Στέλλα", "VALLIA": "Βάλλια", "SOFIA": "Σοφία", "HARIS": "Χάρης"}
ADMIN = "HARIS"


def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


# ─────────────────────────────────────────────────────────────────────────────
# Identity helpers
# ─────────────────────────────────────────────────────────────────────────────

def last10(phone) -> str:
    """Last 10 digits of a phone (Greek mobile/landline without country code). '' if too short."""
    digits = re.sub(r"\D", "", str(phone or ""))
    if len(digits) < 7:
        return ""
    return digits[-10:]


EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+")


def emails_of(value) -> list:
    """All addresses in a free-text field ('a@x.gr | b@y.gr', 'a@x.gr, b@y.gr' …), lower-cased."""
    return [m.lower() for m in EMAIL_RE.findall(str(value or ""))]


def norm_email(value) -> str:
    addr = parseaddr(str(value or ""))[1] or str(value or "")
    return addr.strip().lower()


_TAX_KEY = re.compile(r"αφμ|afm|a\.f\.m|vat|tax", re.I)
HUB_MAX = 6          # an identifier shared by more leads than this is a placeholder, not a person
_FAKE_TAX = {"123456789", "987654321", "012345678"}


def _real_tax(d: str) -> bool:
    return len(d) == 9 and len(set(d)) > 1 and d not in _FAKE_TAX


def _tax_ids(extra_fields, case_vat) -> set:
    out = set()
    if isinstance(extra_fields, dict):
        for k, v in extra_fields.items():
            if _TAX_KEY.search(str(k)):
                d = re.sub(r"\D", "", str(v or ""))
                if _real_tax(d):
                    out.add(d)
    d = re.sub(r"\D", "", str(case_vat or ""))
    if _real_tax(d):
        out.add(d)
    return out


def _is_open(status) -> bool:
    return (status or "").upper() not in ("CANCEL", "DEAL")


class LeadIndex:
    """In-memory lookup over all leads: match by phone/email and 'same client' groups."""

    def __init__(self, db: Session):
        rows = db.query(Lead.id, Lead.phone, Lead.phone2, Lead.email, Lead.status, Lead.extra_fields,
                        Lead.linked_case_id).all()
        case_ids = [r.linked_case_id for r in rows if r.linked_case_id]
        vats = {}
        if case_ids:
            for cid, vat in db.query(Case.id, Case.client_vat).filter(Case.id.in_(case_ids)).all():
                vats[cid] = vat
        self.status = {}
        self.keys = {}                       # lead_id -> set of ("p"/"e"/"t", value)
        self.by_key = defaultdict(list)
        for r in rows:
            ks = set()
            for ph in (r.phone, r.phone2):
                k = last10(ph)
                if k:
                    ks.add(("p", k))
            for e in emails_of(r.email):
                ks.add(("e", e))
            for t in _tax_ids(r.extra_fields, vats.get(r.linked_case_id)):
                ks.add(("t", t))
            self.status[r.id] = r.status
            self.keys[r.id] = ks
            for k in ks:
                self.by_key[k].append(r.id)
        self._group_memo = {}
        # identifiers shared by too many leads (dummy tax id, staff phone/email…) must not merge unrelated clients
        self.hub = {k for k, ids in self.by_key.items() if len(set(ids)) > HUB_MAX}

    def shared_with(self, a: int, b: int) -> list:
        """Human-readable identifiers lead a and b have in common (for display)."""
        label = {"p": "τηλ", "e": "email", "t": "ΑΦΜ"}
        return sorted({label[k[0]] for k in self.keys.get(a, set()) & self.keys.get(b, set()) if k not in self.hub})

    def _rank(self, ids):
        # open leads first, then newest first
        return sorted(set(ids), key=lambda i: (0 if _is_open(self.status.get(i)) else 1, -i))

    def match_phone(self, phone) -> list:
        k = last10(phone)
        return self._rank(self.by_key.get(("p", k), [])) if k else []

    def match_email(self, email) -> list:
        e = norm_email(email)
        return self._rank(self.by_key.get(("e", e), [])) if e else []

    def group_of(self, lead_id: int) -> list:
        """The lead plus every lead that DIRECTLY shares a phone, email or tax id with it.
        Deliberately not transitive: chains of leads (A~B, B~C) must not merge strangers into one thread."""
        if lead_id in self._group_memo:
            return self._group_memo[lead_id]
        group = {lead_id}
        for k in self.keys.get(lead_id, ()):
            if k not in self.hub:
                group.update(self.by_key.get(k, ()))
        self._group_memo[lead_id] = sorted(group)
        return self._group_memo[lead_id]


_idx_cache = {"at": 0.0, "idx": None}
_idx_lock = threading.Lock()


def cached_index(db: Session, ttl: float = 15.0) -> LeadIndex:
    """Short-lived shared index for read endpoints (ingestion always builds a fresh one)."""
    with _idx_lock:
        if _idx_cache["idx"] is None or time.time() - _idx_cache["at"] > ttl:
            _idx_cache["idx"] = LeadIndex(db)
            _idx_cache["at"] = time.time()
        return _idx_cache["idx"]


def invalidate_index():
    with _idx_lock:
        _idx_cache["idx"] = None


# ─────────────────────────────────────────────────────────────────────────────
# Storing messages (idempotent)
# ─────────────────────────────────────────────────────────────────────────────

def _find_existing(db, channel, mailbox, external_id):
    return db.query(InboxMessage).filter(
        InboxMessage.channel == channel,
        InboxMessage.mailbox == (mailbox or ""),
        InboxMessage.external_id == str(external_id),
    ).first()


def store_message(db: Session, *, channel, direction, external_id, lead_id=None, mailbox="", conversation_ref="",
                  contact="", contact_name="", subject="", text="", attachments=None, ts=None, is_read=False,
                  sent_by="", rfc_message_id=""):
    """Insert a message unless (channel, mailbox, external_id) is already stored. Returns (row, created)."""
    existing = _find_existing(db, channel, mailbox, external_id)
    if existing:
        return existing, False
    row = InboxMessage(
        lead_id=lead_id, channel=channel, direction=direction, external_id=str(external_id), mailbox=mailbox or "",
        conversation_ref=str(conversation_ref or ""), contact=contact or "", contact_name=contact_name or "",
        subject=subject or "", text=text or "", attachments=attachments or [], ts=ts or _utcnow(),
        is_read=bool(is_read), sent_by=sent_by or "", rfc_message_id=rfc_message_id or "",
    )
    try:
        with db.begin_nested():
            db.add(row)
            db.flush()
    except IntegrityError:       # concurrent writer (webhook vs. poller vs. our own send)
        existing = _find_existing(db, channel, mailbox, external_id)
        if existing:
            return existing, False
        raise
    if direction == "in" and lead_id:
        lead = db.get(Lead, lead_id)
        if lead and (not lead.last_inbound_at or row.ts > lead.last_inbound_at):
            lead.last_inbound_at = row.ts
    return row, True


def client_replied(lead) -> bool:
    """True once the client has written to us — automated follow-ups must stop for them."""
    return bool(getattr(lead, "last_inbound_at", None))


# ─────────────────────────────────────────────────────────────────────────────
# Chatwoot (Viber)
# ─────────────────────────────────────────────────────────────────────────────

def cw_config():
    url = os.getenv("CHATWOOT_URL", "").strip().rstrip("/")
    token = os.getenv("CHATWOOT_API_TOKEN", "").strip()
    account = os.getenv("CHATWOOT_ACCOUNT_ID", "").strip()
    inbox = os.getenv("CHATWOOT_INBOX_ID", "").strip()   # our Viber inbox
    if not all([url, token, account, inbox]):
        return None
    return {"url": url, "token": token, "account": account, "inbox": inbox}


def _cw(method: str, path: str, **kw):
    import requests
    cfg = cw_config()
    if not cfg:
        raise RuntimeError("Chatwoot env vars not set")
    hdrs = {"api_access_token": cfg["token"]}      # requests sets the content type (json / multipart)
    return requests.request(method, f"{cfg['url']}/api/v1/accounts/{cfg['account']}{path}",
                            headers=hdrs, timeout=kw.pop("timeout", 15), **kw)


def cw_get_conversation(conv_id) -> dict:
    r = _cw("GET", f"/conversations/{conv_id}")
    return r.json() if r.status_code == 200 else {}


def cw_find_or_create_contact(name: str, phone: str):
    from phone_utils import normalize_greek_phone
    e164 = normalize_greek_phone(phone)
    for q in (e164, e164.lstrip("+"), last10(phone)):
        if not q:
            continue
        r = _cw("GET", "/contacts/search", params={"q": q, "include_contacts": True})
        if r.status_code == 200:
            items = r.json().get("payload", {})
            if isinstance(items, dict):
                items = items.get("contacts", [])
            for it in items or []:
                if last10(it.get("phone_number")) == last10(phone):
                    return it["id"]
    r = _cw("POST", "/contacts", json={"name": name or e164, "phone_number": e164})
    if r.status_code in (200, 201):
        body = r.json()
        return body.get("id") or (body.get("payload") or {}).get("contact", {}).get("id") or body.get("data", {}).get("id")
    return None


def cw_conversation_for_contact(contact_id):
    cfg = cw_config()
    r = _cw("GET", f"/contacts/{contact_id}/conversations")
    if r.status_code == 200:
        convs = [c for c in (r.json().get("payload") or []) if str(c.get("inbox_id")) == cfg["inbox"]]
        if convs:
            convs.sort(key=lambda c: c.get("last_activity_at") or c.get("timestamp") or 0, reverse=True)
            return convs[0]["id"]
    r = _cw("POST", "/conversations", json={"contact_id": contact_id, "inbox_id": int(cfg["inbox"])})
    if r.status_code in (200, 201):
        return r.json().get("id")
    return None


def cw_post_message(conv_id, text: str, file=None, reply_to=None) -> dict:
    """Post an outgoing message (optionally with ONE attachment and/or as a reply). Returns Chatwoot's message JSON.
    file = (filename, bytes, mimetype)."""
    if file:
        data = {"content": text or "", "message_type": "outgoing", "private": "false"}
        if reply_to:
            data["content_attributes[in_reply_to]"] = str(reply_to)
        r = _cw("POST", f"/conversations/{conv_id}/messages", data=data,
                files=[("attachments[]", file)], timeout=60)
    else:
        body = {"content": text, "message_type": "outgoing", "private": False}
        if reply_to:
            body["content_attributes"] = {"in_reply_to": reply_to}
        r = _cw("POST", f"/conversations/{conv_id}/messages", json=body)
    if r.status_code not in (200, 201):
        raise RuntimeError(f"Chatwoot HTTP {r.status_code}: {r.text[:200]}")
    return r.json()


def cw_mark_seen(conv_id) -> bool:
    try:
        return _cw("POST", f"/conversations/{conv_id}/update_last_seen").status_code < 300
    except Exception as e:
        logger.warning(f"[Inbox] Chatwoot update_last_seen failed for {conv_id}: {e}")
        return False


def cw_mark_unread(conv_id) -> bool:
    try:        # not supported by every Chatwoot version — failure is ignored by design
        return _cw("POST", f"/conversations/{conv_id}/unread").status_code < 300
    except Exception:
        return False


def _parse_ts(value) -> datetime:
    if value in (None, ""):
        return _utcnow()
    try:
        if isinstance(value, (int, float)) or str(value).isdigit():
            return datetime.fromtimestamp(float(value), timezone.utc).replace(tzinfo=None)
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt.astimezone(timezone.utc).replace(tzinfo=None) if dt.tzinfo else dt
    except Exception:
        return _utcnow()


def _contact_of(payload: dict, direction: str, fetch_missing: bool = True):
    """(phone, name) of the CONTACT — never of the agent who wrote an outgoing message."""
    conv = payload.get("conversation") or {}
    sender = ((conv.get("meta") or {}).get("sender")) or {}
    phone, name = sender.get("phone_number"), sender.get("name")
    if not phone and direction == "in":
        s = payload.get("sender") or {}
        if (s.get("type") or "contact") == "contact":
            phone, name = s.get("phone_number"), name or s.get("name")
    if not phone and fetch_missing and conv.get("id"):
        full = cw_get_conversation(conv["id"])
        s2 = ((full.get("meta") or {}).get("sender")) or {}
        phone, name = s2.get("phone_number"), name or s2.get("name")
    return phone or "", name or ""


def _attachments_of(payload: dict) -> list:
    out = []
    for a in payload.get("attachments") or []:
        out.append({"type": a.get("file_type"), "url": a.get("data_url") or a.get("thumb_url"),
                    "name": a.get("fallback_title") or a.get("file_name") or ""})
    return out


def ingest_chatwoot_message(db: Session, payload: dict, idx: LeadIndex = None, force_read: bool = False,
                            fetch_missing: bool = True) -> dict:
    """Store one Chatwoot message payload (webhook body or API message). Returns {stored, reason}."""
    cfg = cw_config()
    inbox_id = (payload.get("inbox") or {}).get("id") or (payload.get("conversation") or {}).get("inbox_id") \
        or payload.get("inbox_id")
    if cfg and inbox_id is not None and str(inbox_id) != cfg["inbox"]:
        return {"stored": False, "reason": "other inbox"}
    if payload.get("private"):
        return {"stored": False, "reason": "private note"}
    mt = payload.get("message_type")
    direction = {"incoming": "in", 0: "in", "outgoing": "out", 1: "out"}.get(mt)
    if not direction:                      # activity (2) / template (3) / unknown
        return {"stored": False, "reason": f"message_type {mt}"}
    if payload.get("id") is None:
        return {"stored": False, "reason": "no id"}

    phone, name = _contact_of(payload, direction, fetch_missing=fetch_missing)
    contact = last10(phone)
    if not contact:
        cid = ((payload.get("conversation") or {}).get("contact_inbox") or {}).get("contact_id") or \
              (((payload.get("conversation") or {}).get("meta") or {}).get("sender") or {}).get("id")
        contact = f"cw:{cid}" if cid else ""
    idx = idx or LeadIndex(db)
    matches = idx.match_phone(phone) if contact and not contact.startswith("cw:") else []
    lead_id = matches[0] if matches else None
    if not lead_id:                        # Viber contacts that are not leads never enter the app
        return {"stored": False, "reason": "no lead"}

    sender = payload.get("sender") or {}
    sent_by = (sender.get("name") or "Chatwoot") if direction == "out" else ""
    conv_id = (payload.get("conversation") or {}).get("id") or payload.get("conversation_id")
    row, created = store_message(
        db, channel="viber", direction=direction, external_id=payload["id"], lead_id=lead_id,
        conversation_ref=conv_id, contact=contact, contact_name=name, text=payload.get("content") or "",
        attachments=_attachments_of(payload), ts=_parse_ts(payload.get("created_at")),
        is_read=(direction == "out") or force_read, sent_by=sent_by,
    )
    return {"stored": created, "id": row.id, "lead_id": lead_id, "direction": direction}


# ─────────────────────────────────────────────────────────────────────────────
# Gmail
# ─────────────────────────────────────────────────────────────────────────────

def mailboxes() -> list:
    raw = os.getenv("INBOX_MAILBOXES", "help@i-mentor.gr")
    return [m.strip().lower() for m in raw.split(",") if m.strip()]


def gmail_service(mailbox: str):
    from backup import _load_service_account_json
    from google.oauth2.service_account import Credentials
    from googleapiclient.discovery import build
    creds = Credentials.from_service_account_info(_load_service_account_json(), scopes=GMAIL_SCOPES, subject=mailbox)
    return build("gmail", "v1", credentials=creds, cache_discovery=False)


def _hdr(headers, name) -> str:
    for h in headers or []:
        if (h.get("name") or "").lower() == name.lower():
            return h.get("value") or ""
    return ""


def _b64(data: str) -> str:
    if not data:
        return ""
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)).decode("utf-8", errors="replace")


def _html_to_text(h: str) -> str:
    h = re.sub(r"(?is)<(script|style).*?</\1>", "", h)
    h = re.sub(r"(?i)<br\s*/?>|</p>|</div>|</tr>|</li>", "\n", h)
    h = re.sub(r"(?s)<[^>]+>", "", h)
    h = _html.unescape(h)
    return re.sub(r"\n{3,}", "\n\n", h).strip()


def _walk(part):
    yield part
    for sub in part.get("parts") or []:
        yield from _walk(sub)


def extract_body_and_attachments(payload: dict):
    plain, html, atts = [], [], []
    for p in _walk(payload or {}):
        mime = p.get("mimeType", "")
        body = p.get("body") or {}
        if p.get("filename"):
            atts.append({"name": p["filename"], "mime": mime, "size": body.get("size", 0)})
        elif mime == "text/plain" and body.get("data"):
            plain.append(_b64(body["data"]))
        elif mime == "text/html" and body.get("data"):
            html.append(_b64(body["data"]))
    text = "\n".join(plain).strip() or _html_to_text("\n".join(html))
    return text, atts


def _ignored_key(mailbox):
    return f"inbox_gmail_ignored_{mailbox}"


def _init_key(mailbox):
    return f"inbox_gmail_init_{mailbox}"


def _cfg_get(db, key):
    row = db.get(AppConfig, key)
    return row.value if row else None


def _cfg_set(db, key, value):
    row = db.get(AppConfig, key)
    if row:
        row.value = value
    else:
        db.add(AppConfig(key=key, value=value))


def _load_ignored(db, mailbox) -> dict:
    try:
        d = json.loads(_cfg_get(db, _ignored_key(mailbox)) or "{}")
    except Exception:
        d = {}
    cutoff = time.time() - 4 * 86400
    return {k: v for k, v in d.items() if v > cutoff}


def poll_gmail(db: Session, mailbox: str, query: str = "newer_than:2d", force_read: bool = False,
               max_new: int = 200, ignore_cache: bool = False, svc=None) -> dict:
    """Fetch recent mail of one mailbox and store the messages whose counterpart is a lead's email."""
    svc = svc or gmail_service(mailbox)
    first_run = _cfg_get(db, _init_key(mailbox)) is None

    ids, token = [], None
    for _ in range(30):
        resp = svc.users().messages().list(userId="me", q=query, maxResults=100, pageToken=token).execute()
        ids += [m["id"] for m in resp.get("messages", [])]
        token = resp.get("nextPageToken")
        if not token:
            break

    stored = set()
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        stored |= {r[0] for r in db.query(InboxMessage.external_id).filter(
            InboxMessage.channel == "email", InboxMessage.mailbox == mailbox,
            InboxMessage.external_id.in_(chunk)).all()}
    ignored = {} if ignore_cache else _load_ignored(db, mailbox)
    todo = [i for i in ids if i not in stored and i not in ignored][:max_new]

    idx = LeadIndex(db)
    now = time.time()
    counts = {"listed": len(ids), "checked": len(todo), "stored": 0, "ignored": 0, "errors": 0}
    fetched = []
    for mid in todo:
        try:
            meta = svc.users().messages().get(
                userId="me", id=mid, format="metadata",
                metadataHeaders=["From", "To", "Cc", "Subject", "Message-ID"]).execute()
        except Exception as e:
            logger.warning(f"[Inbox] gmail get {mid} failed: {e}")
            counts["errors"] += 1
            continue
        fetched.append(meta)
    fetched.sort(key=lambda m: int(m.get("internalDate") or 0))

    for meta in fetched:
        mid = meta["id"]
        headers = (meta.get("payload") or {}).get("headers", [])
        labels = meta.get("labelIds") or []
        if "DRAFT" in labels:
            continue
        from_addr = norm_email(_hdr(headers, "From"))
        recipients = [norm_email(a) for _, a in getaddresses([_hdr(headers, "To"), _hdr(headers, "Cc")]) if a]
        outgoing = from_addr == mailbox
        counterparts = [r for r in recipients if r and r != mailbox] if outgoing else [from_addr]
        match_lead, match_addr = None, ""
        for addr in counterparts:
            m = idx.match_email(addr)
            if m:
                match_lead, match_addr = m[0], addr
                break
        if not match_lead:
            ignored[mid] = now
            counts["ignored"] += 1
            continue
        try:
            full = svc.users().messages().get(userId="me", id=mid, format="full").execute()
        except Exception as e:
            logger.warning(f"[Inbox] gmail full {mid} failed: {e}")
            counts["errors"] += 1
            continue
        text, atts = extract_body_and_attachments(full.get("payload") or {})
        unread = "UNREAD" in labels
        _, created = store_message(
            db, channel="email", direction="out" if outgoing else "in", external_id=mid, mailbox=mailbox,
            lead_id=match_lead, conversation_ref=full.get("threadId", ""), contact=match_addr,
            contact_name=parseaddr(_hdr(headers, "From"))[0] if not outgoing else "",
            subject=_hdr(headers, "Subject"), text=text, attachments=atts,
            ts=datetime.fromtimestamp(int(full.get("internalDate") or 0) / 1000, timezone.utc).replace(tzinfo=None),
            is_read=outgoing or first_run or force_read or not unread,
            rfc_message_id=_hdr(headers, "Message-ID"),
        )
        counts["stored"] += int(created)

    _cfg_set(db, _ignored_key(mailbox), json.dumps(ignored))
    if first_run:
        _cfg_set(db, _init_key(mailbox), _utcnow().isoformat())
    db.commit()
    return counts


def gmail_status(db: Session) -> dict:
    out = {}
    for mb in mailboxes():
        try:
            out[mb] = json.loads(_cfg_get(db, f"inbox_gmail_status_{mb}") or "{}")
        except Exception:
            out[mb] = {}
    return out


def poll_all_mailboxes(db: Session) -> dict:
    out = {}
    for mb in mailboxes():
        try:
            out[mb] = poll_gmail(db, mb)
            status = {"ok": True, "at": _utcnow().isoformat() + "Z", "stored": out[mb].get("stored", 0)}
        except Exception as e:
            db.rollback()
            logger.warning(f"[Inbox] poll {mb} failed: {e}")
            out[mb] = {"error": str(e)}
            status = {"ok": False, "at": _utcnow().isoformat() + "Z", "error": str(e)[:300]}
        try:
            _cfg_set(db, f"inbox_gmail_status_{mb}", json.dumps(status))
            db.commit()
        except Exception:
            db.rollback()
    return out


# ─────────────────────────────────────────────────────────────────────────────
# Backfill (last N days, stored as read)
# ─────────────────────────────────────────────────────────────────────────────

BACKFILL_KEY = "inbox_backfill"


def backfill_status(db: Session) -> dict:
    try:
        return json.loads(_cfg_get(db, BACKFILL_KEY) or "{}")
    except Exception:
        return {}


def _set_backfill(db, **kw):
    cur = backfill_status(db)
    cur.update(kw)
    _cfg_set(db, BACKFILL_KEY, json.dumps(cur))
    db.commit()


def run_backfill(days: int = 90) -> dict:
    """Blocking; call from a background thread. Everything imported is marked read."""
    from database import SessionLocal
    db = SessionLocal()
    result = {"viber": 0, "email": 0}
    try:
        _set_backfill(db, state="running", started_at=_utcnow().isoformat(), error=None)
        cutoff = _utcnow() - timedelta(days=days)

        cfg = cw_config()
        if cfg:
            idx = LeadIndex(db)
            page = 1
            while page <= 50:
                r = _cw("GET", "/conversations", params={"inbox_id": cfg["inbox"], "status": "all", "page": page})
                if r.status_code != 200:
                    break
                convs = (r.json().get("data") or {}).get("payload") or []
                if not convs:
                    break
                for conv in convs:
                    last = conv.get("last_activity_at") or conv.get("timestamp")
                    if last and _parse_ts(last) < cutoff:
                        continue
                    meta_sender = ((conv.get("meta") or {}).get("sender")) or {}
                    before = None
                    for _ in range(40):
                        mr = _cw("GET", f"/conversations/{conv['id']}/messages",
                                 params={"before": before} if before else None)
                        if mr.status_code != 200:
                            break
                        msgs = mr.json().get("payload") or []
                        if not msgs:
                            break
                        for m in msgs:
                            if _parse_ts(m.get("created_at")) < cutoff:
                                continue
                            m = dict(m)
                            m["conversation"] = {"id": conv["id"], "inbox_id": conv.get("inbox_id"),
                                                 "meta": {"sender": meta_sender}}
                            m.setdefault("inbox", {"id": conv.get("inbox_id")})
                            res = ingest_chatwoot_message(db, m, idx=idx, force_read=True, fetch_missing=False)
                            result["viber"] += int(res.get("stored", False))
                        before = min(m["id"] for m in msgs)
                        if _parse_ts(min(msgs, key=lambda x: x["id"]).get("created_at")) < cutoff:
                            break
                    db.commit()
                page += 1

        for mb in mailboxes():
            try:
                counts = poll_gmail(db, mb, query=f"newer_than:{days}d", force_read=True, max_new=5000,
                                    ignore_cache=True)
                result["email"] += counts.get("stored", 0)
            except Exception as e:
                db.rollback()
                logger.warning(f"[Inbox] backfill gmail {mb} failed: {e}")
                result.setdefault("errors", []).append(f"{mb}: {e}")
        _set_backfill(db, state="done", finished_at=_utcnow().isoformat(), result=result)
    except Exception as e:
        db.rollback()
        logger.exception("[Inbox] backfill failed")
        _set_backfill(db, state="error", error=str(e))
    finally:
        db.close()
    return result


# ─────────────────────────────────────────────────────────────────────────────
# Threads, read state
# ─────────────────────────────────────────────────────────────────────────────

def thread_filter(db: Session, group: list, contacts: list = None):
    """Query for all messages of a client = those attached to any of the client's leads."""
    return db.query(InboxMessage).filter(InboxMessage.lead_id.in_(group)) if group \
        else db.query(InboxMessage).filter(false())


def group_contacts(db: Session, group: list) -> list:
    out = set()
    for ph, ph2, em in db.query(Lead.phone, Lead.phone2, Lead.email).filter(Lead.id.in_(group)).all():
        for p in (ph, ph2):
            if last10(p):
                out.add(last10(p))
        if norm_email(em):
            out.add(norm_email(em))
    return sorted(out)


def _external_mark_read(items: list):
    """items: [(channel, mailbox, conversation_ref, external_id)] — best effort, never raises."""
    convs = {i[2] for i in items if i[0] == "viber" and i[2]}
    for c in convs:
        cw_mark_seen(c)
    by_mb = defaultdict(list)
    for ch, mb, _, ext in items:
        if ch == "email":
            by_mb[mb].append(ext)
    for mb, ext_ids in by_mb.items():
        _gmail_labels(mb, ext_ids, remove=["UNREAD"])


def _external_mark_unread(items: list):
    convs = {i[2] for i in items if i[0] == "viber" and i[2]}
    for c in convs:
        cw_mark_unread(c)
    by_mb = defaultdict(list)
    for ch, mb, _, ext in items:
        if ch == "email":
            by_mb[mb].append(ext)
    for mb, ext_ids in by_mb.items():
        _gmail_labels(mb, ext_ids, add=["UNREAD"])


def _gmail_labels(mailbox, ids, add=None, remove=None):
    try:
        svc = gmail_service(mailbox)
        for i in range(0, len(ids), 1000):
            body = {"ids": ids[i:i + 1000]}
            if add:
                body["addLabelIds"] = add
            if remove:
                body["removeLabelIds"] = remove
            svc.users().messages().batchModify(userId="me", body=body).execute()
    except Exception as e:
        logger.warning(f"[Inbox] gmail batchModify failed for {mailbox}: {e}")


def mark_read(db: Session, msgs_query, user: str, sync: bool = True) -> int:
    rows = msgs_query.filter(InboxMessage.direction == "in", InboxMessage.is_read.is_(False)).all()
    items = [(r.channel, r.mailbox, r.conversation_ref, r.external_id) for r in rows]
    for r in rows:
        r.is_read, r.read_by = True, user
    db.commit()
    if sync and items:
        threading.Thread(target=_external_mark_read, args=(items,), daemon=True).start()
    return len(rows)


def mark_unread(db: Session, msgs_query, user: str, sync: bool = True) -> int:
    """Everything the client wrote after our last reply; if we replied last, their latest message."""
    rows = msgs_query.order_by(InboxMessage.ts.asc(), InboxMessage.id.asc()).all()
    last_out = max((r.ts for r in rows if r.direction == "out"), default=None)
    inbound = [r for r in rows if r.direction == "in"]
    target = [r for r in inbound if last_out is None or r.ts > last_out] or inbound[-1:]
    items = []
    for r in target:
        r.is_read, r.read_by = False, ""
        items.append((r.channel, r.mailbox, r.conversation_ref, r.external_id))
    db.commit()
    if sync and items:
        threading.Thread(target=_external_mark_unread, args=(items,), daemon=True).start()
    return len(target)


# ─────────────────────────────────────────────────────────────────────────────
# Sending
# ─────────────────────────────────────────────────────────────────────────────

def _after_reply(db: Session, lead: Lead, channel: str, text: str, user: str):
    """NEW LEAD (CALL) → WORKED (ACTIVE) after the first reply, plus the usual activity log."""
    if lead is None:
        return
    if (lead.status or "").upper() == "CALL":
        lead.status = "ACTIVE"
        lead.status_raw = "ACTIVE"
    icon = "📱 Viber" if channel == "viber" else "✉️ Email"
    snippet = (text[:80] + "…") if len(text) > 80 else text
    comments = list(lead.app_comments or [])
    comments.append({"text": f"{icon} εστάλη (Inbox): {snippet}", "author": "system",
                     "at": datetime.now(timezone.utc).replace(tzinfo=None).isoformat()})
    lead.app_comments = comments
    lead.updated_at = _utcnow()


def send_viber(db: Session, lead: Lead, text: str, user: str, contact_phone: str = None, name: str = None,
               file=None, reply_to=None) -> InboxMessage:
    """text and/or one attachment; reply_to = Chatwoot message id (used for quick reactions)."""
    text = (text or "").strip()
    if not text and not file:
        raise ValueError("Κενό μήνυμα")
    if len(text) > VIBER_MAX_CHARS:
        raise ValueError(f"Το μήνυμα Viber ξεπερνά τους {VIBER_MAX_CHARS} χαρακτήρες")
    if not cw_config():
        raise RuntimeError("Το Chatwoot δεν είναι ρυθμισμένο")
    phone = contact_phone or (lead.phone if lead else "")
    if not last10(phone):
        raise ValueError("Δεν υπάρχει τηλέφωνο")

    # Reply inside the conversation the client already has, otherwise open one
    conv = db.query(InboxMessage.conversation_ref).filter(
        InboxMessage.channel == "viber", InboxMessage.contact == last10(phone),
        InboxMessage.conversation_ref != "").order_by(InboxMessage.ts.desc()).first()
    conv_id = conv[0] if conv else None
    if not conv_id:
        contact_id = cw_find_or_create_contact((lead.name if lead else name) or "", phone)
        if not contact_id:
            raise RuntimeError("Αδυναμία δημιουργίας/εύρεσης contact στο Chatwoot")
        conv_id = cw_conversation_for_contact(contact_id)
        if not conv_id:
            raise RuntimeError("Αδυναμία δημιουργίας συνομιλίας στο Chatwoot")
    sent = cw_post_message(conv_id, text, file=file, reply_to=reply_to)
    msg_id = sent.get("id")

    row, created = store_message(
        db, channel="viber", direction="out", external_id=msg_id, lead_id=lead.id if lead else None,
        conversation_ref=conv_id, contact=last10(phone), contact_name=(lead.name if lead else name) or "",
        text=text, attachments=_attachments_of({"attachments": sent.get("attachments")}),
        ts=_utcnow(), is_read=True, sent_by=user)
    if not created:                         # the webhook copy won the race — just attribute it
        row.sent_by, row.is_read = user, True
        if lead and not row.lead_id:
            row.lead_id = lead.id
    if lead:
        db.add(ViberMessage(lead_id=lead.id, consultant=(lead.assigned_to or "").strip().upper(),
                            message=text or "[εικόνα]", success=True, error=""))
        _after_reply(db, lead, "viber", text or "[εικόνα]", user)
    db.commit()
    return row


def _thread_rows(db, group, contacts, channel="email"):
    q = thread_filter(db, group, contacts).filter(InboxMessage.channel == channel)
    return q.order_by(InboxMessage.ts.asc(), InboxMessage.id.asc()).all()


def _norm_subject(s: str) -> str:
    s = (s or "").strip()
    while True:
        n = re.sub(r"(?i)^\s*(re|απ|fwd|fw)\s*:\s*", "", s)
        if n == s:
            return s.lower()
        s = n


def send_email(db: Session, lead: Lead, text: str, user: str, subject: str = "", to: str = None,
               group: list = None, contacts: list = None) -> InboxMessage:
    text = (text or "").strip()
    if not text:
        raise ValueError("Κενό μήνυμα")
    rows = _thread_rows(db, group or [lead.id], contacts)
    last_in = next((r for r in reversed(rows) if r.direction == "in"), None)
    last_any = rows[-1] if rows else None
    own = emails_of(lead.email)
    if not to:
        # reply to the address that wrote, but only if it is the lead's own; otherwise the lead's email(s)
        if last_in and (not own or norm_email(last_in.contact) in own):
            to = last_in.contact
        else:
            to = ", ".join(own) or (last_in.contact if last_in else "")
    to = (to or "").strip()
    if not emails_of(to):
        raise ValueError("Δεν υπάρχει έγκυρο email")
    mailbox = (last_any.mailbox if last_any else "") or mailboxes()[0]
    thread_id = last_any.conversation_ref if last_any else None

    subject = (subject or "").strip()
    # A subject that differs from the thread's (apart from Re:/Fwd:) starts a NEW thread
    new_thread = bool(subject and (not last_any or _norm_subject(subject) != _norm_subject(last_any.subject)))
    if new_thread or not last_any:
        base_subject = subject or "i-Mentor Συμβουλευτική"
        last_any, thread_id, rows = None, None, []
    else:
        base_subject = last_any.subject or subject or "i-Mentor Συμβουλευτική"
        if not re.match(r"(?i)^\s*(re|απ)\s*:", base_subject):
            base_subject = f"Re: {base_subject}"

    consultant = GREEK_NAME.get((user or "").upper(), user or "")
    body = f"{text}\n\n--\n{consultant}\nΣύμβουλος — i-Mentor Consulting\n{mailbox}"

    msg = EmailMessage()
    msg["From"] = formataddr(("i-Mentor Συμβουλευτική", mailbox))
    msg["To"] = to
    msg["Subject"] = base_subject
    domain = mailbox.split("@")[-1]
    my_msgid = make_msgid(domain=domain)
    msg["Message-ID"] = my_msgid
    if last_any and last_any.rfc_message_id:
        msg["In-Reply-To"] = last_any.rfc_message_id
        refs = [r.rfc_message_id for r in rows if r.rfc_message_id][-10:]
        msg["References"] = " ".join(refs)
    msg.set_content(body)
    raw = base64.urlsafe_b64encode(msg.as_bytes()).decode()

    payload = {"raw": raw}
    if thread_id:
        payload["threadId"] = thread_id
    sent = gmail_service(mailbox).users().messages().send(userId="me", body=payload).execute()

    row, created = store_message(
        db, channel="email", direction="out", external_id=sent["id"], mailbox=mailbox, lead_id=lead.id,
        conversation_ref=sent.get("threadId", thread_id or ""), contact=emails_of(to)[0], subject=base_subject,
        text=body, ts=_utcnow(), is_read=True, sent_by=user, rfc_message_id=my_msgid)
    if not created:
        row.sent_by, row.is_read = user, True
        row.rfc_message_id = row.rfc_message_id or my_msgid
        if not row.lead_id:
            row.lead_id = lead.id
    _after_reply(db, lead, "email", text, user)
    db.commit()
    return row


def message_dict(m: InboxMessage) -> dict:
    return {
        "id": m.id, "external_id": m.external_id, "lead_id": m.lead_id, "channel": m.channel, "direction": m.direction,
        "conversation_ref": m.conversation_ref, "contact": m.contact, "contact_name": m.contact_name,
        "subject": m.subject, "text": m.text, "attachments": m.attachments or [],
        "ts": (m.ts.isoformat() + "Z") if m.ts else None, "is_read": bool(m.is_read),
        "read_by": m.read_by, "sent_by": m.sent_by, "mailbox": m.mailbox,
    }
