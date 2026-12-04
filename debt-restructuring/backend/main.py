from fastapi import FastAPI, HTTPException, Depends
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text
import os
from dotenv import load_dotenv

from database import engine, Base
from models import Case, AppConfig, Lead, IrisPayment, ThemisSession, FinancePayment
from routers import cases, statistics, public, config, leads, auth, external, payments, notifications, themis, analytics, finance, accountants, inbox as inbox_router, calls as calls_router
from routers import finance_intake as finance_intake_router
from auth_utils import get_current_user, require_admin

load_dotenv()

import logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

app = FastAPI(title="Debt Restructuring API", version="1.0.0")

@app.on_event("startup")
async def startup_event():
    iris_enabled = os.getenv("ENABLE_IRIS_PAYMENTS", "false").lower() == "true"
    logger.info(f"[STARTUP] ENABLE_IRIS_PAYMENTS={os.getenv('ENABLE_IRIS_PAYMENTS', 'NOT SET')} → iris_enabled={iris_enabled}")
    if iris_enabled:
        username = os.getenv("DIAS_IRIS_USERNAME", "")
        password = os.getenv("DIAS_IRIS_PASSWORD", "")
        init_url = os.getenv("DIAS_IRIS_INITIATION_URL", "")
        result_url = os.getenv("DIAS_IRIS_RESULT_URL", "")
        return_url = os.getenv("DIAS_IRIS_RETURN_URL", "")

        has_all = all([username, password, init_url, return_url])
        logger.info(f"[STARTUP] IRIS Config complete: {has_all}")
        if init_url:
            logger.info(f"[STARTUP] IRIS Initiation URL: {init_url}")
        if result_url:
            logger.info(f"[STARTUP] IRIS Result URL: {result_url}")
        if return_url:
            logger.info(f"[STARTUP] IRIS Return URL: {return_url}")
        if not has_all:
            logger.error("[STARTUP] IRIS incomplete config - missing: " +
                        ", ".join(k for k, v in {
                            "username": username,
                            "password": password,
                            "initiation_url": init_url,
                            "return_url": return_url,
                        }.items() if not v))
    else:
        logger.warning("[STARTUP] IRIS Payments disabled (ENABLE_IRIS_PAYMENTS != true)")

FRONTEND_URL = os.getenv("FRONTEND_URL", "http://localhost:5174")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)

# Create tables
Base.metadata.create_all(bind=engine)

