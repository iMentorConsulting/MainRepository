"""Unified Inbox endpoints (Viber via Chatwoot + email via Gmail). See inbox.py for the logic."""
import hmac
import os
import threading
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.orm import Session

import inbox as svc
from auth_utils import get_current_user
from database import get_db
from models import InboxMessage, Lead

router = APIRouter(prefix="/inbox", tags=["inbox"])


def _is_admin(user: str) -> bool:
    return (user or "").upper() == svc.ADMIN


def _visible_leads_subq(user: str):
    u = (user or "").upper()
    return select(Lead.id).where(
        (func.upper(func.coalesce(Lead.assigned_to, "")) == u) | (func.coalesce(Lead.assigned_to, "") == ""))


def _visible_q(db: Session, user: str):
    q = db.query(InboxMessage).filter(InboxMessage.lead_id.isnot(None))   # messages without a lead are never shown
    if not _is_admin(user):
        q = q.filter(InboxMessage.lead_id.in_(_visible_leads_subq(user)))
    return q


def _check_lead_visible(lead: Lead, user: str):
    if _is_admin(user):
        return
    a = (lead.assigned_to or "").strip().upper()
    if a and a != (user or "").upper():
        raise HTTPException(status_code=403, detail="Το lead ανήκει σε άλλον σύμβουλο")


def _lead_brief(l: Lead) -> dict:
    return {"id": l.id, "name": l.name or "", "phone": l.phone or "", "phone2": l.phone2 or "", "email": l.email or "",
            "service_type": l.service_type or "", "status": l.status or "", "assigned_to": l.assigned_to or "",
            "date": l.date or ""}


def _webhook_secret() -> str:
    # tolerate spaces / wrapping quotes that sometimes get pasted into Railway variables
    return os.getenv("CHATWOOT_WEBHOOK_SECRET", "").strip().strip("\"'").strip()


# ── Chatwoot webhook (public; protected by the secret in the path) ───────────────────

@router.post("/webhook/chatwoot/{secret}")
async def chatwoot_webhook(secret: str, request: Request, db: Session = Depends(get_db)):
    expected = _webhook_secret()
    if not expected:
        svc.logger.warning("[Inbox] webhook called but CHATWOOT_WEBHOOK_SECRET is not set on this service")
        raise HTTPException(status_code=404, detail="Not found")
    if not hmac.compare_digest(secret, expected):
        svc.logger.warning("[Inbox] webhook called with a WRONG secret")
        raise HTTPException(status_code=404, detail="Not found")
    try:
        payload = await request.json()
    except Exception:
        return {"ok": True, "ignored": "bad json"}
    if payload.get("event") != "message_created":
        svc.logger.info(f"[Inbox] webhook event ignored: {payload.get('event')}")
        return {"ok": True, "ignored": payload.get("event")}
    try:
        res = svc.ingest_chatwoot_message(db, payload)
        db.commit()
        svc.logger.info(f"[Inbox] webhook message id={payload.get('id')} type={payload.get('message_type')} "
                        f"inbox={(payload.get('inbox') or {}).get('id')} → {res}")
        return {"ok": True, **res}
    except Exception as e:
        db.rollback()
        svc.logger.warning(f"[Inbox] webhook failed: {e}")
        # 200 anyway: Chatwoot would retry forever; the backfill/poller path can repair gaps
        return {"ok": False, "error": str(e)[:200]}


# ── Summary (polled every ~12 s) ───────────────────────────────────────────────────────

def _snippet(m, n=110) -> str:
    t = (m.text or "").strip().replace("\n", " ")
    if not t and m.subject:
        t = m.subject
    if not t and (m.attachments or []):
        t = "📎 Συνημμένο"
    return t[:n] + ("…" if len(t) > n else "")


