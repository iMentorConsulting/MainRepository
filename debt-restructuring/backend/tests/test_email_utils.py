import unittest

from email_utils import emails_of, first_email


class EmailUtilsTests(unittest.TestCase):
    def test_multiple_addresses_in_one_field(self):
        v = "gmatzorakis@atlas-properties.gr | logistirio@atlas-properties.gr"
        self.assertEqual(emails_of(v), ["gmatzorakis@atlas-properties.gr", "logistirio@atlas-properties.gr"])
        self.assertEqual(first_email(v), "gmatzorakis@atlas-properties.gr")

    def test_other_shapes(self):
        self.assertEqual(first_email('"Μαρία" <Maria@Example.GR>'), "maria@example.gr")
        self.assertEqual(first_email("a@x.gr; b@y.gr"), "a@x.gr")
        self.assertEqual(first_email("  "), "")
        self.assertEqual(first_email("όχι email"), "")
        self.assertEqual(first_email(None), "")

    def test_send_gmail_rejects_invalid_recipient_before_any_network_call(self):
        import os
        from unittest import mock
        env = {"SMTP_USER": "help@i-mentor.gr", "GMAIL_CLIENT_ID": "x", "GMAIL_CLIENT_SECRET": "x", "GMAIL_REFRESH_TOKEN": "x"}
        with mock.patch.dict(os.environ, env):
            from routers.cases import _send_gmail as cases_send
            from routers.leads import _send_gmail as leads_send
            for fn in (cases_send, leads_send):
                ok, err = fn("δεν υπάρχει", "s", "b")
                self.assertFalse(ok)
                self.assertIn("Μη έγκυρο email", err)


if __name__ == "__main__":
    unittest.main()
