"""
Meta Lead Ads → Case Management CRM integration.

Public endpoints (no auth — verified by Meta signature / verify_token):
  GET  /api/meta/webhook          — Meta hub verification handshake
  POST /api/meta/webhook          — Receive lead notifications

Admin endpoints (Bearer auth, admin only):
  GET    /api/cm/meta-pages        — List configured pages
  POST   /api/cm/meta-pages        — Add a page config
  PUT    /api/cm/meta-pages/{id}   — Update a page config
  DELETE /api/cm/meta-pages/{id}   — Delete a page config
  GET    /api/cm/meta-leads-log    — Recent incoming lead log
"""
import hashlib
import hmac
import logging
import os
import time
import traceback
from datetime import datetime
from typing import Optional

import requests as _requests
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel
from sqlalchemy.orm import Session

from auth_cases import get_current_user
from database import get_db, engine
from models_cases import CMMetaPageConfig, CMMetaLeadLog, CMLead, CMUser
from routes.cm_lead_assignment import pick_consultant_from_rules
from sqlalchemy import text as _sql

log = logging.getLogger(__name__)

GRAPH_API = "https://graph.facebook.com/v19.0"

router_public = APIRouter(prefix="/api/meta", tags=["meta-leads"])
router_admin  = APIRouter(prefix="/api/cm/meta-pages", tags=["meta-leads-admin"])
router_log    = APIRouter(prefix="/api/cm/meta-leads-log", tags=["meta-leads-admin"])
router_capi   = APIRouter(prefix="/api/cm/meta-capi", tags=["meta-capi"])

# Ensure tables exist (idempotent — runs once at import time)
try:
    with engine.connect() as _c:
        _c.execute(_sql("""
            CREATE TABLE IF NOT EXISTS cm_meta_page_configs (
                id SERIAL PRIMARY KEY,
                page_id VARCHAR(50) NOT NULL,
                page_name VARCHAR(200),
                page_access_token TEXT NOT NULL,
                verify_token VARCHAR(200) NOT NULL,
                default_program VARCHAR(100),
                default_program_title VARCHAR(300),
                assigned_agent_id INTEGER REFERENCES cm_users(id),
                enabled BOOLEAN DEFAULT TRUE,
                created_at TIMESTAMP DEFAULT NOW()
            )
        """))
        _c.execute(_sql("""
            CREATE TABLE IF NOT EXISTS cm_meta_lead_logs (
                id SERIAL PRIMARY KEY,
                page_id VARCHAR(50),
                form_id VARCHAR(50),
                leadgen_id VARCHAR(50) NOT NULL UNIQUE,
                ad_name VARCHAR(300),
                campaign_name VARCHAR(300),
                raw_payload JSONB,
                field_data JSONB,
                lead_id INTEGER REFERENCES cm_leads(id),
                status VARCHAR(30),
                error TEXT,
                created_at TIMESTAMP DEFAULT NOW()
            )
        """))
        _c.execute(_sql("""
            CREATE TABLE IF NOT EXISTS cm_meta_capi_settings (
                id INTEGER PRIMARY KEY DEFAULT 1,
                pixel_id VARCHAR(50),
                capi_token TEXT,
                enabled BOOLEAN DEFAULT TRUE,
                updated_at TIMESTAMP DEFAULT NOW()
            )
        """))
        _c.execute(_sql(
            "INSERT INTO cm_meta_capi_settings (id) VALUES (1) ON CONFLICT DO NOTHING"
        ))
        _c.commit()
    print("[meta] Tables ensured.", flush=True)
except Exception as _te:
    print(f"[meta] Table ensure error: {_te}", flush=True)


# ── Field mapping ─────────────────────────────────────────────────────────────

_META_FIELD_ALIASES = {
    "full_name": "name",
    "first_name": "name",
    "last_name": "name",
    "phone_number": "phone",
    "phone": "phone",
    "email": "email",
    "work_email": "email",
    # Greek custom fields
    "ονομα": "name",
    "ονοματεπωνυμο": "name",
    "κινητο": "phone",
    "τηλεφωνο": "phone",
    "afm": "afm",
    "αφμ": "afm",
}

_PROGRAM_KEYWORDS = {
    "ΜΙΚΡΟ": "ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ",
    "ΑΝΑΚΑΙΝ": "ΑΝΑΚΑΙΝΙΖΩ",
    "ΔΥΠΑ": "ΔΥΠΑ",
    "ΟΑΕΔ": "ΔΥΠΑ",
    "LEADER": "LEADER",
    "ΕΣΠΑ": "ΕΣΠΑ",
}


