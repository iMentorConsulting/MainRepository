# LEADER Google Sheet ↔ Logistis

Env vars (Railway, server-side only):
- `LEADER_SHEET_API_TOKEN` — Bearer token used by the Sheet (generate: `openssl rand -hex 32`)
- `LEADER_SHEET_WEBHOOK_URL` — Apps Script Web App URL (…/exec)
- `LEADER_SHEET_WEBHOOK_SECRET` — shared secret ≥32 chars, same value in the Apps Script (`openssl rand -hex 32`)

DB: run `npx prisma db push` (new table `LeaderEvaluationDocument`).

Endpoints
- `POST /api/integrations/leader/evaluation` (multipart: afm, service, program_selection, file; headers `Authorization: Bearer …`, `X-Idempotency-Key`) → `{"ok":true,"document_id":"…"}`. `service` must be the exact Logistis program title (422 otherwise).
- `GET /api/integrations/leader/programs` (Bearer) → exact titles of the LEADER programs.
- Deep link `/leader/continue?afm=…&document_id=…` (staff login) → business page (opens the «Ενημέρωση & Επόμενα Βήματα» email with the PDF attached) or the new-business form with the ΑΦΜ prefilled.
- On send, Logistis POSTs `offer.sent` to the Apps Script URL (3 attempts, redirects followed); result is shown in the modal, stored on the document and in webhook logs (`leader-sheet-offer-sent`).
