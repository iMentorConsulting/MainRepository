; ============================================================================
;  i-Mentor — Αναγνώριση εισερχόμενης κλήσης (PhonerLite -> CM)      AutoHotkey v1
;  Όταν χτυπά το PhonerLite, εμφανίζει ΑΜΕΣΩΣ παράθυρο με τον πελάτη και κουμπιά
;  "Άνοιγμα υπόθεσης" / "Άνοιγμα lead" (η υπόθεση έχει πάντα προτεραιότητα).
;  ΡΥΘΜΙΣΗ: βάλτε το προσωπικό σας κλειδί από CM -> Κλήσεις στη γραμμή CM_KEY.
; ============================================================================
#Persistent
#NoEnv
SetTitleMatchMode, 2
DetectHiddenWindows, On

CM_BASE := "https://consult.i-mentor.gr"
CM_KEY  := "ΒΑΛΤΕ_ΕΔΩ_ΤΟ_ΚΛΕΙΔΙ_ΑΠΟ_ΤΗ_ΣΕΛΙΔΑ_ΚΛΗΣΕΙΣ"

lastPhone := ""
urls := []
SetTimer, DetectCallPopup, 250
return

DetectCallPopup:
IfWinExist, ahk_class TAlertDlg
{
    WinGetText, fullText, ahk_class TAlertDlg
    if RegExMatch(fullText, "(\d{10,14})", m)
    {
        if (m1 != lastPhone)
        {
            lastPhone := m1
            ShowCall(m1)
        }
    }
}
else
    lastPhone := ""      ; ώστε ο ίδιος αριθμός να ξαναεμφανιστεί σε επόμενη κλήση
return

; ---------------------------------------------------------------------------
ShowCall(phone)
{
    global CM_BASE, CM_KEY, urls, curPhone
    curPhone := phone
    ; 1) άμεσο παράθυρο με τον αριθμό, ώστε να φαίνεται αμέσως
    BuildGui(phone, "", true)
    ; 2) αναγνώριση από το CM
    resp := HttpPost(CM_BASE . "/api/cm/calls/incoming-text?number=" . phone, CM_KEY)
    BuildGui(phone, resp, false)
}

BuildGui(phone, resp, loading)
{
    global urls, CM_BASE
    urls := []
    Gui, Call:Destroy
    Gui, Call:+AlwaysOnTop +ToolWindow +LastFound
    Gui, Call:Color, FFFFFF
    Gui, Call:Font, s11 Bold, Segoe UI
    Gui, Call:Add, Text, w380, Εισερχόμενη κλήση: %phone%
    Gui, Call:Font, s10 Norm, Segoe UI
    if (loading)
    {
        Gui, Call:Add, Text, w380 cGray, Αναζήτηση πελάτη…
    }
    else if (resp = "")
    {
        Gui, Call:Add, Text, w380 cRed, Δεν υπήρξε απάντηση από το CM (έλεγχος κλειδιού/δικτύου).
    }
    else
    {
        n := 0
        Loop, Parse, resp, `n, `r
        {
            if (A_Index = 1)
            {
                if (A_LoopField != "OK")
                {
                    Gui, Call:Add, Text, w380 cRed, Σφάλμα: %A_LoopField%
                    break
                }
                continue
            }
            f := StrSplit(A_LoopField, "`t")
            if (f.MaxIndex() < 7)
                continue
            n++
            urls[n] := f[7]
            label := (f[1] = "case" ? "ΥΠΟΘΕΣΗ" : "LEAD") . "  —  " . f[3] . "`n" . f[4] . "  ·  " . f[5] . (f[6] != "" ? "  ·  " . f[6] : "")
            Gui, Call:Add, Button, w380 h46 vBtn%n% gOpenItem, %label%
        }
        if (n = 0)
        {
            Gui, Call:Add, Text, w380, Άγνωστος αριθμός — δεν βρέθηκε υπόθεση ή lead.
            Gui, Call:Add, Button, w380 h34 gNewLead, Νέο lead με αυτόν τον αριθμό
        }
    }
    Gui, Call:Add, Button, w380 h26 gCallClose, Κλείσιμο (Esc)
    px := A_ScreenWidth - 420
    Gui, Call:Show, x%px% y60 NoActivate, i-Mentor — Κλήση
    SetTimer, CallClose, -90000
}
return

OpenItem:
RegExMatch(A_GuiControl, "\d+", idx)
Run, % urls[idx]
Gui, Call:Destroy
return

NewLead:
global CM_BASE, CM_KEY, curPhone
u := HttpPost(CM_BASE . "/api/cm/calls/create-lead-text?number=" . curPhone, CM_KEY)
if (u != "")
    Run, %u%
Gui, Call:Destroy
return

CallClose:
CallGuiEscape:
Gui, Call:Destroy
return

; ---------------------------------------------------------------------------
HttpPost(url, key)
{
    try
    {
        http := ComObjCreate("WinHttp.WinHttpRequest.5.1")
        http.SetTimeouts(2000, 3000, 3000, 6000)
        http.Open("POST", url, false)
        http.SetRequestHeader("X-Call-Key", key)
        http.SetRequestHeader("Content-Length", "0")
        http.Send("")
        if (http.Status != 200)
            return "ERR " . http.Status
        return http.ResponseText
    }
    catch e
        return ""
}

; ============================ ΥΠΑΡΧΟΝΤΑ ΣΥΝΤΟΜΕΥΣΕΙΣ ============================
F11::  ; Κλήση αριθμού που έχετε επιλέξει (AnyDesk-friendly)
OldClipboard := ClipboardAll
Clipboard := ""
Send ^c
ClipWait, 1
number := Trim(Clipboard)
Clipboard := OldClipboard

if RegExMatch(number, "^30\d{10}$") {
    number := SubStr(number, 3)
} else if RegExMatch(number, "^\+30\d{10}$") {
    ; keep as is
} else if RegExMatch(number, "^\d{10}$") {
    ; keep as is
} else {
    MsgBox, ⚠️ Invalid phone number format: "%number%"
    return
}

SetTitleMatchMode, 2
DetectHiddenWindows, On
if WinExist("ahk_class TMainForm")
{
    WinActivate
    WinWaitActive, ahk_class TMainForm
    Sleep, 50
    Click 127, 105
    Sleep, 30
    SendInput %number%
    Sleep, 30
    SendInput {Enter}
}
else
{
    MsgBox, ⚠️ PhonerLite window (TMainForm) not found.
}
return
