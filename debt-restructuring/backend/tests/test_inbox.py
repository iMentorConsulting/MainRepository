import base64
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ.setdefault("DATABASE_URL", f"sqlite:///{_tmp}/inbox.db")
os.environ.setdefault("SECRET_KEY", "test")
os.environ["CHATWOOT_URL"] = "http://cw.test"
os.environ["CHATWOOT_API_TOKEN"] = "t"
os.environ["CHATWOOT_ACCOUNT_ID"] = "1"
os.environ["CHATWOOT_INBOX_ID"] = "7"

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

import inbox as ib  # noqa: E402
import models  # noqa: E402
from database import Base  # noqa: E402
from models import InboxMessage, Lead  # noqa: E402


def b64(s):
    return base64.urlsafe_b64encode(s.encode()).decode().rstrip("=")


class FakeGmail:
    """Minimal stand-in for the Gmail API client."""
    def __init__(self, messages, mailbox="help@i-mentor.gr"):
        self.data = messages               # id -> dict(from,to,subject,labels,body,ts_ms,thread)
        self.mailbox = mailbox
        self.full_fetches = []
        self.modified = []

    def users(self):
        return self

    # users().messages()
    def messages(self):                                  # noqa: F811  (method used as resource accessor)
        return _Msgs(self)


class _Msgs:
    def __init__(self, g):
        self.g = g

    def list(self, **kw):
        return _Exec({"messages": [{"id": i} for i in self.g.data]})

    def get(self, userId, id, format, metadataHeaders=None):
        m = self.g.data[id]
        headers = [{"name": "From", "value": m["from"]}, {"name": "To", "value": m["to"]},
                   {"name": "Subject", "value": m["subject"]}, {"name": "Message-ID", "value": f"<{id}@x>"}]
        out = {"id": id, "threadId": m.get("thread", "T" + id), "labelIds": m["labels"], "internalDate": str(m["ts_ms"]),
               "payload": {"headers": headers}}
        if format == "full":
            self.g.full_fetches.append(id)
            out["payload"] = {"headers": headers, "mimeType": "multipart/mixed", "parts": [
                {"mimeType": "text/plain", "body": {"data": b64(m["body"])}},
                {"mimeType": "application/pdf", "filename": "a.pdf", "body": {"size": 10}}]}
        return _Exec(out)

    def batchModify(self, userId, body):
        self.g.modified.append(body)
        return _Exec({})


class _Exec:
    def __init__(self, v):
        self.v = v

    def execute(self):
        return self.v


class Base_(unittest.TestCase):
    def setUp(self):
        eng = create_engine(f"sqlite:///{_tmp}/t_{id(self)}.db")
        Base.metadata.create_all(eng)
        self.db = Session(eng)
        ib.invalidate_index()
        self.a = Lead(name="Α", phone="697 123 4567", email="Maria@Example.gr", status="CALL", assigned_to="SOFIA")
        self.b = Lead(name="Α2", phone="+30 6971234567", email="", status="DEAL", assigned_to="SOFIA")
        self.c = Lead(name="Γ", phone="6999999999", email="other@x.gr", status="CALL", assigned_to="STELLA",
                      extra_fields={"ΑΦΜ": "345678901"})
        self.d = Lead(name="Δ", phone="6988888888", email="", status="ACTIVE", extra_fields={"afm": "345678901"})
        self.db.add_all([self.a, self.b, self.c, self.d])
        self.db.commit()


class MatchingTests(Base_):
    def test_phone_last10_and_ranking(self):
        idx = ib.LeadIndex(self.db)
        self.assertEqual(idx.match_phone("+306971234567"), [self.a.id, self.b.id])   # open (CALL) before DEAL
        self.assertEqual(idx.match_phone("0030 697 123 4567"), [self.a.id, self.b.id])
        self.assertEqual(idx.match_phone("123"), [])

    def test_email_case_insensitive(self):
        idx = ib.LeadIndex(self.db)
        self.assertEqual(idx.match_email("MARIA@example.GR"), [self.a.id])
        self.assertEqual(idx.match_email('"M" <maria@example.gr>'), [self.a.id])

    def test_same_client_phone_email_taxid(self):
        idx = ib.LeadIndex(self.db)
        self.assertEqual(idx.group_of(self.a.id), sorted([self.a.id, self.b.id]))   # same phone
        self.assertEqual(idx.group_of(self.c.id), sorted([self.c.id, self.d.id]))   # same tax id
        self.assertEqual(idx.group_of(self.b.id), idx.group_of(self.a.id))          # symmetric


