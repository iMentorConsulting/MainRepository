import os
import tempfile
import unittest
from datetime import datetime, timedelta

_tmp = tempfile.mkdtemp()
os.environ.setdefault("DATABASE_URL", f"sqlite:///{_tmp}/calls.db")
os.environ.setdefault("SECRET_KEY", "test")
os.environ["FRONTEND_URL"] = "https://portal.test"

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine, text  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

import models  # noqa: E402
from database import Base, get_db  # noqa: E402
from models import CallEvent, Case, Lead  # noqa: E402


class CallsTests(unittest.TestCase):
    def setUp(self):
        import main
        self.main = main
        eng = create_engine(f"sqlite:///{_tmp}/c_{id(self)}.db")
        Base.metadata.create_all(eng)
        self.db = Session(eng)
        main.app.dependency_overrides[get_db] = lambda: self.db
        self.c = TestClient(main.app)
        self.key = self.c.get("/calls/my-key", headers=self._auth("SOFIA")).json()["key"]

    def tearDown(self):
        self.main.app.dependency_overrides.clear()

    def _auth(self, emp):
        from auth_utils import create_access_token
        return {"Authorization": f"Bearer {create_access_token(emp)}"}

    def post_text(self, number, key=None):
        return self.c.post("/calls/incoming-text", params={"number": number}, headers={"X-Call-Key": key or self.key})

    # ── columns ─────────────────────────────────────────────────────────────────
    def test_phone10_kept_in_sync_by_the_orm(self):
        lead = Lead(name="A", phone="+30 697 123 4567", phone2="210-1234567", status="CALL")
        case = Case(client_name="B", client_phone="0030 6971234567", employee="SOFIA")
        self.db.add_all([lead, case])
        self.db.commit()
        self.assertEqual((lead.phone10, lead.phone2_10, case.client_phone10), ("6971234567", "2101234567", "6971234567"))
        lead.phone = "6999999999"
        self.db.commit()
        self.assertEqual(lead.phone10, "6999999999")

    # ── auth ────────────────────────────────────────────────────────────────────
    def test_wrong_or_missing_key_is_401(self):
        self.assertEqual(self.post_text("6971234567", key="x" * 30).status_code, 401)
        self.assertEqual(self.post_text("6971234567", key="short").status_code, 401)
        self.assertEqual(self.c.post("/calls/incoming-text", params={"number": "6971234567"}).status_code, 401)

    def test_each_employee_has_own_key_and_regenerate_invalidates_old(self):
        other = self.c.get("/calls/my-key", headers=self._auth("VALLIA")).json()["key"]
        self.assertNotEqual(other, self.key)
        self.assertEqual(self.c.get("/calls/my-key", headers=self._auth("SOFIA")).json()["key"], self.key)   # stable
        new = self.c.post("/calls/my-key/regenerate", headers=self._auth("SOFIA")).json()["key"]
        self.assertNotEqual(new, self.key)
        self.assertEqual(self.post_text("6971234567", key=self.key).status_code, 401)
        self.assertEqual(self.post_text("6971234567", key=new).status_code, 200)

    # ── matching ────────────────────────────────────────────────────────────────
    def test_no_match_and_short_numbers_return_only_ok(self):
        self.assertEqual(self.post_text("6971234567").text, "OK")
        self.assertEqual(self.post_text("2810").text, "OK")

    def test_text_format_cases_first_and_tab_cleaning(self):
        case = Case(client_name="ΠΕΛΑΤΗΣ\tΜΕ TAB", client_phone="697 123 4567", employee="VALLIA",
                    service_type="ΕΞΩΔΙΚΑΣΤΙΚΟΣ", contact_stage="Πρόταση")
        lead = Lead(name="Lead Α", phone="6971234567", status="CALL", assigned_to="SOFIA", service_type="ΕΞΩΔΙΚΑΣΤΙΚΟΣ")
        self.db.add_all([case, lead])
        self.db.commit()
        lines = self.post_text("+30 6971234567").text.split("\n")
        self.assertEqual(lines[0], "OK")
        c = lines[1].split("\t")
        l = lines[2].split("\t")
        self.assertEqual(len(c), 7)
        self.assertEqual((c[0], c[2], c[4], c[5]), ("case", "ΠΕΛΑΤΗΣ ΜΕ TAB", "Πρόταση", "VALLIA"))
        self.assertEqual(c[6], f"https://portal.test/cases/{case.id}")
        self.assertEqual((l[0], l[2], l[4], l[5]), ("lead", "Lead Α", "CALL", "SOFIA"))
        self.assertIn(f"/leads?client={lead.id}&open={lead.id}&section=communication", l[6])

    def test_deal_lead_hidden_when_case_exists_but_kept_otherwise(self):
        deal = Lead(name="Won", phone="6971234567", status="DEAL")
        open_ = Lead(name="Open", phone="6971234567", status="CALL")
        self.db.add_all([deal, open_])
        self.db.commit()
        names = [ln.split("\t")[2] for ln in self.post_text("6971234567").text.split("\n")[1:]]
        self.assertEqual(sorted(names), ["Open", "Won"])                      # no case -> both shown
        self.assertEqual(names[0], "Open")                                     # open leads first
        self.db.add(Case(client_name="Paid", client_phone="6971234567", employee="SOFIA"))
        self.db.commit()
        lines = self.post_text("6971234567").text.split("\n")[1:]
        self.assertEqual([x.split("\t")[0:3:2] for x in lines], [["case", "Paid"], ["lead", "Open"]])

    def test_case_found_through_linked_lead_and_second_phone(self):
        case = Case(client_name="Linked", client_phone="6900000000", employee="SOFIA")
        self.db.add(case)
        self.db.commit()
        lead = Lead(name="L", phone="6911111111", phone2="6972222222", status="CALL", linked_case_id=case.id)
        self.db.add(lead)
        self.db.commit()
        kinds = [ln.split("\t")[0] for ln in self.post_text("6972222222").text.split("\n")[1:]]
        self.assertEqual(kinds, ["case", "lead"])

    # ── call log ────────────────────────────────────────────────────────────────
    def test_event_logged_once_per_30_seconds(self):
        self.db.add(Lead(name="L", phone="6971234567", status="CALL"))
        self.db.commit()
        self.post_text("6971234567")
        self.post_text("6971234567")
        self.post_text("6972222222")
        events = self.db.query(CallEvent).order_by(CallEvent.id).all()
        self.assertEqual([(e.employee, e.number10, e.matched) for e in events],
                         [("SOFIA", "6971234567", "lead"), ("SOFIA", "6972222222", "none")])
        e = events[0]
        e.created_at = datetime.utcnow() - timedelta(seconds=60)
        self.db.commit()
        self.post_text("6971234567")
        self.assertEqual(self.db.query(CallEvent).count(), 3)

    def test_recent_visibility(self):
        self.post_text("6971234567")
        self.assertEqual(len(self.c.get("/calls/recent", headers=self._auth("SOFIA")).json()), 1)
        self.assertEqual(len(self.c.get("/calls/recent", headers=self._auth("VALLIA")).json()), 0)
        self.assertEqual(len(self.c.get("/calls/recent", headers=self._auth("HARIS")).json()), 1)

    # ── create lead ─────────────────────────────────────────────────────────────
    def test_create_lead_for_unknown_number_then_no_duplicate(self):
        r = self.c.post("/calls/create-lead-text", params={"number": "6980001111"}, headers={"X-Call-Key": self.key})
        self.assertTrue(r.text.startswith("https://portal.test/leads?client="))
        lead = self.db.query(Lead).one()
        self.assertEqual((lead.phone10, lead.assigned_to, lead.status, lead.referrer),
                         ("6980001111", "SOFIA", "CALL", "Εισερχόμενη κλήση"))
        again = self.c.post("/calls/create-lead-text", params={"number": "6980001111"}, headers={"X-Call-Key": self.key})
        self.assertEqual(again.text, r.text)
        self.assertEqual(self.db.query(Lead).count(), 1)
        bad = self.c.post("/calls/create-lead-text", params={"number": "12"}, headers={"X-Call-Key": self.key})
        self.assertEqual(bad.status_code, 400)

    def test_api_alias_prefix(self):
        r = self.c.post("/api/calls/incoming-text", params={"number": "6971234567"}, headers={"X-Call-Key": self.key})
        self.assertEqual((r.status_code, r.text), (200, "OK"))


class BackfillTests(unittest.TestCase):
    def test_backfill_fills_old_rows(self):
        import main
        eng = create_engine(f"sqlite:///{_tmp}/bf.db")
        Base.metadata.create_all(eng)
        with eng.begin() as conn:
            conn.execute(text("INSERT INTO leads (name, phone, phone2, status) VALUES ('Old', '+30 697 123 4567', '2101234567', 'CALL')"))
            conn.execute(text("INSERT INTO cases (client_name, client_phone, employee) VALUES ('OldCase', '6971234567', 'SOFIA')"))
        old_engine = main.engine
        main.engine = eng
        try:
            main.backfill_phone10()
        finally:
            main.engine = old_engine
        with eng.connect() as conn:
            self.assertEqual(conn.execute(text("SELECT phone10, phone2_10 FROM leads")).fetchone(), ("6971234567", "2101234567"))
            self.assertEqual(conn.execute(text("SELECT client_phone10 FROM cases")).scalar(), "6971234567")


if __name__ == "__main__":
    unittest.main()
