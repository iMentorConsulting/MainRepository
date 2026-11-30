"""Departments: which program categories a consultant's department handles.

Inbox visibility (unread counters, pop-ups, conversation list) is scoped by department:
a consultant sees the messages of every lead of THEIR department's programs plus their own
assigned leads.  Programs that belong to no department (e.g. ΔΥΠΑ Προσλήψεων) are handled by admins.
"""
import json
import logging
import unicodedata

log = logging.getLogger(__name__)
SETTING_KEY = "departments"

DEFAULT_DEPARTMENTS = [
    {"key": "mikro", "name": "Μικροπιστώσεις", "programs": ["ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ"]},
    {"key": "espa_leader", "name": "ΕΣΠΑ & LEADER", "programs": ["ΕΣΠΑ", "LEADER"]},
]

# (surname prefix, first name) → department key.  Applied once, only to users without a department.
_SEED = {
    "mikro": [("ΣΤΡΙΛΙΓΚ", "ΕΛΕΥΘΕΡΙΑ"), ("ΜΑΚΡΥΠΟΔ", "ΜΑΡΙΑ")],
    "espa_leader": [("ΠΟΥΛΙΔΑΚ", "ΧΡΗΣΤΟΣ"), ("ΒΑΡΔΙΑΜΠΑΣ", "ΜΑΝΟΣ"), ("ΦΑΡΣΑΡ", "ΖΑΧΑΡΙΑΣ")],
}


def _norm(s: str) -> list:
    t = "".join(c for c in unicodedata.normalize("NFD", s or "") if unicodedata.category(c) != "Mn").upper()
    return t.split()


def get_departments(db) -> list:
    from models_cases import CMAppSetting
    row = db.query(CMAppSetting).filter(CMAppSetting.key == SETTING_KEY).first()
    if row:
        try:
            data = json.loads(row.value)
            if isinstance(data, list) and data:
                return data
        except Exception:
            pass
    return DEFAULT_DEPARTMENTS


def dept_programs(db, key) -> list:
    if not key:
        return []
    for d in get_departments(db):
        if d.get("key") == key:
            return list(d.get("programs") or [])
    return []


def seed_user_departments(session_factory) -> int:
    """Fill the department of the consultants named by the business (only when still empty)."""
    from models_cases import CMUser
    changed = 0
    with session_factory() as db:
        for u in db.query(CMUser).filter((CMUser.department.is_(None)) | (CMUser.department == "")).all():
            toks = _norm(u.full_name)
            for key, people in _SEED.items():
                if any(any(t.startswith(sur) for t in toks) and first in toks for sur, first in people):
                    u.department = key
                    changed += 1
                    break
        if changed:
            db.commit()
            log.info("[departments] seeded %d users", changed)
    return changed