def cw_payload(mid, mtype, content, phone="+30 697 123 4567", private=False, inbox=7, conv=55):
    return {"event": "message_created", "id": mid, "content": content, "message_type": mtype, "private": private,
            "created_at": 1700000000 + mid, "inbox": {"id": inbox},
            "sender": {"id": 9, "name": "Agent" if mtype == "outgoing" else "Maria", "type": "user" if mtype == "outgoing" else "contact"},
            "conversation": {"id": conv, "inbox_id": inbox, "meta": {"sender": {"id": 3, "name": "Maria", "phone_number": phone}}}}


class ViberIngestTests(Base_):
    def test_incoming_matched_unread_and_idempotent(self):
        r1 = ib.ingest_chatwoot_message(self.db, cw_payload(1, "incoming", "Γεια"))
        r2 = ib.ingest_chatwoot_message(self.db, cw_payload(1, "incoming", "Γεια"))
        self.db.commit()
        self.assertTrue(r1["stored"])
        self.assertFalse(r2["stored"])
        m = self.db.query(InboxMessage).one()
        self.assertEqual((m.lead_id, m.direction, m.is_read, m.contact, m.conversation_ref), (self.a.id, "in", False, "6971234567", "55"))
        self.assertIsNotNone(self.db.get(Lead, self.a.id).last_inbound_at)

    def test_phone_comes_from_contact_for_outgoing(self):
        ib.ingest_chatwoot_message(self.db, cw_payload(2, "outgoing", "Απάντηση"))
        m = self.db.query(InboxMessage).one()
        self.assertEqual((m.direction, m.contact, m.is_read, m.lead_id), ("out", "6971234567", True, self.a.id))

    def test_skips_private_activity_other_inbox(self):
        for p in (cw_payload(3, "incoming", "x", private=True), cw_payload(4, "activity", "x"),
                  cw_payload(5, "incoming", "x", inbox=99)):
            self.assertFalse(ib.ingest_chatwoot_message(self.db, p)["stored"])
        self.assertEqual(self.db.query(InboxMessage).count(), 0)

    def test_viber_from_non_lead_is_not_stored(self):
        res = ib.ingest_chatwoot_message(self.db, cw_payload(6, "incoming", "Hi", phone="+30 6900000000"))
        self.assertEqual((res["stored"], res["reason"]), (False, "no lead"))
        self.assertEqual(self.db.query(InboxMessage).count(), 0)