# Safe migration: add columns if missing
def run_migrations():
    with engine.connect() as conn:
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN submitted_at DATETIME"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN completed_at DATETIME"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN client_vat VARCHAR"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN portal_active INTEGER DEFAULT 1"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN contact_stage VARCHAR DEFAULT 'Νέα Ανάλυση'"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN last_contacted_at DATETIME"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN reminder_count INTEGER DEFAULT 0"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN commercial_offer TEXT DEFAULT '{}'"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN portal_visit_count INTEGER DEFAULT 0"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN portal_visits TEXT DEFAULT '[]'"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE cases ADD COLUMN stage_changed_at DATETIME"))
            conn.commit()
        except Exception:
            pass
        for col_ddl in [
            "ALTER TABLE cases ADD COLUMN external_source VARCHAR",
            "ALTER TABLE cases ADD COLUMN external_ref VARCHAR",
            "ALTER TABLE cases ADD COLUMN external_status VARCHAR",
            "ALTER TABLE cases ADD COLUMN external_accepted BOOLEAN DEFAULT 1",
            "ALTER TABLE cases ADD COLUMN external_data TEXT DEFAULT '{}'",
        ]:
            try:
                conn.execute(text(col_ddl))
                conn.commit()
            except Exception:
                pass

        try:
            conn.execute(text("ALTER TABLE finance_payments ADD COLUMN paid_to VARCHAR DEFAULT 'IMENTOR'"))
            conn.commit()
        except Exception:
            pass

        for col_ddl in [
            "ALTER TABLE cases ADD COLUMN service_type VARCHAR DEFAULT 'ΕΞΩΔΙΚΑΣΤΙΚΟΣ'",
            "ALTER TABLE cases ADD COLUMN bankruptcy TEXT DEFAULT '{}'",
        ]:
            try:
                conn.execute(text(col_ddl))
                conn.commit()
            except Exception:
                pass

        # Leads table columns (safe adds for existing deployments)
        for col_ddl in [
            "ALTER TABLE leads ADD COLUMN app_comments TEXT DEFAULT '[]'",
            "ALTER TABLE leads ADD COLUMN app_next_call DATETIME",
            "ALTER TABLE leads ADD COLUMN linked_case_id INTEGER",
            "ALTER TABLE leads ADD COLUMN status_raw VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN month_sheet VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN platform_result VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN extra_fields TEXT DEFAULT '{}'",
            "ALTER TABLE leads ADD COLUMN taxisnet_username VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN taxisnet_password VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN spouse_name VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN taxisnet_username_2 VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN taxisnet_password_2 VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN phone2 VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN themis_token VARCHAR",
            "ALTER TABLE leads ADD COLUMN first_name VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN last_name VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN capi_event_id VARCHAR DEFAULT ''",
            "ALTER TABLE leads ADD COLUMN capi_sent_at DATETIME",
            "ALTER TABLE leads ADD COLUMN capi_error TEXT DEFAULT ''",
        ]:
            try:
                conn.execute(text(col_ddl))
                conn.commit()
            except Exception:
                pass

        # Finance payments table (safe add for existing deployments)
        try:
            conn.execute(text("""
                CREATE TABLE IF NOT EXISTS finance_payments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    case_id INTEGER NOT NULL,
                    external_id VARCHAR UNIQUE NOT NULL,
                    finance_id INTEGER,
                    payment_type VARCHAR DEFAULT '',
                    invoice_type VARCHAR DEFAULT '',
                    amount_collected REAL DEFAULT 0.0,
                    vat_amount REAL DEFAULT 0.0,
                    sale_date VARCHAR DEFAULT '',
                    description VARCHAR DEFAULT '',
                    targeting_category VARCHAR DEFAULT '',
                    source_referral VARCHAR DEFAULT '',
                    work_status VARCHAR DEFAULT '',
                    address VARCHAR DEFAULT '',
                    city VARCHAR DEFAULT '',
                    sent_by VARCHAR DEFAULT '',
                    is_duplicate INTEGER DEFAULT 0,
                    error TEXT DEFAULT '',
                    sent_at DATETIME
                )
            """))
            conn.commit()
        except Exception:
            pass

        # finance_payments: add columns added after initial deploy
        for col_ddl in [
            "ALTER TABLE finance_payments ADD COLUMN service_type VARCHAR DEFAULT 'ΕΞΩΔΙΚΑΣΤΙΚΟΣ'",
            "ALTER TABLE finance_payments ADD COLUMN deal_application_fee REAL DEFAULT 0.0",
            "ALTER TABLE finance_payments ADD COLUMN deal_success_fee REAL DEFAULT 0.0",
        ]:
            try:
                conn.execute(text(col_ddl))
                conn.commit()
            except Exception:
                pass

        # Θέμις token-usage tracking (for cost accounting on the conversations list)
        for col_ddl in [
            "ALTER TABLE themis_sessions ADD COLUMN input_tokens INTEGER DEFAULT 0",
            "ALTER TABLE themis_sessions ADD COLUMN output_tokens INTEGER DEFAULT 0",
            "ALTER TABLE themis_sessions ADD COLUMN cache_creation_tokens INTEGER DEFAULT 0",
            "ALTER TABLE themis_sessions ADD COLUMN cache_read_tokens INTEGER DEFAULT 0",
        ]:
            try:
                conn.execute(text(col_ddl))
                conn.commit()
            except Exception:
                pass

        # Incoming-call lookup: normalised phone columns (+ indexes); values are backfilled below
        for col_ddl in [
            "ALTER TABLE leads ADD COLUMN phone10 VARCHAR",
            "ALTER TABLE leads ADD COLUMN phone2_10 VARCHAR",
            "ALTER TABLE cases ADD COLUMN client_phone10 VARCHAR",
            "CREATE INDEX IF NOT EXISTS ix_leads_phone10 ON leads (phone10)",
            "CREATE INDEX IF NOT EXISTS ix_leads_phone2_10 ON leads (phone2_10)",
            "CREATE INDEX IF NOT EXISTS ix_cases_client_phone10 ON cases (client_phone10)",
        ]:
            try:
                conn.execute(text(col_ddl))
                conn.commit()
            except Exception:
                pass

        # Unified Inbox
        for col_ddl in ["ALTER TABLE leads ADD COLUMN last_inbound_at DATETIME"]:
            try:
                conn.execute(text(col_ddl))
                conn.commit()
            except Exception:
                pass

        # Normalize all existing Lead.status values to the 5 canonical,
        # uppercase groups (CALL/HOT/ACTIVE/DEAL/CANCEL) — older rows may
        # hold lowercase or otherwise inconsistent values. Idempotent, safe
        # to run on every startup.
        try:
            conn.execute(text("UPDATE leads SET status = UPPER(status) WHERE status <> UPPER(status)"))
            conn.execute(text("UPDATE leads SET status = 'CANCEL' WHERE UPPER(status) IN ('CANCELLED', 'CANCELED')"))
            conn.commit()
        except Exception:
            pass

