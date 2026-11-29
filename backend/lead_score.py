"""Lead scoring (0-100): how close a lead is to becoming a paying client.

Pure function + a background recompute used by the scheduler.  The score only decides
the ORDER consultants work leads in — it never blocks or sends anything.
"""
import json
import logging
from datetime import datetime, date
from typing import Optional

log = logging.getLogger(__name__)

HOT_MIN = 60
WARM_MIN = 30


import re
import unicodedata

_BIG_PROGRAMS = {"ΕΣΠΑ", "LEADER"}     # investment-size / sector scoring applies only to these
_AMOUNT_MIN, _AMOUNT_MAX = 1_000, 20_000_000


def _strip(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", s or "") if unicodedata.category(c) != "Mn").upper()


def client_messages(transcript: Optional[str]) -> list:
    """Texts the CLIENT wrote (empty when the transcript has no roles)."""
    if not transcript:
        return []
    try:
        data = json.loads(transcript)
    except (ValueError, TypeError):
        return []
    out = []
    if isinstance(data, list):
        for m in data:
            if isinstance(m, dict) and str(m.get("role", "")).lower() in ("user", "client", "customer", "πελάτης"):
                out.append(str(m.get("text") or m.get("content") or ""))
    return out


_NUM = r"\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?"
_RE_MILLION = re.compile(rf"({_NUM})\s*(?:εκατ\w*|εκ\b|million|mil\b|m\b)", re.I)
_RE_THOUSAND = re.compile(rf"({_NUM})\s*(?:k\b|κ\b|χιλ\w*|χιλιάδες|thousand)", re.I)
_RE_SEPARATED = re.compile(r"\b(\d{1,3}(?:[.,]\d{3})+)\b")
_RE_PLAIN_WITH_CCY = re.compile(r"\b(\d{4,8})\s*(?:€|ευρ|euro|eur)", re.I)
_RE_CCY_PLAIN = re.compile(r"(?:€|ευρ\w*|euro|eur)\s*(\d{4,8})\b", re.I)


def _to_float(txt: str) -> Optional[float]:
    t = txt.strip()
    if re.fullmatch(r"\d{1,3}(?:[.,]\d{3})+", t):
        return float(re.sub(r"[.,]", "", t))
    t = t.replace(",", ".")
    try:
        return float(t)
    except ValueError:
        return None


def extract_investment_amount(messages: list) -> Optional[int]:
    """Largest euro amount the client mentioned (None when no amount was given)."""
    best = None
    for text in messages:
        t = text.replace("**", "")
        vals = []
        for m in _RE_MILLION.finditer(t):
            v = _to_float(m.group(1))
            if v is not None:
                vals.append(v * 1_000_000)
        for m in _RE_THOUSAND.finditer(t):
            v = _to_float(m.group(1))
            if v is not None:
                vals.append(v * 1_000)
        for rx in (_RE_SEPARATED, _RE_PLAIN_WITH_CCY, _RE_CCY_PLAIN):
            for m in rx.finditer(t):
                v = _to_float(m.group(1))
                if v is not None:
                    vals.append(v)
        for v in vals:
            if _AMOUNT_MIN <= v <= _AMOUNT_MAX and (best is None or v > best):
                best = v
    return int(best) if best is not None else None


def sector_of(klados: Optional[str], notes: Optional[str]) -> Optional[str]:
    """ΕΜΠΟΡΙΟ | ΥΠΗΡΕΣΙΕΣ | ΤΟΥΡΙΣΜΟΣ | ΜΕΤΑΠΟΙΗΣΗ | ΕΣΤΙΑΣΗ | ΑΓΡΟΤΙΚΑ (ΑΑΔΕ κλάδος first, then the form's «Τομέας»)."""
    k = _strip(klados or "")
    if k in ("ΕΜΠΟΡΙΟ", "ΥΠΗΡΕΣΙΕΣ", "ΤΟΥΡΙΣΜΟΣ", "ΜΕΤΑΠΟΙΗΣΗ", "ΕΣΤΙΑΣΗ", "ΑΓΡΟΤΙΚΑ"):
        return k
    m = re.search(r"\[Τομέας\]:\s*([^\n\[]+)", (notes or ""))
    if not m:
        return None
    t = _strip(m.group(1).replace("_", " "))
    for key, words in (
        ("ΤΟΥΡΙΣΜΟΣ", ("ΤΟΥΡΙΣ", "ΞΕΝΟΔΟΧ", "ΚΑΤΑΛΥΜΑ", "ΔΩΜΑΤΙ")),
        ("ΜΕΤΑΠΟΙΗΣΗ", ("ΜΕΤΑΠΟΙ", "ΒΙΟΜΗΧΑΝ", "ΠΑΡΑΓΩΓ")),
        ("ΕΣΤΙΑΣΗ", ("ΕΣΤΙΑΣ", "ΕΣΤΙΑΤ", "ΚΑΦΕ")),
        ("ΑΓΡΟΤΙΚΑ", ("ΑΓΡΟΤ", "ΓΕΩΡΓ", "ΚΤΗΝΟΤΡ")),
        ("ΕΜΠΟΡΙΟ", ("ΕΜΠΟΡ", "ΛΙΑΝΙΚ", "ΚΑΤΑΣΤΗΜ")),
        ("ΥΠΗΡΕΣΙΕΣ", ("ΥΠΗΡΕΣΙ",)),
    ):
        if any(w in t for w in words):
            return key
    return None


_SECTOR_POINTS = {"ΤΟΥΡΙΣΜΟΣ": 10, "ΜΕΤΑΠΟΙΗΣΗ": 10, "ΕΜΠΟΡΙΟ": -8, "ΥΠΗΡΕΣΙΕΣ": -8}
_SECTOR_LABEL = {"ΤΟΥΡΙΣΜΟΣ": "ξενοδοχειακή/τουρισμός", "ΜΕΤΑΠΟΙΗΣΗ": "μεταποίηση",
                 "ΕΜΠΟΡΙΟ": "εμπορική", "ΥΠΗΡΕΣΙΕΣ": "υπηρεσίες", "ΕΣΤΙΑΣΗ": "εστίαση", "ΑΓΡΟΤΙΚΑ": "αγροτική"}


def _amount_cap(amount: Optional[int]) -> int:
    """Highest score a lead may reach given its investment size (ΕΣΠΑ/LEADER)."""
    if amount is None:
        return 90          # size unknown — can't be a "perfect" lead yet
    if amount >= 150_000:
        return 100
    if amount >= 60_000:
        return 85
    if amount >= 30_000:
        return 65
    return 50


def _amount_points(amount: int) -> int:
    if amount >= 150_000:
        return 20
    if amount >= 60_000:
        return 14
    if amount >= 30_000:
        return -8
    return -15


# ── ΕΡΜΗΣ conversation signals (cost reached / asked for a callback) ──────────
_CLIENT_ROLES = ("user", "client", "customer", "πελάτης")
_RE_COST_WORD = re.compile(r"ΚΟΣΤ|ΑΜΟΙΒ|ΧΡΕΩΣ|ΤΙΜΗ")
_RE_HAS_FIGURE = re.compile(r"€|ΕΥΡΩ|EUR|\d")
_RE_CALL_OFFER = re.compile(r"(ΚΑΛΕΣ|ΤΗΛΕΦΩΝ|ΕΠΙΚΟΙΝΩΝ|ΚΛΗΣΗ)")
_AFFIRM = ("ΝΑΙ", "ΘΕΛΩ", "ΕΥΧΑΡΙΣΤΩΣ", "ΒΕΒΑΙΩΣ", "ΦΥΣΙΚΑ", "ΟΠΩΣΔΗΠΟΤΕ", "ΜΑΛΙΣΤΑ", "ΕΝΤΑΞΕΙ",
           "OK", "ΟΚ", "ΠΑΡΑΚΑΛΩ", "ΣΥΜΦΩΝΩ", "ΑΣ ΜΕ ΚΑΛΕΣΕΙ", "ΝΑ ΜΕ ΚΑΛΕΣ")
_NEGATE = ("ΟΧΙ", "ΔΕΝ ΘΕΛΩ", "ΜΗΝ ", "ΟΧΙ ΕΥΧΑΡΙΣΤΩ")


def analyze_conversation(transcript: Optional[str]) -> dict:
    """{client:[texts], reached_cost:bool, wants_call:bool} from the stored ΕΡΜΗΣ transcript."""
    out = {"client": [], "reached_cost": False, "wants_call": False}
    if not transcript:
        return out
    try:
        data = json.loads(transcript)
    except (ValueError, TypeError):
        return out
    if not isinstance(data, list):
        return out
    msgs = []
    for m in data:
        if not isinstance(m, dict):
            continue
        role = "client" if str(m.get("role", "")).lower() in _CLIENT_ROLES else "ermis"
        msgs.append((role, str(m.get("text") or m.get("content") or "")))
    out["client"] = [t for r, t in msgs if r == "client"]
    for i, (role, text) in enumerate(msgs):
        u = _strip(text)
        if role == "ermis":
            if _RE_COST_WORD.search(u) and _RE_HAS_FIGURE.search(u):
                out["reached_cost"] = True
            # callback offer answered affirmatively by the client
            if _RE_CALL_OFFER.search(u) and "ΣΥΜΒΟΥΛ" in u:
                for r2, t2 in msgs[i + 1:i + 3]:
                    if r2 != "client":
                        continue
                    a = _strip(t2)
                    if any(n in a for n in _NEGATE):
                        break
                    if any(w in a for w in _AFFIRM):
                        out["wants_call"] = True
                    break
        else:
            a = u
            if _RE_CALL_OFFER.search(a) and any(w in a for w in ("ΘΕΛΩ", "ΠΑΡΑΚΑΛΩ", "ΜΕ ΚΑΛΕΣΕΤΕ", "ΝΑ ΜΕ ΚΑΛΕΣ")) \
                    and not any(n in a for n in ("ΔΕΝ ΘΕΛΩ", "ΜΗΝ ")):
                out["wants_call"] = True
    return out


_MIKRO_LABELS = ("ΑΣΦ & ΦΟΡ ΕΝΗΜ", "ΤΕΙΡΕΣΙΑΣ & ΤΡΑΠΕΖΕΣ", "ΚΕΡΔΟΦΟΡΙΑ", "ΕΝΕΡΓΗ ΕΠΙΧΕΙΡΗΣΗ")
_MIKRO_KNOCKOUT = ("ΑΣΦ & ΦΟΡ ΕΝΗΜ", "ΤΕΙΡΕΣΙΑΣ & ΤΡΑΠΕΖΕΣ")   # ασφαλιστική/φορολογική ενημερότητα, Τειρεσίας


def mikro_answers(program_fields) -> dict:
    """{label: 'yes'|'no'|'unknown'} for the 4 Μικροπιστώσεις eligibility questions."""
    out = {}
    for key, meta in (program_fields or {}).items():
        if isinstance(meta, dict):
            label, val = meta.get("label") or key, meta.get("value")
        else:
            label, val = key, meta
        lab = _strip(str(label)).strip()
        if lab not in _MIKRO_LABELS:
            continue
        v = _strip(str(val or "")).replace("_", " ").strip()
        if v in ("ΝΑΙ", "NAI", "YES"):
            out[lab] = "yes"
        elif v in ("ΟΧΙ", "OXI", "NO"):
            out[lab] = "no"
        elif v:
            out[lab] = "unknown"
    return out


def count_client_messages(transcript: Optional[str]) -> int:
    """How many messages the CLIENT wrote to ΕΡΜΗΣ (0 when they never replied)."""
    if not transcript:
        return 0
    try:
        data = json.loads(transcript)
    except (ValueError, TypeError):
        # plain-text transcript: count lines the client wrote
        up = transcript.upper()
        return up.count("ΠΕΛΑΤΗΣ:") + up.count("USER:")
    if isinstance(data, list):
        return sum(1 for m in data if isinstance(m, dict)
                   and str(m.get("role", "")).lower() in ("user", "client", "customer", "πελάτης"))
    return 0


def evaluate(lead, has_business_profile: bool = False, klados: Optional[str] = None,
             today: Optional[date] = None, now: Optional[datetime] = None):
    """Return (score 0-100, [human-readable reasons])."""
    today = today or date.today()
    now = now or datetime.utcnow()
    status = (lead.status or "NEW LEAD").upper()
    if status in ("CANCEL", "DEAL"):
        return 0, ["κλειστό lead"]
    if (lead.ermis_status or "") == "ineligible":
        return 0, ["ανεπιλέξιμος (ΕΡΜΗΣ)"]

    parts = []

    def add(points, why):
        if points:
            parts.append((points, why))

    est = lead.ermis_status or ""
    conv = analyze_conversation(lead.ermis_transcript)
    msgs = conv["client"]
    n_msgs = len(msgs) if msgs else count_client_messages(lead.ermis_transcript)
    prog_up = (lead.program or "").upper()
    is_mikro = "ΜΙΚΡΟΠΙΣΤ" in prog_up
    is_dypa_hire = prog_up == "ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ" or (
        "ΠΡΟΣΛΗΨ" in _strip(lead.program_title or "") and "LEADER" not in _strip(lead.program_title or "")
        and prog_up.startswith("ΔΥΠΑ"))
    if est == "eligible":
        add(30, "επιλέξιμος στον ΕΡΜΗ")
    elif est == "in_progress":
        add(5, "ΕΡΜΗΣ σε εξέλιξη")
    if n_msgs >= 1:
        add(12, "απάντησε στον ΕΡΜΗ")
    if n_msgs >= 4:
        add(6, "μακρά συνομιλία")

    cap = 100

    li = getattr(lead, "last_inbound_at", None)
    if li and (now - li).days <= 14:
        add(12, "απάντησε σε Viber/email")

    # ── Ταμείο Μικροπιστώσεων: the 4 eligibility answers + how far the chat went ──
    if is_mikro:
        ans = mikro_answers(lead.program_fields)
        for lab, val in ans.items():
            if val == "no" and lab in _MIKRO_KNOCKOUT:
                add(-60, f"ΟΧΙ στο {lab} (αποκλειστικό)")
                cap = min(cap, 10)
            elif val == "no":
                add(-15, f"αρνητική απάντηση: {lab}")
            elif val == "unknown":
                add(-3, f"δεν γνωρίζει: {lab}")
        if len(ans) == len(_MIKRO_LABELS) and all(v == "yes" for v in ans.values()):
            add(5, "όλα τα κριτήρια ΝΑΙ")
        if conv["reached_cost"]:
            add(12, "έφτασε στο κόστος φακέλου")
        if conv["wants_call"]:
            add(20, "ζήτησε να τον καλέσει ο σύμβουλος")

    # ── ΔΥΠΑ Προσλήψεων: replied + eligible + asked for a callback = very positive ──
    if is_dypa_hire:
        if conv["wants_call"]:
            add(30 if (est == "eligible" and n_msgs >= 1) else 15, "ζήτησε να τον καλέσει ο σύμβουλος")
        if conv["reached_cost"]:
            add(8, "έφτασε στο κόστος")

    # investment size + sector — ΕΣΠΑ / LEADER only
    if (lead.program or "").upper() in _BIG_PROGRAMS:
        # asked for a consultant callback: a small bonus only (size/sector matter more here)
        if conv["wants_call"]:
            add(6, "ζήτησε να τον καλέσει ο σύμβουλος")
        amount = extract_investment_amount(msgs)
        cap = min(cap, _amount_cap(amount))
        if amount is not None:
            pts = _amount_points(amount)
            add(pts, f"επένδυση ~{amount:,}€".replace(",", "."))
        sec = sector_of(klados, lead.notes)
        if sec in _SECTOR_POINTS:
            add(_SECTOR_POINTS[sec], _SECTOR_LABEL[sec])

    if lead.afm:
        add(6, "έχει ΑΦΜ")
    if has_business_profile:
        add(5, "προφίλ ΑΑΔΕ")
    if lead.phone:
        add(4, "έχει τηλέφωνο")
    else:
        add(-10, "χωρίς τηλέφωνο")
    if not lead.phone and not lead.email:
        add(-20, "χωρίς στοιχεία επικοινωνίας")

    add({"ACTIVE": 20, "HOT": 15, "CALL": 10, "WORKED": 3}.get(status, 0), f"status {status}")

    created = lead.created_at or now
    age_days = max(0, (now - created).days)
    if age_days <= 1:
        add(10, "πολύ νέο")
    elif age_days <= 3:
        add(6, "νέο")
    elif age_days <= 7:
        add(2, "πρόσφατο")
    elif age_days > 14:
        add(-10, "παλιό (>14 ημ.)")

    nd = lead.next_call_date
    if nd and nd <= today:
        add(8, "λήξη reminder")

    raw = sum(p for p, _ in parts)
    total = max(0, min(100, raw))
    reasons = [f"{'+' if p > 0 else ''}{p} {w}" for p, w in parts]
    if total > cap:
        total = cap
        reasons.append(f"ανώτατο όριο σκορ {cap}")
    return total, reasons


def compute_score(lead, has_business_profile: bool = False, today: Optional[date] = None,
                  now: Optional[datetime] = None, klados: Optional[str] = None) -> int:
    return evaluate(lead, has_business_profile, klados, today, now)[0]


def score_label(score: Optional[int]) -> str:
    if score is None:
        return ""
    if score >= HOT_MIN:
        return "hot"
    if score >= WARM_MIN:
        return "warm"
    return "cold"


def recompute_all_scores(session_factory, chunk: int = 500) -> int:
    """Recompute `score` for every open lead; returns how many rows changed."""
    from sqlalchemy import update
    from models_cases import CMLead, CMBusinessProfile
    changed = 0
    with session_factory() as db:
        profiles = {a: (k or None) for (a, k) in db.query(CMBusinessProfile.afm, CMBusinessProfile.klados).all() if a}
        last_id = 0
        while True:
            rows = (db.query(CMLead)
                    .filter(CMLead.id > last_id)
                    .order_by(CMLead.id).limit(chunk).all())
            if not rows:
                break
            for l in rows:
                has_bp = bool(l.afm and l.afm in profiles)
                new, reasons = evaluate(l, has_business_profile=has_bp,
                                        klados=profiles.get(l.afm) if l.afm else None)
                info = " · ".join(reasons)[:900]
                if new != l.score or info != (l.score_info or ""):
                    # core UPDATE that leaves updated_at untouched
                    db.execute(update(CMLead).where(CMLead.id == l.id)
                               .values(score=new, score_info=info, updated_at=CMLead.updated_at))
                    changed += 1
            db.commit()
            last_id = rows[-1].id
            db.expire_all()
    return changed