class GmailTests(Base_):
    def msgs(self, **over):
        now = int(datetime.utcnow().timestamp() * 1000)
        base = {
            "g1": dict(**{"from": "Maria <maria@example.gr>", "to": "help@i-mentor.gr", "subject": "Ερώτηση",
                          "labels": ["INBOX", "UNREAD"], "body": "Καλημέρα", "ts_ms": now - 5000}),
            "g2": dict(**{"from": "News <news@spam.com>", "to": "help@i-mentor.gr", "subject": "Sale",
                          "labels": ["INBOX", "UNREAD"], "body": "buy", "ts_ms": now - 4000}),
            "g3": dict(**{"from": "help@i-mentor.gr", "to": "maria@example.gr", "subject": "Re: Ερώτηση",
                          "labels": ["SENT"], "body": "Απάντηση", "ts_ms": now - 3000}),
        }
        base.update(over)
        return base

    def test_first_run_all_read_then_unread_label_used(self):
        g = FakeGmail(self.msgs())
        counts = ib.poll_gmail(self.db, "help@i-mentor.gr", svc=g)
        self.assertEqual((counts["stored"], counts["ignored"]), (2, 1))
        self.assertTrue(all(m.is_read for m in self.db.query(InboxMessage).all()))      # first run → read
        self.assertEqual(g.full_fetches.count("g2"), 0)                                    # ignored mail never fetched in full
        # second run: a new unread mail
        now = int(datetime.utcnow().timestamp() * 1000)
        g.data["g4"] = {"from": "maria@example.gr", "to": "help@i-mentor.gr", "subject": "Ξανά", "labels": ["INBOX", "UNREAD"],
                            "body": "Hello again", "ts_ms": now}
        counts = ib.poll_gmail(self.db, "help@i-mentor.gr", svc=g)
        self.assertEqual(counts["stored"], 1)
        m = self.db.query(InboxMessage).filter_by(external_id="g4").one()
        self.assertFalse(m.is_read)
        self.assertEqual((m.direction, m.lead_id, m.contact, m.mailbox), ("in", self.a.id, "maria@example.gr", "help@i-mentor.gr"))
        self.assertEqual(m.attachments[0]["name"], "a.pdf")
        # idempotent + ignored mail is not re-checked
        counts = ib.poll_gmail(self.db, "help@i-mentor.gr", svc=g)
        self.assertEqual((counts["stored"], counts["checked"]), (0, 0))

    def test_outgoing_stored_with_counterpart(self):
        ib.poll_gmail(self.db, "help@i-mentor.gr", svc=FakeGmail(self.msgs()))
        out = self.db.query(InboxMessage).filter_by(external_id="g3").one()
        self.assertEqual((out.direction, out.contact, out.is_read), ("out", "maria@example.gr", True))

    def test_mailbox_with_dash_is_never_parsed(self):
        mb = "my-help-desk@i-mentor.gr"
        now = int(datetime.utcnow().timestamp() * 1000)
        g = FakeGmail({"18c-ab-12": {"from": "maria@example.gr", "to": mb, "subject": "s", "labels": ["INBOX", "UNREAD"],
                                     "body": "b", "ts_ms": now}}, mailbox=mb)
        ib.poll_gmail(self.db, mb, svc=g)
        m = self.db.query(InboxMessage).one()
        self.assertEqual((m.mailbox, m.external_id), (mb, "18c-ab-12"))


class ReadStateTests(Base_):
    def add(self, d, minutes, read=False, ch="viber", ext=None):
        t = datetime(2026, 1, 1, 12, 0) + timedelta(minutes=minutes)
        m = InboxMessage(lead_id=self.a.id, channel=ch, direction=d, external_id=ext or f"{d}{minutes}", conversation_ref="55",
                         contact="6971234567", text="x", ts=t, is_read=read)
        self.db.add(m)
        self.db.commit()
        return m

    def q(self):
        return ib.thread_filter(self.db, [self.a.id, self.b.id], [])

    def test_mark_read_and_unread_rules(self):
        self.add("in", 1)
        self.add("out", 2, read=True)
        self.add("in", 3)
        self.add("in", 4)
        with mock.patch.object(ib, "_external_mark_read"), mock.patch.object(ib, "_external_mark_unread"):
            self.assertEqual(ib.mark_read(self.db, self.q(), "SOFIA", sync=False), 3)
            self.assertEqual(self.db.query(InboxMessage).filter_by(is_read=False).count(), 0)
            # everything after our last reply (3 and 4)
            self.assertEqual(ib.mark_unread(self.db, self.q(), "SOFIA", sync=False), 2)
            self.assertEqual(sorted(m.external_id for m in self.db.query(InboxMessage).filter_by(is_read=False)), ["in3", "in4"])

    def test_unread_when_we_replied_last_marks_latest_inbound(self):
        self.add("in", 1, read=True)
        self.add("in", 2, read=True)
        self.add("out", 3, read=True)
        ib.mark_unread(self.db, self.q(), "SOFIA", sync=False)
        self.assertEqual([m.external_id for m in self.db.query(InboxMessage).filter_by(is_read=False)], ["in2"])

    def test_external_sync_calls(self):
        self.add("in", 1, ch="viber")
        self.add("in", 2, ch="email", ext="gm-1")
        self.db.query(InboxMessage).filter_by(channel="email").one().mailbox = "my-help@i-mentor.gr"
        self.db.commit()
        with mock.patch.object(ib, "cw_mark_seen") as seen, mock.patch.object(ib, "_gmail_labels") as lab:
            ib._external_mark_read([("viber", "", "55", "in1"), ("email", "my-help@i-mentor.gr", "T", "gm-1")])
        seen.assert_called_once_with("55")
        lab.assert_called_once_with("my-help@i-mentor.gr", ["gm-1"], remove=["UNREAD"])