run_migrations()


def backfill_themis_tokens():
    """Generate themis_token for leads that pre-date this column."""
    import secrets as _secrets
    with engine.connect() as conn:
        try:
            rows = conn.execute(text("SELECT id FROM leads WHERE themis_token IS NULL")).fetchall()
        except Exception:
            return
        for (lead_id,) in rows:
            conn.execute(
                text("UPDATE leads SET themis_token = :t WHERE id = :id"),
                {"t": _secrets.token_urlsafe(24), "id": lead_id},
            )
        conn.commit()


backfill_themis_tokens()


def backfill_unicode_comments():
    """One-time fixup: older rows stored Lead.app_comments with \\uXXXX-escaped
    Greek text (json.dumps default), which silently broke ILIKE comment search.
    Re-encode any row still affected with ensure_ascii=False."""
    import json as _json
    with engine.connect() as conn:
        try:
            rows = conn.execute(text("SELECT id, app_comments FROM leads WHERE app_comments LIKE '%\\u%'")).fetchall()
        except Exception:
            return
        for lead_id, raw in rows:
            if not raw:
                continue
            try:
                data = _json.loads(raw)
            except Exception:
                continue
            fixed = _json.dumps(data, ensure_ascii=False)
            conn.execute(text("UPDATE leads SET app_comments = :v WHERE id = :id"), {"v": fixed, "id": lead_id})
        conn.commit()


backfill_unicode_comments()


def backfill_phone10():
    """Fill phone10 / phone2_10 / client_phone10 for rows that pre-date the columns (idempotent, batched)."""
    from models import phone_last10
    jobs = [("leads", "phone", "phone10", "phone2", "phone2_10"), ("cases", "client_phone", "client_phone10", None, None)]
    with engine.connect() as conn:
        for table, src, dst, src2, dst2 in jobs:
            try:
                cols = f"id, {src}" + (f", {src2}" if src2 else "")
                while True:
                    rows = conn.execute(text(f"SELECT {cols} FROM {table} WHERE {dst} IS NULL LIMIT 2000")).fetchall()
                    if not rows:
                        break
                    for r in rows:
                        sets = f"{dst} = :a" + (f", {dst2} = :b" if dst2 else "")
                        params = {"id": r[0], "a": phone_last10(r[1])}
                        if dst2:
                            params["b"] = phone_last10(r[2])
                        conn.execute(text(f"UPDATE {table} SET {sets} WHERE id = :id"), params)
                    conn.commit()
            except Exception as e:
                logger.warning(f"[phone10 backfill] {table}: {e}")
                conn.rollback()


backfill_phone10()

app.include_router(auth.router)
app.include_router(cases.router)
app.include_router(statistics.router)
app.include_router(public.router)
app.include_router(config.router)
app.include_router(leads.router)
app.include_router(external.router)
app.include_router(payments.router)
app.include_router(notifications.router)
app.include_router(themis.router)
app.include_router(analytics.router)
app.include_router(finance.router)
app.include_router(finance.api_router)
app.include_router(accountants.router)
app.include_router(inbox_router.router)
app.include_router(calls_router.router)
app.include_router(calls_router.router, prefix="/api")   # same endpoints under /api/calls (if the portal proxies /api)
app.include_router(finance_intake_router.router)


# ── Daily scheduler: sync then backup at 18:00 Athens (15:00 UTC) ────────────
def _run_backup_safe():
    try:
        from backup import run_backup
        result = run_backup()
        drive_ok = "Drive ✓" if result.get("drive_verified") else f"Drive ✗ {result.get('drive_error','')}"
        local_ok = "Local ✓" if result.get("local_backup") else f"Local ✗ {result.get('local_error','')}"
        print(f"[Backup] {'OK' if result.get('ok') else 'PROBLEM'} — {result.get('filename')} "
              f"({result.get('case_count')} cases, {result.get('lead_count')} leads, {result.get('size_bytes')} bytes) {local_ok} {drive_ok}")
    except Exception as e:
        print(f"[Backup] FAILED — {e}")