def _clean_phone(p: str) -> Optional[str]:
    if not p:
        return None
    s = str(p).strip().replace(" ", "").replace("-", "").replace("(", "").replace(")", "")
    if s.startswith("+30"):
        s = s[3:]
    elif s.startswith("0030"):
        s = s[4:]
    return s or None


def _detect_program_from_text(text: str) -> Optional[str]:
    import unicodedata as _ud
    t = "".join(c for c in _ud.normalize("NFD", text or "") if _ud.category(c) != "Mn").upper()
    if "ΠΡΟΣΛΗΨ" in t and "LEADER" not in t:
        return "ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ"
    for kw, cat in _PROGRAM_KEYWORDS.items():
        if kw in t:
            return cat
    return None


def _map_lead_fields(field_data: list, ad_name: str = "", campaign_name: str = "") -> dict:
    """Convert Meta field_data list → CMLead field dict."""
    mapped: dict = {}
    for item in field_data:
        key = (item.get("name") or "").lower().strip()
        values = item.get("values") or []
        val = values[0].strip() if values else ""
        if not val:
            continue
        target = _META_FIELD_ALIASES.get(key)
        if target == "phone":
            mapped["phone"] = _clean_phone(val)
        elif target and target not in mapped:
            mapped[target] = val
        # Unknown field → append to notes
        elif not target:
            existing_notes = mapped.get("notes", "")
            label = item.get("name", key)
            mapped["notes"] = (existing_notes + f"\n{label}: {val}").strip() if existing_notes else f"{label}: {val}"

    # Detect program from ad/campaign name
    if "program" not in mapped:
        for src in [ad_name, campaign_name]:
            prog = _detect_program_from_text(src)
            if prog:
                mapped["program"] = prog
                break

    return mapped


# ── Graph API helper ──────────────────────────────────────────────────────────

def _fetch_lead(leadgen_id: str, access_token: str) -> Optional[dict]:
    """Fetch full lead data from Meta Graph API."""
    url = f"{GRAPH_API}/{leadgen_id}"
    try:
        r = _requests.get(url, params={
            "fields": "field_data,created_time,ad_name,adset_name,campaign_name,form_id",
            "access_token": access_token,
        }, timeout=15)
        if r.ok:
            return r.json()
        log.error("[meta] Graph API error for %s: %s %s", leadgen_id, r.status_code, r.text[:300])
    except Exception as exc:
        log.exception("[meta] Graph API fetch failed for %s: %s", leadgen_id, exc)
    return None


# ── Signature verification ────────────────────────────────────────────────────

def _verify_signature(body: bytes, signature_header: str, app_secret: str) -> bool:
    if not signature_header or not signature_header.startswith("sha256="):
        return False
    expected = hmac.new(app_secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature_header[7:])


# ── Public webhook endpoints ──────────────────────────────────────────────────

@router_public.get("/webhook")
def meta_webhook_verify(
    hub_mode: str = Query(None, alias="hub.mode"),
    hub_challenge: str = Query(None, alias="hub.challenge"),
    hub_verify_token: str = Query(None, alias="hub.verify_token"),
    db: Session = Depends(get_db),
):
    """Meta hub verification — responds with hub.challenge when verify_token matches."""
    if hub_mode != "subscribe":
        raise HTTPException(status_code=400, detail="Invalid hub.mode")
    # Accept if any configured page has this verify_token
    cfg = db.query(CMMetaPageConfig).filter(
        CMMetaPageConfig.verify_token == hub_verify_token,
        CMMetaPageConfig.enabled == True,
    ).first()
    if not cfg:
        log.warning("[meta] Webhook verification failed — no matching verify_token")
        raise HTTPException(status_code=403, detail="Invalid verify_token")
    log.info("[meta] Webhook verified for page %s", cfg.page_id)
    from fastapi.responses import PlainTextResponse
    return PlainTextResponse(hub_challenge or "")