class SendTests(Base_):
    def test_viber_send_deduplicates_with_webhook_copy_and_moves_status(self):
        with mock.patch.object(ib, "cw_find_or_create_contact", return_value=3), \
             mock.patch.object(ib, "cw_conversation_for_contact", return_value=55), \
             mock.patch.object(ib, "cw_post_message", return_value={"id": 100}):
            ib.send_viber(self.db, self.a, "Καλησπέρα", "SOFIA")
        # the webhook later delivers the same message
        res = ib.ingest_chatwoot_message(self.db, cw_payload(100, "outgoing", "Καλησπέρα"))
        self.db.commit()
        self.assertFalse(res["stored"])
        m = self.db.query(InboxMessage).one()
        self.assertEqual((m.sent_by, m.external_id, m.is_read), ("SOFIA", "100", True))
        self.assertEqual(self.db.get(Lead, self.a.id).status, "ACTIVE")       # NEW LEAD → WORKED

    def test_viber_image_and_reaction(self):
        sent_calls = []

        def fake_post(conv_id, text, file=None, reply_to=None):
            sent_calls.append((text, file, reply_to))
            return {"id": 200 + len(sent_calls), "attachments": [{"file_type": "image", "data_url": "http://cw/img.png"}] if file else []}
        with mock.patch.object(ib, "cw_find_or_create_contact", return_value=3), \
             mock.patch.object(ib, "cw_conversation_for_contact", return_value=55), \
             mock.patch.object(ib, "cw_post_message", side_effect=fake_post):
            img = ib.send_viber(self.db, self.a, "", "SOFIA", file=("a.png", b"\x89PNG", "image/png"))
            react = ib.send_viber(self.db, self.a, "👍", "SOFIA", reply_to="42")
        self.assertEqual(img.attachments[0]["url"], "http://cw/img.png")
        self.assertEqual(img.attachments[0]["type"], "image")
        self.assertEqual(sent_calls[1][2], "42")
        self.assertEqual(react.text, "👍")
        with self.assertRaises(ValueError):
            ib.send_viber(self.db, self.a, "", "SOFIA")           # neither text nor file

    def test_viber_limit(self):
        with self.assertRaises(ValueError):
            ib.send_viber(self.db, self.a, "x" * 1001, "SOFIA")

    def test_email_reply_threading(self):
        now = int(datetime.utcnow().timestamp() * 1000)
        g = FakeGmail({"g1": {"from": "maria@example.gr", "to": "help@i-mentor.gr", "subject": "Ερώτηση",
                              "labels": ["INBOX", "UNREAD"], "body": "Καλημέρα", "ts_ms": now, "thread": "TH1"}})
        ib.poll_gmail(self.db, "help@i-mentor.gr", svc=g)
        sent = {}

        class Svc:
            def users(s): return s
            def messages(s): return s
            def send(s, userId, body):
                sent.update(body)
                return _Exec({"id": "sent1", "threadId": "TH1"})
        with mock.patch.object(ib, "gmail_service", return_value=Svc()):
            row = ib.send_email(self.db, self.a, "Ευχαριστώ", "SOFIA", group=[self.a.id, self.b.id])
        self.assertEqual(sent["threadId"], "TH1")
        raw = base64.urlsafe_b64decode(sent["raw"]).decode("utf-8", errors="replace")
        self.assertIn("In-Reply-To: <g1@x>", raw)
        self.assertIn("References: <g1@x>", raw)
        self.assertEqual(row.subject, "Re: Ερώτηση")
        self.assertIn("Σοφία", row.text)                                     # signature with consultant name
        # the poller later sees our own sent mail → no duplicate
        g.data["sent1"] = {"from": "help@i-mentor.gr", "to": "maria@example.gr", "subject": "Re: Ερώτηση", "labels": ["SENT"],
                               "body": "Ευχαριστώ", "ts_ms": now + 1000, "thread": "TH1"}
        ib.poll_gmail(self.db, "help@i-mentor.gr", svc=g)
        self.assertEqual(self.db.query(InboxMessage).filter_by(external_id="sent1").count(), 1)