def _run_inbox_poll_safe():
    """Every 60 s: pull recent Gmail mail of the configured mailboxes into the unified Inbox."""
    if not os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON", "").strip():
        return
    try:
        from database import SessionLocal
        import inbox as _inbox
        db = SessionLocal()
        try:
            res = _inbox.poll_all_mailboxes(db)
            stored = sum(v.get("stored", 0) for v in res.values() if isinstance(v, dict))
            if stored:
                print(f"[Inbox] Gmail poll stored {stored} message(s): {res}")
        finally:
            db.close()
    except Exception as e:
        print(f"[Inbox] Gmail poll FAILED — {e}")


def _run_backup_freshness_safe():
    try:
        from backup import check_backup_freshness
        r = check_backup_freshness()
        print(f"[BackupWatchdog] stale={r['stale']} age_hours={r['age_hours']}")
    except Exception as e:
        print(f"[BackupWatchdog] FAILED — {e}")


def _run_restore_drill_safe():
    try:
        from backup import run_restore_drill
        r = run_restore_drill()
        print(f"[RestoreDrill] ok={r.get('ok')} {r.get('file') or r.get('error')}")
    except Exception as e:
        print(f"[RestoreDrill] FAILED — {e}")

def _run_leads_sync_safe():
    try:
        from sheets_sync import sync_leads
        from database import SessionLocal
        db = SessionLocal()
        try:
            result = sync_leads(db)
            print(f"[LeadsSync] OK — {result['inserted']} inserted, skipped {result['skipped']}")
        finally:
            db.close()
    except Exception as e:
        print(f"[LeadsSync] FAILED — {e}")

def _run_daily_reminders_safe():
    try:
        from routers.notifications import run_daily_reminder_summary
        result = run_daily_reminder_summary()
        print(f"[Reminders] OK — {result['created']} notification(s) created — {result['per_employee']}")
    except Exception as e:
        print(f"[Reminders] FAILED — {e}")

from apscheduler.schedulers.background import BackgroundScheduler
_scheduler = BackgroundScheduler()
def _run_sync_health_check_safe():
    """Periodic health check: verify all Google Sheet rows are in DB"""
    try:
        from sync_monitoring import check_sync_health
        ok = check_sync_health()
        if not ok:
            print("[SyncHealthCheck] ⚠️  Issues detected - check logs")
    except Exception as e:
        print(f"[SyncHealthCheck] FAILED — {e}")


def _run_full_leads_sync_safe():
    """Weekly full reconciliation sync to catch any missing rows"""
    try:
        from sheets_sync import sync_leads
        from database import SessionLocal
        db = SessionLocal()
        try:
            result = sync_leads(db, full=True)
            inserted = result.get('inserted', 0)
            if inserted > 0:
                print(f"[FullSyncReconciliation] OK — {inserted} missing rows re-synced")
            else:
                print(f"[FullSyncReconciliation] OK — no missing rows found")
        finally:
            db.close()
    except Exception as e:
        print(f"[FullSyncReconciliation] FAILED — {e}")