@router.get("/summary")
def summary(after_id: Optional[int] = None, user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    unread_q = _visible_q(db, user).filter(InboxMessage.direction == "in", InboxMessage.is_read.is_(False))
    total = unread_q.count()
    per_lead_rows = unread_q.with_entities(InboxMessage.lead_id, func.count(InboxMessage.id)).group_by(
        InboxMessage.lead_id).all()
    unread_by_lead = {str(lid): n for lid, n in per_lead_rows if lid}

    unread_by_client = {}
    if unread_by_lead:
        idx = svc.cached_index(db)
        candidates = set()
        for lid_s in unread_by_lead:
            candidates.update(idx.group_of(int(lid_s)))
        for m in candidates:
            n = sum(unread_by_lead.get(str(g), 0) for g in idx.group_of(m))
            if n:
                unread_by_client[str(m)] = n

    new_q = unread_q
    if after_id is not None:
        new_q = new_q.filter(InboxMessage.id > after_id)
    latest = new_q.order_by(InboxMessage.id.desc()).limit(8).all()
    max_id = db.query(func.max(InboxMessage.id)).scalar() or 0
    leads = {l.id: l for l in db.query(Lead).filter(Lead.id.in_([m.lead_id for m in latest if m.lead_id])).all()} \
        if latest else {}
    idx = svc.cached_index(db) if latest else None
    items = []
    for m in reversed(latest):
        l = leads.get(m.lead_id)
        items.append({
            "id": m.id, "lead_id": m.lead_id, "channel": m.channel, "ts": m.ts.isoformat() + "Z" if m.ts else None,
            "name": (l.name if l else "") or m.contact_name or m.contact, "program": (l.service_type if l else "") or "",
            "snippet": _snippet(m), "contact": m.contact,
            "client_lead_ids": idx.group_of(m.lead_id) if m.lead_id else [],
        })
    return {"unread_total": total, "unread_by_lead": unread_by_lead,
            "unread_by_client": unread_by_client, "latest": items, "max_id": max_id}


# ── Conversations list ──────────────────────────────────────────────────────────────────

@router.get("/conversations")
def conversations(filter: str = "all", q: str = "", user: str = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    base = _visible_q(db, user)
    cols = (InboxMessage.id, InboxMessage.lead_id, InboxMessage.channel, InboxMessage.direction, InboxMessage.ts,
            InboxMessage.is_read, InboxMessage.contact, InboxMessage.contact_name, InboxMessage.subject,
            func.substr(InboxMessage.text, 1, 200).label("text"))
    rows = base.with_entities(*cols).order_by(InboxMessage.ts.desc(), InboxMessage.id.desc()).limit(20000).all()
    idx = svc.cached_index(db)

    groups = {}
    for r in rows:
        if r.lead_id:
            members = idx.group_of(r.lead_id)
            key = ("g", members[0])
        else:
            members, key = [], ("c", r.contact)
        g = groups.get(key)
        if g is None:
            g = groups[key] = {"key": key, "members": members, "last": r, "unread": 0, "channels": set(),
                               "count": 0, "lead_with_latest": r.lead_id, "by_ch": {}}
        g["count"] += 1
        g["channels"].add(r.channel)
        ch = g["by_ch"].setdefault(r.channel, {"last": r, "unread": 0, "count": 0})   # rows come newest first
        ch["count"] += 1
        if r.direction == "in" and not r.is_read:
            g["unread"] += 1
            ch["unread"] += 1

    # search
    if q.strip():
        term = f"%{q.strip()}%"
        lead_ids = {i for (i,) in db.query(Lead.id).filter(
            Lead.name.ilike(term) | Lead.phone.ilike(term) | Lead.phone2.ilike(term) | Lead.email.ilike(term))}
        text_hits = base.filter(InboxMessage.text.ilike(term) | InboxMessage.subject.ilike(term)
                                | InboxMessage.contact.ilike(term) | InboxMessage.contact_name.ilike(term))
        hit_leads = {i for (i,) in text_hits.with_entities(InboxMessage.lead_id).distinct() if i}
        hit_contacts = {c for (c,) in text_hits.filter(InboxMessage.lead_id.is_(None))
                        .with_entities(InboxMessage.contact).distinct()}
        wanted = lead_ids | hit_leads
        groups = {k: g for k, g in groups.items()
                  if (k[0] == "g" and wanted & set(g["members"])) or (k[0] == "c" and k[1] in hit_contacts)}

    lead_ids_needed = {g["lead_with_latest"] for g in groups.values() if g["lead_with_latest"]}
    leads = {l.id: l for l in db.query(Lead).filter(Lead.id.in_(lead_ids_needed)).all()} if lead_ids_needed else {}

    out = []
    for g in groups.values():
        last = g["last"]
        is_no_lead = g["key"][0] == "c"
        if filter == "unread" and not g["unread"]:
            continue
        if filter in ("viber", "email") and filter not in g["channels"]:
            continue
        if is_no_lead:
            continue
        l = leads.get(g["lead_with_latest"])
        if filter in ("viber", "email"):          # show that channel's own last message / unread / time
            chd = g["by_ch"][filter]
            last, unread_n, count_n = chd["last"], chd["unread"], chd["count"]
        else:
            last, unread_n, count_n = g["last"], g["unread"], g["count"]
        out.append({
            "key": f"{g['key'][0]}:{g['key'][1]}", "lead_id": l.id if l else None, "contact": last.contact,
            "no_lead": is_no_lead, "name": (l.name if l else "") or last.contact_name or last.contact,
            "phone": l.phone if l else "", "email": l.email if l else "", "program": (l.service_type if l else ""),
            "status": l.status if l else "", "assigned_to": l.assigned_to if l else "",
            "unread": unread_n, "count": count_n, "channels": sorted(g["channels"]),
            "by_channel": {ch: {"count": d["count"], "unread": d["unread"]} for ch, d in g["by_ch"].items()},
            "last_ts": last.ts.isoformat() + "Z" if last.ts else None, "last_channel": last.channel,
            "last_direction": last.direction, "last_snippet": _snippet(last, 90),
            "lead_count": len(g["members"]), "lead_ids": g["members"],
        })
    out.sort(key=lambda c: (0 if c["unread"] else 1, -(datetime.fromisoformat(c["last_ts"][:-1]).timestamp()
                                                         if c["last_ts"] else 0)))
    return out[:300]


# ── Thread ──────────────────────────────────────────────────────────────────────────────

def _resolve(db: Session, user: str, lead_id: Optional[int], contact: Optional[str]):
    """-> (lead|None, group_ids, messages_query)"""
    if lead_id:
        lead = db.get(Lead, lead_id)
        if not lead:
            raise HTTPException(status_code=404, detail="Lead not found")
        _check_lead_visible(lead, user)
        group = svc.LeadIndex(db).group_of(lead_id)
        return lead, group, svc.thread_filter(db, group, svc.group_contacts(db, group))
    raise HTTPException(status_code=422, detail="lead_id απαιτείται")


@router.get("/thread")
def thread(lead_id: Optional[int] = None, contact: Optional[str] = None, limit: int = 500,
           user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    lead, group, q = _resolve(db, user, lead_id, contact)
    msgs = q.order_by(InboxMessage.ts.desc(), InboxMessage.id.desc()).limit(min(limit, 2000)).all()[::-1]
    unread = sum(1 for m in msgs if m.direction == "in" and not m.is_read)
    last_in = next((m for m in reversed(msgs) if m.direction == "in"), None)
    idx = svc.LeadIndex(db)
    leads = []
    for l in (db.query(Lead).filter(Lead.id.in_(group)).order_by(Lead.id.desc()).all() if group else []):
        b = _lead_brief(l)
        b["via"] = [] if l.id == lead_id else (idx.shared_with(lead_id, l.id) or ["μέσω άλλου lead"])
        leads.append(b)
    return {
        "lead": _lead_brief(lead) if lead else None, "leads": leads,
        "client": {"name": (lead.name if lead else (msgs[-1].contact_name if msgs else "")) or contact or "",
                   "phone": lead.phone if lead else (contact or ""), "phone2": lead.phone2 if lead else "",
                   "email": lead.email if lead else ""},
        "messages": [svc.message_dict(m) for m in msgs], "unread": unread,
        "default_channel": (last_in.channel if last_in else ("email" if lead and lead.email and not lead.phone else "viber")),
    }


class ThreadRef(BaseModel):
    lead_id: Optional[int] = None
    contact: Optional[str] = None


@router.post("/read")
def mark_thread_read(ref: ThreadRef, user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    _, _, q = _resolve(db, user, ref.lead_id, ref.contact)
    return {"ok": True, "marked": svc.mark_read(db, q, user)}


@router.post("/unread")
def mark_thread_unread(ref: ThreadRef, user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    _, _, q = _resolve(db, user, ref.lead_id, ref.contact)
    return {"ok": True, "marked": svc.mark_unread(db, q, user)}


class SendBody(BaseModel):
    lead_id: Optional[int] = None
    contact: Optional[str] = None
    channel: str
    text: str
    subject: Optional[str] = ""
    to: Optional[str] = None
    reply_to: Optional[str] = None      # external id of the message a quick reaction answers


@router.post("/send")
def send(body: SendBody, user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    lead, group, q = _resolve(db, user, body.lead_id, body.contact)
    try:
        if body.channel == "viber":
            row = svc.send_viber(db, lead, body.text, user, contact_phone=None if lead else body.contact,
                                 reply_to=body.reply_to)
        elif body.channel == "email":
            if not lead:
                raise ValueError("Το email απαιτεί lead")
            row = svc.send_email(db, lead, body.text, user, subject=body.subject or "", to=(body.to or "").strip() or None, group=group,
                                 contacts=svc.group_contacts(db, group))
        else:
            raise ValueError("Άγνωστο κανάλι")
    except ValueError as e:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=502, detail=f"{'Viber' if body.channel == 'viber' else 'Email'}: {e}")
    # Replying means the conversation has been handled
    svc.mark_read(db, q, user)
    return {"ok": True, "message": svc.message_dict(row)}


MAX_MEDIA_BYTES = 10 * 1024 * 1024
ALLOWED_MEDIA = {"image/jpeg", "image/png", "image/gif", "image/webp"}


@router.post("/send-media")
async def send_media(lead_id: int = Form(...), text: str = Form(""), file: UploadFile = File(...),
                     user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    """Send one image over Viber (optional caption in `text`)."""
    lead, group, q = _resolve(db, user, lead_id, None)
    mime = (file.content_type or "").lower()
    if mime not in ALLOWED_MEDIA:
        raise HTTPException(status_code=400, detail="Επιτρέπονται μόνο εικόνες (JPG, PNG, GIF, WEBP)")
    data = await file.read()
    if len(data) > MAX_MEDIA_BYTES:
        raise HTTPException(status_code=400, detail="Η εικόνα ξεπερνά τα 10 MB")
    try:
        row = svc.send_viber(db, lead, text, user, file=(file.filename or "image", data, mime))
    except ValueError as e:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=502, detail=f"Viber: {e}")
    svc.mark_read(db, q, user)
    return {"ok": True, "message": svc.message_dict(row)}


@router.get("/client-leads/{lead_id}")
def client_leads(lead_id: int, user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    return {"ids": svc.LeadIndex(db).group_of(lead_id)}


# ── Status / backfill / diagnostics ─────────────────────────────────────────────────────

@router.get("/status")
def status(user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    return {
        "chatwoot_configured": bool(svc.cw_config()),
        "webhook_secret_set": bool(_webhook_secret()),
        "webhook_secret_length": len(_webhook_secret()),
        "gmail_configured": bool(os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON", "").strip()),
        "mailboxes": svc.mailboxes(),
        "gmail": svc.gmail_status(db),
        "backfill": svc.backfill_status(db),
        "message_count": db.query(func.count(InboxMessage.id)).scalar() or 0,
    }


@router.post("/backfill")
def backfill(force: bool = False, user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    st = svc.backfill_status(db)
    if st.get("state") == "running" and not force:
        return {"ok": True, "state": "running"}
    if st.get("state") == "done" and not force:
        return {"ok": True, "state": "done"}
    svc._set_backfill(db, state="running", started_at=svc._utcnow().isoformat(), error=None)
    threading.Thread(target=svc.run_backfill, daemon=True).start()
    return {"ok": True, "state": "running"}


@router.post("/poll-now")
def poll_now(user: str = Depends(get_current_user), db: Session = Depends(get_db)):
    if not _is_admin(user):
        raise HTTPException(status_code=403, detail="Μόνο ο διαχειριστής")
    return svc.poll_all_mailboxes(db)