class GroupSafetyTests(Base_):
    def test_chain_does_not_merge_strangers(self):
        x = Lead(name="X", phone="6911111111", email="x@a.gr", status="CALL")
        y = Lead(name="Y", phone="6911111111", email="y@a.gr", status="CALL")      # shares phone with X
        z = Lead(name="Z", phone="6922222222", email="y@a.gr", status="CALL")      # shares email with Y only
        self.db.add_all([x, y, z])
        self.db.commit()
        idx = ib.LeadIndex(self.db)
        self.assertEqual(idx.group_of(x.id), sorted([x.id, y.id]))
        self.assertEqual(idx.group_of(z.id), sorted([y.id, z.id]))

    def test_multiple_emails_in_one_field(self):
        m = Lead(name="M", phone="6933333333", email="a@x.gr | b@y.gr", status="CALL")
        self.db.add(m)
        self.db.commit()
        idx = ib.LeadIndex(self.db)
        self.assertEqual(idx.match_email("B@y.gr"), [m.id])
        self.assertEqual(idx.match_email("a@x.gr"), [m.id])

    def test_dummy_tax_id_does_not_merge_clients(self):
        leads = [Lead(name=f"X{i}", phone=f"69000000{i:02d}", status="CALL", extra_fields={"ΑΦΜ": "123456789"}) for i in range(10)]
        self.db.add_all(leads)
        self.db.commit()
        idx = ib.LeadIndex(self.db)
        self.assertEqual(idx.group_of(leads[0].id), [leads[0].id])

    def test_hub_identifier_does_not_merge_clients(self):
        leads = [Lead(name=f"Y{i}", phone=f"69100000{i:02d}", email="shared@x.gr", status="CALL") for i in range(8)]
        self.db.add_all(leads)
        self.db.commit()
        idx = ib.LeadIndex(self.db)
        self.assertEqual(idx.group_of(leads[0].id), [leads[0].id])
        self.assertEqual(len(idx.match_email("shared@x.gr")), 8)       # incoming mail still matches

    def test_reply_goes_to_leads_own_email(self):
        self.a.email = "maria@example.gr"
        now = int(datetime.utcnow().timestamp() * 1000)
        g = FakeGmail({"g1": {"from": "Other <other@x.gr>", "to": "help@i-mentor.gr", "subject": "S", "labels": ["INBOX"],
                              "body": "b", "ts_ms": now, "thread": "T9"}})
        self.c.email = "other@x.gr"
        self.db.commit()
        ib.poll_gmail(self.db, "help@i-mentor.gr", svc=g)                # stored on lead c
        sent = {}

        class Svc:
            def users(s): return s
            def messages(s): return s
            def send(s, userId, body):
                sent.update(body)
                return _Exec({"id": "z", "threadId": "T9"})
        with mock.patch.object(ib, "gmail_service", return_value=Svc()):
            ib.send_email(self.db, self.a, "hi", "SOFIA", group=[self.a.id, self.c.id])
        raw = base64.urlsafe_b64decode(sent["raw"]).decode("utf-8", errors="replace")
        self.assertIn("To: maria@example.gr", raw)


class NewThreadTests(Base_):
    def _setup(self):
        now = int(datetime.utcnow().timestamp() * 1000)
        g = FakeGmail({"g1": {"from": "maria@example.gr", "to": "help@i-mentor.gr", "subject": "Ερώτηση",
                              "labels": ["INBOX"], "body": "x", "ts_ms": now, "thread": "TH1"}})
        ib.poll_gmail(self.db, "help@i-mentor.gr", svc=g)
        sent = {}

        class Svc:
            def users(s): return s
            def messages(s): return s
            def send(s, userId, body):
                sent.update(body)
                return _Exec({"id": "n1", "threadId": "NEW"})
        return sent, Svc()

    def test_changed_subject_starts_new_thread(self):
        sent, svc = self._setup()
        with mock.patch.object(ib, "gmail_service", return_value=svc):
            row = ib.send_email(self.db, self.a, "Νέο θέμα", "SOFIA", subject="Κάτι εντελώς άλλο", group=[self.a.id])
        raw = base64.urlsafe_b64decode(sent["raw"]).decode("utf-8", errors="replace")
        self.assertNotIn("threadId", sent)
        self.assertNotIn("In-Reply-To", raw)
        self.assertEqual(row.subject, "Κάτι εντελώς άλλο")

    def test_same_subject_with_re_stays_in_thread(self):
        sent, svc = self._setup()
        with mock.patch.object(ib, "gmail_service", return_value=svc):
            ib.send_email(self.db, self.a, "Απάντηση", "SOFIA", subject="Re: Ερώτηση", group=[self.a.id])
        self.assertEqual(sent["threadId"], "TH1")