def _run_morning_leads_report_safe():
    """Daily 09:00 Athens: send Viber to admin with yesterday's new leads."""
    try:
        from datetime import datetime, timedelta, timezone
        from zoneinfo import ZoneInfo
        from database import SessionLocal
        from models import Lead

        # "Yesterday" in Athens time, converted to naive UTC (Lead.created_at is stored as utcnow)
        athens = ZoneInfo("Europe/Athens")
        yesterday = datetime.now(athens).date() - timedelta(days=1)
        start_local = datetime.combine(yesterday, datetime.min.time(), tzinfo=athens)
        end_local = start_local + timedelta(days=1)
        yest_start = start_local.astimezone(timezone.utc).replace(tzinfo=None)
        yest_end = end_local.astimezone(timezone.utc).replace(tzinfo=None)

        db = SessionLocal()
        try:
            leads = db.query(Lead).filter(
                Lead.created_at >= yest_start,
                Lead.created_at < yest_end,
            ).order_by(Lead.created_at).all()
            assigned = [l.assigned_to for l in leads]
        finally:
            db.close()

        count = len(assigned)
        yest_label = yesterday.strftime("%d/%m/%Y")

        if count == 0:
            msg = f"📋 *Ημερήσια Αναφορά Leads — {yest_label}*\n\nΔεν υπήρξαν νέα leads χθες."
        else:
            from collections import Counter
            per_agent = Counter(a or "Αδιάθετα" for a in assigned)
            lines = [f"📋 *Ημερήσια Αναφορά Leads — {yest_label}*", "", f"Σύνολο: *{count}*", ""]
            for agent, n in sorted(per_agent.items()):
                lines.append(f"• {agent}: {n}")
            msg = "\n".join(lines)

        # Reuse the shared Chatwoot sender (contact search variants, conversation reuse, retries)
        from routers.cases import _chatwoot_send_with_retry
        ok, err = _chatwoot_send_with_retry("Χάρης (Admin)", "+306952101541", msg)
        if ok:
            print(f"[MorningReport] Sent Viber to admin — {count} leads from {yest_label}")
        else:
            print(f"[MorningReport] FAILED to send Viber — {err}")
        return {"ok": ok, "error": err, "count": count, "date": yest_label}
    except Exception as e:
        print(f"[MorningReport] FAILED — {e}")
        return {"ok": False, "error": str(e)}


_scheduler.add_job(_run_inbox_poll_safe,              "interval", seconds=60, max_instances=1, coalesce=True, misfire_grace_time=30)  # unified Inbox: Gmail every 60 s
_scheduler.add_job(_run_leads_sync_safe,              "cron", hour=8, minute=45, timezone="Europe/Athens")  # Daily 08:45 Athens
_scheduler.add_job(_run_full_leads_sync_safe,         "cron", day_of_week="sun", hour=3, minute=0, timezone="Europe/Athens")  # Weekly Sunday 3am
_scheduler.add_job(_run_sync_health_check_safe,       "cron", hour=9, minute=0, timezone="Europe/Athens")  # Daily 09:00 Athens
_scheduler.add_job(_run_daily_reminders_safe,         "cron", hour=5, minute=0)    # 05:00 UTC = 08:00 Athens
_scheduler.add_job(_run_backup_safe,                  "cron", hour=15, minute=0, misfire_grace_time=3600, coalesce=True)   # 15:00 UTC = 18:00 Athens
_scheduler.add_job(_run_backup_freshness_safe,        "cron", hour=10, minute=0, timezone="Europe/Athens", misfire_grace_time=3600, coalesce=True)  # alert if no fresh Drive backup
_scheduler.add_job(_run_restore_drill_safe,           "cron", day_of_week="sun", hour=4, minute=0, timezone="Europe/Athens", misfire_grace_time=7200, coalesce=True)  # weekly proof that a restore works
_scheduler.add_job(_run_morning_leads_report_safe,    "cron", hour=9, minute=0, timezone="Europe/Athens", misfire_grace_time=3600, coalesce=True)  # Daily 09:00 Athens
_scheduler.start()
print("[Scheduler] Leads sync 08:45 | Full sync Sun 3am | Health check 09:00 | Reminders 05:00 UTC | Backup 15:00 UTC | Morning report 09:00 Athens")


@app.get("/")
def root():
    return {"status": "ok", "app": "Debt Restructuring API"}


@app.post("/admin/morning-report-now")
def morning_report_now(_: str = Depends(require_admin)):
    """Trigger the morning leads report immediately (for testing)."""
    result = _run_morning_leads_report_safe()
    if not result.get("ok"):
        raise HTTPException(status_code=500, detail=result.get("error") or "send failed")
    return result

@app.post("/admin/backup-now")
def backup_now(_: str = Depends(require_admin)):
    """Trigger an immediate full backup (local + Google Drive), verified. 502 if anything failed."""
    try:
        from backup import run_backup
        result = run_backup()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    if not result.get("ok"):
        raise HTTPException(status_code=502, detail=result.get("error") or result.get("drive_error") or result.get("local_error") or "backup failed")
    return result