@router_public.post("/webhook")
async def meta_webhook_receive(request: Request, db: Session = Depends(get_db)):
    """Receive Meta lead notifications and create CMLead records."""
    body = await request.body()
    app_secret = os.getenv("META_APP_SECRET", "")

    # Signature check (skip if app_secret not configured — warn but continue)
    sig = request.headers.get("X-Hub-Signature-256", "")
    if app_secret and not _verify_signature(body, sig, app_secret):
        log.warning("[meta] Signature verification failed — rejecting payload")
        raise HTTPException(status_code=403, detail="Invalid signature")

    try:
        payload = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON")

    if payload.get("object") != "page":
        return {"ok": True, "skipped": "not a page event"}

    created_leads = []
    for entry in payload.get("entry", []):
        page_id = str(entry.get("id", ""))
        cfg = db.query(CMMetaPageConfig).filter(
            CMMetaPageConfig.page_id == page_id,
            CMMetaPageConfig.enabled == True,
        ).first()
        if not cfg:
            log.warning("[meta] No config for page_id=%s — ignoring", page_id)
            continue

        for change in entry.get("changes", []):
            if change.get("field") != "leadgen":
                continue
            val = change.get("value", {})
            leadgen_id = str(val.get("leadgen_id", ""))
            form_id = str(val.get("form_id", ""))
            ad_name = val.get("ad_name", "") or ""
            campaign_name = val.get("campaign_name", "") or ""

            if not leadgen_id:
                continue

            # Idempotency — skip if we already processed this leadgen_id
            existing_log = db.query(CMMetaLeadLog).filter(
                CMMetaLeadLog.leadgen_id == leadgen_id
            ).first()
            if existing_log:
                log.info("[meta] leadgen_id=%s already processed — skipping", leadgen_id)
                continue

            # Fetch full lead data
            lead_data = _fetch_lead(leadgen_id, cfg.page_access_token)
            status, error, lead_id = "ok", None, None

            if not lead_data:
                status, error = "fetch_error", "Could not fetch from Graph API"
            else:
                field_data = lead_data.get("field_data", [])
                fields = _map_lead_fields(
                    field_data,
                    ad_name=ad_name or lead_data.get("ad_name", ""),
                    campaign_name=campaign_name or lead_data.get("campaign_name", ""),
                )

                # Merge with page-level defaults
                if not fields.get("program") and cfg.default_program:
                    fields["program"] = cfg.default_program
                if not fields.get("program_title") and cfg.default_program_title:
                    fields["program_title"] = cfg.default_program_title

                name = fields.get("name") or fields.get("email") or f"Meta Lead #{leadgen_id[-6:]}"
                phone = fields.get("phone")

                if name or phone:
                    # Pass canonical form as fallback so "ΤΑΜΕΙΟ ΜΙΚΡΟΠΙΣΤΩΣΕΩΝ" can match
                    # "ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ" rule, while "ΔΥΠΑ Προσλήψεων" still matches its own
                    # specific rule before falling back to the generic "ΔΥΠΑ" rule.
                    raw_program = fields.get("program")
                    canonical_program = _detect_program_from_text(raw_program) if raw_program else None
                    log.info(
                        "[meta][assign] leadgen_id=%s page=%s raw_program=%r canonical=%r default_program=%r",
                        leadgen_id, page_id, raw_program, canonical_program, cfg.default_program,
                    )
                    # Try assignment rules first; fall back to page-level default
                    auto_consultant = pick_consultant_from_rules(raw_program, db, canonical_fallback=canonical_program)
                    if auto_consultant:
                        assigned_id = auto_consultant.id
                        assigned_name_val = auto_consultant.full_name
                        auto_assigned_at_val = datetime.utcnow()
                        log.info("[meta][assign] leadgen_id=%s → rule match → %s (id=%s)", leadgen_id, assigned_name_val, assigned_id)
                    else:
                        assigned_id = cfg.assigned_agent_id
                        assigned_name_val = cfg.assigned_agent.full_name if cfg.assigned_agent else None
                        auto_assigned_at_val = None
                        log.warning("[meta][assign] leadgen_id=%s → NO rule match → fallback page agent %s (id=%s)", leadgen_id, assigned_name_val, assigned_id)

                    lead = CMLead(
                        name=name,
                        phone=phone,
                        email=fields.get("email"),
                        afm=fields.get("afm"),
                        program=fields.get("program"),
                        program_title=fields.get("program_title"),
                        notes=fields.get("notes"),
                        source="Meta Ads",
                        status="NEW LEAD",
                        assigned_agent_id=assigned_id,
                        assigned_name=assigned_name_val,
                        auto_assigned_at=auto_assigned_at_val,
                    )
                    db.add(lead)
                    db.flush()
                    lead_id = lead.id
                    log.info("[meta] Created lead id=%s for leadgen_id=%s (page=%s)", lead_id, leadgen_id, page_id)
                    created_leads.append(lead_id)
                else:
                    status, error = "no_contact", "No name or phone in lead data"

            db.add(CMMetaLeadLog(
                page_id=page_id,
                form_id=form_id,
                leadgen_id=leadgen_id,
                ad_name=ad_name,
                campaign_name=campaign_name,
                raw_payload=val,
                field_data=lead_data.get("field_data") if lead_data else None,
                lead_id=lead_id,
                status=status,
                error=error,
            ))
            db.commit()

    return {"ok": True, "leads_created": len(created_leads), "lead_ids": created_leads}


