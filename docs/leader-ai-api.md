# Logistis — LEADER AI API (τεχνική τεκμηρίωση)

Base URL: `https://logistis.i-mentor.gr`

## Authentication
Header σε κάθε κλήση: `Authorization: Bearer <LEADER_AI_API_TOKEN>`
Το token ισχύει **μόνο** για τα endpoints αυτού του εγγράφου (business, programs, assessment). Δεν δίνει πρόσβαση στα endpoints του LEADER Sheet (παραλαβή PDF), σε έγγραφα προγραμμάτων, κανόνες επιλεξιμότητας, κριτήρια ή οδηγίες Ερμή. Η τιμή παραδίδεται με ασφαλές κανάλι και δεν μπαίνει ποτέ σε URL.

Όλες οι απαντήσεις είναι JSON με πεδίο `ok` (true/false). Σε σφάλμα: `{"ok":false,"error":"…"}`.

---
## 1. Business API

### GET /api/integrations/leader/business?afm=123456789
Επιστρέφει **μόνο** υπάρχουσα επιχείρηση (δεν καλεί ΑΑΔΕ).

200:
```json
{
  "ok": true,
  "created": false,
  "business": {
    "business_id": "clx…",
    "afm": "123456789",
    "name": "ΠΑΠΑΔΟΠΟΥΛΟΣ ΑΕ",
    "commercial_title": "TAVERNA NIKOS",
    "legal_form": "ΑΝΩΝΥΜΗ ΕΤΑΙΡΕΙΑ",
    "start_date": "2015-03-12",
    "status": { "active": true, "stop_date": null, "deactivation_flag": "1", "description": "ΕΝΕΡΓΟΣ ΑΦΜ" },
    "address": { "street": "ΑΓΙΟΥ ΝΙΚΟΛΑΟΥ", "number": "12", "postal_code": "71202", "area": "ΗΡΑΚΛΕΙΟ" },
    "tax_office": "ΗΡΑΚΛΕΙΟΥ",
    "main_kad": { "code": "56101011", "description": "Εστιατόρια", "kind": 1, "kind_description": "ΚΥΡΙΑ" },
    "secondary_kads": [
      { "code": "56301001", "description": "Καφετέριες", "kind": 2, "kind_description": "ΔΕΥΤΕΡΕΥΟΥΣΑ" }
    ]
  }
}
```
404: `{"ok":false,"error":"Δεν υπάρχει επιχείρηση με αυτό το ΑΦΜ"}`

### POST /api/integrations/leader/business
Επιστρέφει την υπάρχουσα επιχείρηση· αν δεν υπάρχει, κάνει **μία** αναζήτηση στην ΑΑΔΕ και τη δημιουργεί.
Request: `{"afm":"123456789"}` (Content-Type: application/json)
- 200: υπήρχε ήδη (`"created": false`)
- 201: δημιουργήθηκε (`"created": true`) — ίδια δομή `business` με το GET. Δεν τρέχει matching και δεν στέλνει τίποτα στον πελάτη.
- 502: η ΑΑΔΕ δεν επέστρεψε στοιχεία

Σημ.: Δεν περιλαμβάνονται υποκαταστήματα, δήμος/οικισμός ως ξεχωριστά πεδία, οικονομικά ή απασχόληση (δεν υπάρχουν στη βάση). Το `area` είναι η «περιοχή» της ΑΑΔΕ.

---
## 2. Programs API (υπάρχον)

### GET /api/integrations/leader/programs
Δέχεται και το `LEADER_AI_API_TOKEN`. Επιστρέφει μόνο τα προγράμματα κατηγορίας LEADER.
```json
{ "ok": true, "programs": [ { "id": "clx…", "title": "LEADER Ηρακλείου", "active": true } ] }
```
(Το `id` είναι το Program ID που χρησιμοποιείται στο Assessment API.)

---
## 3. Assessment API

### POST /api/integrations/leader/assessment
Αποθηκεύει ξεχωριστή εγγραφή αξιολόγησης. Δεν επηρεάζει το υπάρχον matching.
Headers: `Authorization`, `Content-Type: application/json`, `X-Idempotency-Key: <σταθερό κλειδί ανά αξιολόγηση, ≤200 χαρ.>` (συνιστάται· χωρίς αυτό κάθε κλήση δημιουργεί νέα εγγραφή)

Request:
```json
{
  "afm": "123456789",
  "program_id": "clx…",
  "subintervention": "1.5 Μεταποίηση – τουρισμός",
  "priority": "A",
  "summary": "Ισχυρή συνάφεια με την υποπαρέμβαση 1.5…",
  "result": { "any": "json object", "score_breakdown": [], "model": "gpt-…" },
  "source": "openai-leader-v1"
}
```
- Υποχρεωτικά: `afm` (9 ψηφία), `program_id` (υπαρκτό Logistis ID), `result` (JSON object, ≤500KB).
- Προαιρετικά: `subintervention`, `summary` (≤20.000 χαρ.), `source`, `priority` ∈ `A | B | C | PENDING | INELIGIBLE`.
- Η επιχείρηση **δεν** χρειάζεται να υπάρχει ήδη (η εγγραφή κρατά το ΑΦΜ).

201: `{"ok":true,"assessment_id":"clx…"}`
Επανυποβολή με ίδιο `X-Idempotency-Key`: 200 `{"ok":true,"assessment_id":"<το ίδιο>","duplicate":true}` (χωρίς νέα εγγραφή).

### GET /api/integrations/leader/assessment?afm=123456789&program_id=clx…
Επιστρέφει έως 50 εγγραφές (νεότερες πρώτα). Το `program_id` είναι προαιρετικό.
```json
{ "ok": true, "assessments": [ { "assessment_id": "clx…", "afm": "123456789", "program_id": "clx…", "subintervention": "1.5…", "priority": "A", "summary": "…", "result": {}, "source": "openai-leader-v1", "created_at": "2026-12-05T09:12:00.000Z" } ] }
```

---
## Κωδικοί σφαλμάτων
| HTTP | Σημασία |
|---|---|
| 400 | άκυρο/λείπει πεδίο (afm όχι 9 ψηφία, λείπει program_id/result, άκυρο priority, άκυρο JSON) |
| 401 | λάθος ή λείπει token |
| 404 | (GET business) άγνωστο ΑΦΜ |
| 409 | `X-Idempotency-Key` ήδη χρησιμοποιημένο για άλλο ΑΦΜ/πρόγραμμα |
| 413 | πολύ μεγάλο `result` |
| 422 | `program_id` δεν υπάρχει |
| 429 | υπέρβαση ορίου κλήσεων· header `Retry-After` (δευτερόλεπτα) |
| 500 | σφάλμα διακομιστή |
| 502 | η ΑΑΔΕ δεν απάντησε (POST business) |

## Όρια συχνότητας (ανά διακομιστή, παράθυρο 60 δευτ.)
| Endpoint | Όριο/λεπτό |
|---|---|
| GET business | 120 |
| POST business (ΑΑΔΕ) | 30 |
| POST assessment | 60 |
| GET assessment | 120 |
Σε 429, περίμενε `Retry-After` δευτερόλεπτα και ξαναδοκίμασε (με το ίδιο X-Idempotency-Key στο POST assessment).
Σημείωση: η ΑΑΔΕ έχει και δικό της όριο· ο Logistis αποφεύγει νέα αναζήτηση για ίδιο ΑΦΜ μέσα σε 7 ημέρες.