@app.get("/admin/backup-status")
def backup_status(_: str = Depends(require_admin)):
    """Last backup / restore-drill outcome and how old the last verified Drive backup is."""
    from backup import _get_status, STATUS_KEY, DRILL_KEY, check_backup_freshness  # noqa: F401
    from datetime import datetime
    status = _get_status(STATUS_KEY)
    age = None
    if status.get("last_drive_ok_at"):
        try:
            age = round((datetime.utcnow() - datetime.fromisoformat(status["last_drive_ok_at"])).total_seconds() / 3600, 1)
        except Exception:
            pass
    return {"backup": status, "drive_backup_age_hours": age, "restore_drill": _get_status(DRILL_KEY)}


@app.post("/admin/backup-verify")
def backup_verify(_: str = Depends(require_admin)):
    """Restore drill now: download the newest Drive backup, verify it and restore it into a scratch database."""
    from backup import run_restore_drill
    report = run_restore_drill()
    if not report.get("ok"):
        raise HTTPException(status_code=502, detail=report.get("error") or "restore drill failed")
    return report


@app.get("/admin/service-account-email")
def service_account_email(_: str = Depends(require_admin)):
    """Return just the client_email from GOOGLE_SERVICE_ACCOUNT_JSON."""
    try:
        from backup import _load_service_account_json
        info = _load_service_account_json()
        email = info.get("client_email", "")
        if not email:
            raise HTTPException(status_code=404, detail="client_email not found in JSON")
        return {"client_email": email}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/admin/drive-check")
def drive_check(_: str = Depends(require_admin)):
    """Diagnose Drive connectivity: validates JSON, gets service account email, lists folder."""
    result = {"json_ok": False, "client_email": None, "folder_id": None, "folder_accessible": False, "error": None}
    try:
        from backup import _load_service_account_json, _get_drive_service
        info = _load_service_account_json()
        result["json_ok"] = True
        result["client_email"] = info.get("client_email")
        folder_id = os.getenv("GOOGLE_DRIVE_BACKUP_FOLDER_ID", "").strip()
        result["folder_id"] = folder_id or "NOT SET"
        if folder_id:
            svc = _get_drive_service()
            meta = svc.files().get(fileId=folder_id, fields="id,name", supportsAllDrives=True).execute()
            result["folder_accessible"] = True
            result["folder_name"] = meta.get("name")
    except Exception as e:
        result["error"] = str(e)
    return result


@app.get("/admin/export")
def export_data(_: str = Depends(require_admin)):
    """Download a complete export of the database (all tables, gzip-compressed, restorable with restore_backup.py)."""
    from fastapi.responses import Response
    from backup import build_backup_payload, encode_backup
    payload = build_backup_payload()
    return Response(content=encode_backup(payload), media_type="application/gzip", headers={
        "Content-Disposition": f"attachment; filename=Exodikastikos-backup_{payload['exported_at'][:10]}.json.gz"
    })


