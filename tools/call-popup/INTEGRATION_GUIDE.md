# Incoming-call pop-up — integration guide for the "Εξωδικαστικός" app

Goal: when PhonerLite rings, a small window appears **instantly** on the consultant's PC showing who is
calling, with buttons that open the client's **case** (paying client) or **lead** (prospect) in the app.
Logic is identical to the i-Mentor CM app, which already works in production.

```
PhonerLite rings → AutoHotkey script reads the number from the PhonerLite window
        → HTTPS POST to your app (personal API key) → your app answers in ~100-300 ms
        → script draws the window: [CASE …] [LEAD …] with "Open" buttons
```

You need to build **two small things**: (1) three endpoints in your backend, (2) a way for each user to
get a personal API key. The AutoHotkey script is shared and only needs 3 settings changed.

---

## 1. Endpoints to implement (backend)

All endpoints are `POST`, no body, parameters in the query string, response `text/plain; charset=utf-8`.
Authentication = header `X-Call-Key: <personal key>` (see section 3). Wrong/missing key → HTTP 401.
Base path is configurable in the script (`CM_API`), e.g. `/api/calls`.

### 1.1 `POST {CM_API}/incoming-text?number=6952101541`
Called the moment the phone rings. Response, one line per match:

```
OK
case<TAB>12345<TAB>CLIENT NAME<TAB>Program/service<TAB>Status<TAB>Consultant name<TAB>https://app/cases/12345
lead<TAB>987<TAB>LEAD NAME<TAB>Program<TAB>Status<TAB>Consultant name<TAB>https://app/leads?open=987
```

* First line is always `OK` (anything else is shown to the user as an error text).
* 7 TAB-separated columns: `kind, id, name, program, status, consultant, url`.
* No match at all → only the line `OK`.
* Remove TAB / newline characters from the values.
* `url` must be the full link that opens that case/lead directly in your app.

### 1.2 `POST {CM_API}/create-lead-text?number=6952101541`
Used by the "New lead with this number" button for unknown callers. Create a lead with this phone,
source "Incoming call", assigned to the user that owns the key, and answer **only the URL** of the new lead
(plain text starting with `http`). If a lead/case already exists, answer its URL instead of creating a duplicate.

### 1.3 (recommended) `POST {CM_API}/incoming` — JSON variant, same logic, for future UIs.

---

## 2. Matching rules (must be the same as in CM)

1. **Normalise**: keep digits only, compare the **last 10 digits** (so `+30 695 210 1541`, `306952101541`,
   `695-2101541` all match). If the incoming number has fewer than 10 digits (extensions), return just `OK`.
2. Search **cases** by phone (and by tax-id/ΑΦΜ of the matching leads, so the same client is found even if
   the case has a different phone). Search **leads** by phone (and second phone if you store one).
3. **Cases first** in the response, then leads.
4. **A lead with status "DEAL" (won/converted) is NOT returned when the client has a case** — the user goes
   straight to the case. For any other lead status, return both (case first).
5. Order leads: open ones first (not cancelled/closed), then newest first. Limit ~10 leads, ~6 cases.
6. Performance: **store/index a normalised `phone10` column** (last 10 digits) on cases and leads and query
   it directly — do not scan with regex on every ring. The endpoint should answer in well under 300 ms.

Reference implementation (Python/FastAPI/SQLAlchemy): `backend/calls.py` in the i-Mentor repo
(`lookup()`, `incoming_text()`, `create_lead_text()`).

## 2b. Call log (recommended)
Keep a table `call_events(id, user_id, number, number10, direction, source, matched('case'|'lead'|'none'),
case_id, lead_id, created_at)` and insert one row per ring. **De-duplicate**: the script can fire twice for
one ring, so skip if the same user+number was logged in the last 30 seconds. This later lets you show calls
in the client's timeline.

---

## 3. Personal API key per user
* Add a nullable `call_api_key` column to the users table (random, ≥ 24 chars, e.g. `secrets.token_urlsafe(24)`).
* Add a page/section "Calls" in the app where the logged-in user can see/copy/regenerate **their own** key
  (and the endpoint address). Never show other users' keys.
* The endpoint looks the user up by the key (active users only). Always HTTPS.
* Treat the key like a password: regenerate invalidates the old one.

---

## 4. Setting up each user's PC (5 minutes)
1. Install **AutoHotkey v1.1** (not v2) if it is not already installed.
2. Copy `incoming_call_monitor.ahk` to the PC (it is plain ASCII, no encoding problems).
3. Open it in Notepad and edit the first lines:
   ```
   CM_BASE := "https://YOUR-APP-DOMAIN"
   CM_API  := "/api/calls"              ; the base path of the endpoints from section 1
   CM_KEY  := "<the user's personal key>"
   CANCEL_STATUS := "CANCEL"            ; your status name for cancelled leads (hidden in the window)
   ```
4. Double-click the script. To start it with Windows: put a shortcut in `shell:startup`.
5. Test: call the PhonerLite number from another phone.

The script detects the PhonerLite call window (class `TAlertDlg`, text `caller: <number>`) and posts the
number. It also keeps the old `F11` shortcut (dial the selected number).

### Optional customisation inside the script
* `LeadColor(status)` — maps your lead status names to the colored strip of each card (currently CM statuses;
  unknown statuses are grey).
* Window size/position: `px := A_ScreenWidth - 470`, `y60`, width `440`.

---

## 5. Quick test with curl
```
curl -X POST -H "X-Call-Key: <key>" "https://YOUR-APP-DOMAIN/api/calls/incoming-text?number=6952101541"
```
Expected: `OK` followed by one TAB-separated line per match. Wrong key → `401`.

## 6. Checklist
- [ ] `phone10` normalised + indexed on cases and leads
- [ ] `incoming-text` returns the exact format above (UTF-8, TAB separated, cases first, DEAL leads hidden when a case exists)
- [ ] `create-lead-text` returns a URL
- [ ] personal key per user + page to view/regenerate it
- [ ] call_events log with 30-second de-duplication
- [ ] script configured per PC and tested with a real call
