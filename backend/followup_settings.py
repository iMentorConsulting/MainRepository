"""Follow-up / booking settings stored in cm_app_settings (key "followup_settings")."""
import json
from typing import Optional

SETTING_KEY = "followup_settings"

DEFAULTS = {
    "enabled": False,            # master switch — OFF until an admin turns it on
    "daily_cap": 120,            # max leads messaged per day
    "window_start": 10,          # Athens hour, inclusive
    "window_end": 19,            # Athens hour, exclusive
    "first_delay_days": 1,       # wait after lead creation before follow-up #1
    "gap_days": 2,               # wait between follow-ups
    "since_date": "",            # only leads created on/after this date (YYYY-MM-DD); "" = all
    "booking_url": "",           # default appointment-booking link
    "consultant_booking": {},    # {"<user_id>": "<url>"} overrides per consultant
}


def get_settings(db) -> dict:
    from models_cases import CMAppSetting
    row = db.query(CMAppSetting).filter(CMAppSetting.key == SETTING_KEY).first()
    out = dict(DEFAULTS)
    if row:
        try:
            out.update(json.loads(row.value) or {})
        except Exception:
            pass
    return out


def save_settings(db, data: dict) -> dict:
    from models_cases import CMAppSetting
    cur = get_settings(db)
    cur.update({k: v for k, v in data.items() if k in DEFAULTS})
    row = db.query(CMAppSetting).filter(CMAppSetting.key == SETTING_KEY).first()
    if row is None:
        db.add(CMAppSetting(key=SETTING_KEY, value=json.dumps(cur, ensure_ascii=False)))
    else:
        row.value = json.dumps(cur, ensure_ascii=False)
    db.commit()
    return cur


def booking_url_for(db, lead, settings: Optional[dict] = None) -> str:
    """Appointment link for this lead: the assigned consultant's own link, else the default."""
    st = settings or get_settings(db)
    per = st.get("consultant_booking") or {}
    uid = getattr(lead, "assigned_agent_id", None)
    url = (per.get(str(uid)) or "").strip() if uid else ""
    return url or (st.get("booking_url") or "").strip()