@app.get("/admin/upload-docs")
def upload_docs(_: str = Depends(require_admin)):
    """Upload the backup & restore instructions PDF to Google Drive."""
    folder_id = os.getenv("GOOGLE_DRIVE_BACKUP_FOLDER_ID", "").strip()
    if not folder_id:
        raise HTTPException(status_code=503, detail="GOOGLE_DRIVE_BACKUP_FOLDER_ID not configured")
    try:
        from backup import _get_drive_service
        from googleapiclient.http import MediaIoBaseUpload
        import io as _io

        content = """ΟΔΗΓΙΕΣ BACKUP & ΑΝΑΚΤΗΣΗ ΑΠΟ ΚΑΤΑΣΤΡΟΦΗ — ΕΞΩΔΙΚΑΣΤΙΚΟΣ CRM (iMentor)
═══════════════════════════════════════════════════════════════
Τελευταία ενημέρωση: 2026-11-07
═══════════════════════════════════════════════════════════════


1. ΤΙ ΠΕΡΙΕΧΕΙ ΤΟ BACKUP
────────────────────────
ΟΛΟΙ οι πίνακες της βάσης, ΟΛΕΣ οι στήλες (αυτόματα, ό,τι πίνακα προστεθεί στο μέλλον):
υποθέσεις (συμπ. πτώχευση, προσφορές, portal), leads (συμπ. κωδικοί TaxisNet, σχόλια),
πληρωμές Finance, πληρωμές IRIS, ειδοποιήσεις, συνομιλίες Θέμις, κλήσεις, Viber,
αναθέσεις λογιστών, ρυθμίσεις (app_config / τιμολόγηση).
Το αρχείο είναι .json.gz, περιέχει πλήθος γραμμών ανά πίνακα και αποτύπωμα SHA-256
ώστε να εντοπίζεται οποιαδήποτε φθορά.
ΠΡΟΣΟΧΗ: περιέχει κωδικούς TaxisNet — κράτα τον φάκελο Drive ιδιωτικό.


2. ΠΟΥ ΑΠΟΘΗΚΕΥΕΤΑΙ
────────────────────
  [A] Railway Volume  →  /data/debt_cases.db  (live)
  [B] Google Drive    →  αυτός ο φάκελος. Αυτόματα κάθε μέρα 15:00 UTC = 18:00 ώρα Ελλάδας.
                         Τα αρχεία ΔΕΝ διαγράφονται ποτέ αυτόματα.
  [C] Τοπικό αντίγραφο στο Volume (/data/backups): 7 μέρες, τουλάχιστον 3 πιο πρόσφατα.
  [D] Κώδικας εφαρμογής  →  GitHub, branch: claude/new-online-app-T89Sn

  Αρχεία: Exodikastikos-backup_YYYY-MM-DD_HH-MM.json.gz
  Κάθε backup ελέγχεται μετά το ανέβασμα (μέγεθος + md5 από το Drive).
  Αν αποτύχει → email στον διαχειριστή. Αν περάσουν >30 ώρες χωρίς επιτυχές backup
  → email "ΠΑΡΑΛΕΙΨΗ" (έλεγχος κάθε μέρα 10:00).
  Κάθε Κυριακή 04:00 γίνεται ΔΟΚΙΜΑΣΤΙΚΗ ΕΠΑΝΑΦΟΡΑ του τελευταίου backup σε προσωρινή βάση.
  Αποτυχία → email. Η κατάσταση φαίνεται στο Οικονομικό Dashboard (μπάρα "Backup health").


3. ΧΕΙΡΟΚΙΝΗΤΟ BACKUP
─────────────────────
  Οικονομικό Dashboard → "Backup Drive" (ανεβάζει και επιβεβαιώνει)
  Οικονομικό Dashboard → "Export" (κατεβάζει .json.gz στον υπολογιστή)
  Μόνο ο διαχειριστής (HARIS) έχει πρόσβαση στις λειτουργίες backup/restore.


4. ΑΠΟΚΑΤΑΣΤΑΣΗ (RESTORE)
─────────────────────────
  ΣΕΝΑΡΙΟ Α — Ολική καταστροφή (χάθηκε η βάση / το Railway project)
  1. Φτιάξε νέο Railway project από το GitHub repo, πρόσθεσε Volume στο /data
     (ή Postgres και DATABASE_URL).
  2. Ξαναβάλε τα environment variables (ΟΝΟΜΑΤΑ· οι τιμές είναι στον password manager):
       SECRET_KEY, DATABASE_URL (αν Postgres), GOOGLE_SERVICE_ACCOUNT_JSON,
       GOOGLE_DRIVE_BACKUP_FOLDER_ID, GOOGLE_SHEET_ID και Gmail OAuth (GMAIL_*),
       ADMIN_EMAIL, CHATWOOT_* (συμπ. CHATWOOT_WEBHOOK_SECRET), INBOX_MAILBOXES, FINANCE_*, LEAD_INTAKE_API_KEY, META_CAPI_TOKEN,
       OPENAI/ANTHROPIC κλειδί για Θέμις, καθώς και οι κωδικοί υπαλλήλων.
  3. Κατέβασε το πιο πρόσφατο Exodikastikos-backup_*.json.gz από αυτόν τον φάκελο.
  4. Από τον φάκελο debt-restructuring/backend σε οποιονδήποτε υπολογιστή με Python:
       pip install -r requirements.txt
       export DATABASE_URL=...            (η νέα βάση)
       python restore_backup.py Exodikastikos-backup_XXXX.json.gz --dry-run   # δοκιμή
       python restore_backup.py Exodikastikos-backup_XXXX.json.gz --wipe      # πραγματική
     Εναλλακτικά κατευθείαν από το Drive:  python restore_backup.py --from-drive --wipe
  5. Άνοιξε την εφαρμογή και έλεγξε πλήθος υποθέσεων/leads με τα στοιχεία του backup.

  ΣΕΝΑΡΙΟ Β — Διαγράφηκαν υποθέσεις κατά λάθος (η εφαρμογή δουλεύει)
  Ίδια εντολή ΧΩΡΙΣ --wipe: κάνει merge, δεν πειράζει νεότερα δεδομένα.
  Ή μέσω API (με το token διαχειριστή):
       POST /admin/restore?dry_run=true      (δοκιμή)
       POST /admin/restore                    (merge)
       POST /admin/restore?wipe_first=true    (πλήρης αντικατάσταση)
  Πριν από wipe παίρνεται αυτόματα safety snapshot· αν αποτύχει, η επαναφορά ΔΕΝ γίνεται.
  Η επαναφορά γίνεται σε μία συναλλαγή: ή περνάνε όλα ή δεν αλλάζει τίποτα.

  ΣΕΝΑΡΙΟ Γ — Γυρίζουμε σε παλαιότερη έκδοση κώδικα
       git revert <commit-hash> && git push origin claude/new-online-app-T89Sn
     Τα δεδομένα δεν επηρεάζονται.


5. ΣΗΜΑΝΤΙΚΑ
────────────
  • Μέγιστη απώλεια δεδομένων: ~24 ώρες. Πάτα "Backup Drive" πριν από επικίνδυνες αλλαγές.
  • ΜΗΝ αλλάζεις το DATABASE_URL χωρίς πρώτα manual backup.
  • ΜΗΝ διαγράφεις τον φάκελο αυτό ούτε το service account από το Drive.
  • Τα κλειδιά/κωδικοί (env vars) ΔΕΝ είναι στο backup — κράτα τα σε password manager.


6. ΣΤΟΙΧΕΙΑ
───────────
  GitHub:  iMentorConsulting/MainRepository  (branch: claude/new-online-app-T89Sn)
  Εφαρμογή: https://portal.i-mentor.gr

═══════════════════════════════════════════════════════════════
"""

        svc = _get_drive_service()
        media = MediaIoBaseUpload(
            _io.BytesIO(content.encode("utf-8")),
            mimetype="text/plain; charset=utf-8",
            resumable=False,
        )
        # Delete existing docs file if present to avoid duplicates
        existing = svc.files().list(
            q=f"'{folder_id}' in parents and name='ΟΔΗΓΙΕΣ-BACKUP-RESTORE.txt' and trashed=false",
            fields="files(id)",
        ).execute().get("files", [])
        for f in existing:
            try:
                svc.files().delete(fileId=f["id"]).execute()
            except Exception:
                pass

        uploaded = svc.files().create(
            body={"name": "ΟΔΗΓΙΕΣ-BACKUP-RESTORE.txt", "parents": [folder_id]},
            media_body=media,
            fields="id,name",
        ).execute()
        return {"ok": True, "file": uploaded.get("name"), "id": uploaded.get("id")}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/admin/restore")