# ── Admin — page config CRUD ──────────────────────────────────────────────────

class PageConfigIn(BaseModel):
    page_id: str
    page_name: Optional[str] = None
    page_access_token: str
    verify_token: str
    default_program: Optional[str] = None
    default_program_title: Optional[str] = None
    assigned_agent_id: Optional[int] = None
    enabled: bool = True


class PageConfigUpdate(BaseModel):
    page_id: Optional[str] = None
    page_name: Optional[str] = None
    page_access_token: Optional[str] = None  # omit to keep existing token
    verify_token: Optional[str] = None
    default_program: Optional[str] = None
    default_program_title: Optional[str] = None
    assigned_agent_id: Optional[int] = None
    enabled: Optional[bool] = None


@router_admin.get("")
def list_meta_pages(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    try:
        if current_user.role != "admin":
            raise HTTPException(status_code=403)
        # Raw SQL sanity check
        raw = db.execute(__import__('sqlalchemy').text("SELECT COUNT(*) FROM cm_meta_page_configs")).scalar()
        print(f"[meta] list raw SQL ok count={raw}", flush=True)
        cfgs = db.query(CMMetaPageConfig).order_by(CMMetaPageConfig.id).all()
        return [_cfg_to_dict(c) for c in cfgs]
    except HTTPException:
        raise
    except Exception as exc:
        print(f"[meta] list_meta_pages error: {exc}", flush=True)
        print(traceback.format_exc(), flush=True)
        raise HTTPException(status_code=500, detail=str(exc))


@router_admin.post("")
def create_meta_page(
    body: PageConfigIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403)
    try:
        cfg = CMMetaPageConfig(**body.model_dump())
        db.add(cfg)
        db.commit()
        db.refresh(cfg)
        print(f"[meta] Created page config id={cfg.id} page_id={cfg.page_id}", flush=True)
        return _cfg_to_dict(cfg)
    except Exception as exc:
        db.rollback()
        print(f"[meta] create_meta_page error: {exc}", flush=True)
        print(traceback.format_exc(), flush=True)
        raise HTTPException(status_code=500, detail=str(exc))


@router_admin.put("/{cfg_id}")
def update_meta_page(
    cfg_id: int,
    body: PageConfigUpdate,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403)
    cfg = db.query(CMMetaPageConfig).filter(CMMetaPageConfig.id == cfg_id).first()
    if not cfg:
        raise HTTPException(status_code=404)
    try:
        updates = body.model_dump(exclude_unset=True)
        # Never overwrite token with None/empty — omit to keep existing
        if "page_access_token" in updates and not updates["page_access_token"]:
            del updates["page_access_token"]
        for k, v in updates.items():
            setattr(cfg, k, v)
        db.commit()
        db.refresh(cfg)
        print(f"[meta] Updated page config id={cfg.id}", flush=True)
        return _cfg_to_dict(cfg)
    except Exception as exc:
        db.rollback()
        print(f"[meta] update_meta_page error: {exc}", flush=True)
        raise HTTPException(status_code=500, detail=str(exc))


@router_admin.delete("/{cfg_id}")
def delete_meta_page(
    cfg_id: int,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403)
    cfg = db.query(CMMetaPageConfig).filter(CMMetaPageConfig.id == cfg_id).first()
    if not cfg:
        raise HTTPException(status_code=404)
    db.delete(cfg)
    db.commit()
    return {"ok": True}


@router_log.get("")
def get_meta_lead_log(
    limit: int = 50,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403)
    rows = db.query(CMMetaLeadLog).order_by(CMMetaLeadLog.id.desc()).limit(limit).all()
    return [_log_to_dict(r) for r in rows]


def _cfg_to_dict(c: CMMetaPageConfig) -> dict:
    return {
        "id": c.id,
        "page_id": c.page_id,
        "page_name": c.page_name,
        "page_access_token": "****" + (c.page_access_token or "")[-6:],
        "verify_token": c.verify_token,
        "default_program": c.default_program,
        "default_program_title": c.default_program_title,
        "assigned_agent_id": c.assigned_agent_id,
        "enabled": c.enabled,
        "created_at": c.created_at.isoformat() if c.created_at else None,
    }


def _log_to_dict(r: CMMetaLeadLog) -> dict:
    return {
        "id": r.id,
        "page_id": r.page_id,
        "form_id": r.form_id,
        "leadgen_id": r.leadgen_id,
        "ad_name": r.ad_name,
        "campaign_name": r.campaign_name,
        "lead_id": r.lead_id,
        "status": r.status,
        "error": r.error,
        "field_data": r.field_data,
        "created_at": r.created_at.isoformat() if r.created_at else None,
    }


# ── CAPI (Conversions API) settings & sender ──────────────────────────────────

class CapiSettingsIn(BaseModel):
    pixel_id: Optional[str] = None
    capi_token: Optional[str] = None
    enabled: Optional[bool] = None


def _sha256(value: str) -> str:
    return hashlib.sha256(value.strip().lower().encode()).hexdigest()


def _normalize_phone_e164(phone: str) -> Optional[str]:
    """Return phone in E.164 format without '+', e.g. 306912345678."""
    if not phone:
        return None
    digits = "".join(c for c in phone if c.isdigit())
    if digits.startswith("0030"):
        digits = digits[4:]
    elif digits.startswith("30") and len(digits) == 12:
        digits = digits[2:]
    if len(digits) == 10 and digits.startswith("6"):
        digits = "30" + digits
    return digits or None


def _get_capi_settings(db: Session) -> dict:
    row = db.execute(_sql("SELECT pixel_id, capi_token, enabled FROM cm_meta_capi_settings WHERE id=1")).fetchone()
    if not row:
        return {"pixel_id": None, "capi_token": None, "enabled": False}
    return {"pixel_id": row[0], "capi_token": row[1], "enabled": row[2]}


def send_capi_conversion(case, event_name: str, db: Session) -> bool:
    """Send a CAPI conversion event to Meta for a given case. Returns True on success."""
    try:
        cfg = _get_capi_settings(db)
        if not cfg.get("enabled") or not cfg.get("pixel_id") or not cfg.get("capi_token"):
            log.info("[capi] CAPI not configured or disabled — skipping")
            return False

        user_data: dict = {}
        if getattr(case, "email", None):
            user_data["em"] = [_sha256(case.email)]
        if getattr(case, "phone", None):
            norm = _normalize_phone_e164(case.phone)
            if norm:
                user_data["ph"] = [_sha256(norm)]
        name = getattr(case, "client_name", None) or ""
        parts = name.strip().split()
        if parts:
            user_data["fn"] = [_sha256(parts[0])]
        if len(parts) > 1:
            user_data["ln"] = [_sha256(" ".join(parts[1:]))]

        payload = {
            "data": [{
                "event_name": event_name,
                "event_time": int(time.time()),
                "action_source": "system_generated",
                "event_id": f"cm_case_{case.id}_{event_name}_{int(time.time())}",
                "user_data": user_data,
            }]
        }

        url = f"{GRAPH_API}/{cfg['pixel_id']}/events"
        r = _requests.post(url, params={"access_token": cfg["capi_token"]}, json=payload, timeout=15)
        result = r.json()
        if r.ok:
            log.info("[capi] Sent %s for case id=%s: %s", event_name, case.id, result)
            return True
        else:
            log.error("[capi] Failed %s for case id=%s: %s %s", event_name, case.id, r.status_code, result)
            return False
    except Exception as exc:
        log.exception("[capi] Exception sending %s for case id=%s: %s", event_name, getattr(case, "id", "?"), exc)
        return False


@router_capi.get("")
def get_capi_settings(
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403)
    cfg = _get_capi_settings(db)
    token = cfg.get("capi_token") or ""
    return {
        "pixel_id": cfg.get("pixel_id"),
        "capi_token": "****" + token[-6:] if token else "",
        "enabled": cfg.get("enabled", False),
    }


@router_capi.put("")
def update_capi_settings(
    body: CapiSettingsIn,
    current_user: CMUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role != "admin":
        raise HTTPException(status_code=403)
    try:
        updates = body.model_dump(exclude_unset=True)
        if not updates:
            raise HTTPException(status_code=400, detail="No fields to update")
        if "capi_token" in updates and not updates["capi_token"]:
            del updates["capi_token"]
        set_clauses = ", ".join(f"{k} = :{k}" for k in updates)
        updates["updated_at"] = datetime.utcnow()
        set_clauses += ", updated_at = :updated_at"
        db.execute(_sql(f"UPDATE cm_meta_capi_settings SET {set_clauses} WHERE id = 1"), updates)
        db.commit()
        return get_capi_settings(current_user=current_user, db=db)
    except HTTPException:
        raise
    except Exception as exc:
        db.rollback()
        print(f"[capi] update error: {exc}", flush=True)
        raise HTTPException(status_code=500, detail=str(exc))