class EndpointTests(Base_):
    """Webhook secret + visibility through the real FastAPI app."""
    def test_webhook_secret(self):
        from fastapi.testclient import TestClient
        import main
        from database import get_db
        main.app.dependency_overrides[get_db] = lambda: self.db
        c = TestClient(main.app)
        with mock.patch.dict(os.environ, {"CHATWOOT_WEBHOOK_SECRET": "s3cret-long"}):
            self.assertEqual(c.post("/inbox/webhook/chatwoot/wrong", json=cw_payload(1, "incoming", "x")).status_code, 404)
            r = c.post("/inbox/webhook/chatwoot/s3cret-long", json=cw_payload(1, "incoming", "x"))
            self.assertEqual(r.status_code, 200)
            self.assertTrue(r.json()["stored"])
        with mock.patch.dict(os.environ, {"CHATWOOT_WEBHOOK_SECRET": ""}):
            self.assertEqual(c.post("/inbox/webhook/chatwoot/", json={}).status_code, 404)
        main.app.dependency_overrides.clear()

    def test_conversation_filter_is_per_channel(self):
        from fastapi.testclient import TestClient
        import main
        from auth_utils import get_current_user
        from database import get_db
        t = datetime(2026, 1, 1, 12, 0)
        self.db.add_all([
            InboxMessage(lead_id=self.a.id, channel="viber", direction="in", external_id="v1", conversation_ref="5",
                         contact="6971234567", text="viber text", ts=t, is_read=False),
            InboxMessage(lead_id=self.a.id, channel="email", direction="in", external_id="e1", mailbox="m@x.gr",
                         contact="maria@example.gr", subject="S", text="email text", ts=t + timedelta(hours=1), is_read=False),
            InboxMessage(lead_id=self.c.id, channel="email", direction="in", external_id="e2", mailbox="m@x.gr",
                         contact="other@x.gr", subject="S", text="only email", ts=t, is_read=True),
        ])
        self.db.commit()
        main.app.dependency_overrides[get_db] = lambda: self.db
        main.app.dependency_overrides[get_current_user] = lambda: "HARIS"
        c = TestClient(main.app)
        try:
            allr = c.get("/inbox/conversations", params={"filter": "all"}).json()
            viber = c.get("/inbox/conversations", params={"filter": "viber"}).json()
            email = c.get("/inbox/conversations", params={"filter": "email"}).json()
        finally:
            main.app.dependency_overrides.clear()
        self.assertEqual(len(allr), 2)
        self.assertEqual(len(viber), 1)                                  # the email-only client disappears
        self.assertEqual((viber[0]["last_channel"], viber[0]["last_snippet"], viber[0]["unread"]), ("viber", "viber text", 1))
        self.assertEqual(len(email), 2)
        top = next(r for r in email if r["lead_id"] == self.a.id)
        self.assertEqual((top["last_channel"], top["last_snippet"]), ("email", "email text"))

    def test_send_media_endpoint(self):
        from fastapi.testclient import TestClient
        import main
        from auth_utils import get_current_user
        from database import get_db
        main.app.dependency_overrides[get_db] = lambda: self.db
        main.app.dependency_overrides[get_current_user] = lambda: "HARIS"
        c = TestClient(main.app)
        try:
            bad = c.post("/inbox/send-media", data={"lead_id": self.a.id, "text": ""},
                         files={"file": ("x.exe", b"MZ", "application/octet-stream")})
            self.assertEqual(bad.status_code, 400)
            with mock.patch.object(ib, "cw_find_or_create_contact", return_value=3), \
                 mock.patch.object(ib, "cw_conversation_for_contact", return_value=55), \
                 mock.patch.object(ib, "cw_post_message", return_value={"id": 300, "attachments": [
                     {"file_type": "image", "data_url": "http://cw/i.png"}]}):
                ok = c.post("/inbox/send-media", data={"lead_id": self.a.id, "text": "Δείτε"},
                            files={"file": ("i.png", b"\x89PNG", "image/png")})
            self.assertEqual(ok.status_code, 200, ok.text)
            self.assertEqual(ok.json()["message"]["attachments"][0]["url"], "http://cw/i.png")
        finally:
            main.app.dependency_overrides.clear()


if __name__ == "__main__":
    unittest.main()