def restore_data(request: dict, wipe_first: bool = False, dry_run: bool = False, _: str = Depends(require_admin)):
    """
    Restore a backup JSON payload (admin only). For a gzip file or when the app is down use restore_backup.py.
    ?dry_run=true     → check everything and roll back, nothing is written (do this first)
    ?wipe_first=true  → empties the tables contained in the backup first (full reset); a safety copy of the
                        current database is written to the local volume before that
    ?wipe_first=false → merge: rows are overwritten by id, rows not in the backup are kept (default)
    """
    from backup import restore_from_payload, snapshot_before_restore, verify_payload
    try:
        verify_payload(request)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=f"Μη έγκυρο backup: {e}")
    safety_copy = None
    if wipe_first and not dry_run:
        try:
            safety_copy = snapshot_before_restore()
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Δεν δημιουργήθηκε αντίγραφο ασφαλείας πριν το wipe — ακυρώθηκε: {e}")
    try:
        result = restore_from_payload(request, wipe_first=wipe_first, dry_run=dry_run)
        result["safety_copy"] = safety_copy
        return result
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/health")
def health():
    from database import get_db
    from sqlalchemy import text
    db_ok = False
    case_count = 0
    db_url = os.getenv("DATABASE_URL", "sqlite:///./debt_cases.db")
    try:
        with engine.connect() as conn:
            result = conn.execute(text("SELECT COUNT(*) FROM cases"))
            case_count = result.scalar() or 0
            db_ok = True
    except Exception as e:
        pass
    return {
        "status": "healthy" if db_ok else "degraded",
        "db": "ok" if db_ok else "error",
        "case_count": case_count,
        "db_type": "postgres" if db_url.startswith("postgres") else "sqlite",
    }
