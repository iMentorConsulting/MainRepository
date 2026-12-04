; ============================================================================
;  i-Mentor - Incoming call recognition (PhonerLite -> CM)          AutoHotkey v1
;  When PhonerLite rings, shows a small window at once with the client and buttons
;  to open the case / lead (case always has priority).
;  SETUP: put your personal key from CM -> Calls page on the CM_KEY line.
;  NOTE: this file is plain ASCII on purpose (Greek texts are \u escapes), so it
;  works whatever encoding Notepad saves it with.
; ============================================================================
#Persistent
#NoEnv
SetTitleMatchMode, 2
DetectHiddenWindows, On

CM_BASE := "https://consult.i-mentor.gr"
CM_KEY  := "PUT_YOUR_KEY_HERE"

lastPhone := ""
curPhone := ""
urlByHwnd := {}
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
    lastPhone := ""
return

; U("...") converts \\uXXXX escapes into real Greek characters
U(s)
{
    out := ""
    pos := 1
    while (p := RegExMatch(s, "\\u([0-9A-Fa-f]{4})", mm, pos))
    {
        out .= SubStr(s, pos, p - pos) . Chr("0x" . mm1)
        pos := p + 6
    }
    return out . SubStr(s, pos)
}

ShowCall(phone)
{
    global CM_BASE, CM_KEY, curPhone
    curPhone := phone
    BuildGui(phone, "", true)
    resp := HttpPost(CM_BASE . "/api/cm/calls/incoming-text?number=" . phone, CM_KEY)
    BuildGui(phone, resp, false)
}

BuildGui(phone, resp, loading)
{
    global urlByHwnd
    urlByHwnd := {}
    Gui, Call:Destroy
    Gui, Call:+AlwaysOnTop +ToolWindow
    Gui, Call:Color, FFFFFF
    Gui, Call:Font, s11 Bold, Segoe UI
    Gui, Call:Add, Text, w380, % U("\u0395\u03B9\u03C3\u03B5\u03C1\u03C7\u03CC\u03BC\u03B5\u03BD\u03B7 \u03BA\u03BB\u03AE\u03C3\u03B7: ") . phone
    Gui, Call:Font, s10 Norm, Segoe UI
    if (loading)
    {
        Gui, Call:Add, Text, w380 cGray, % U("\u0391\u03BD\u03B1\u03B6\u03AE\u03C4\u03B7\u03C3\u03B7 \u03C0\u03B5\u03BB\u03AC\u03C4\u03B7\u2026")
    }
    else if (resp = "")
    {
        Gui, Call:Add, Text, w380 cRed, % U("\u039A\u03B1\u03BC\u03AF\u03B1 \u03B1\u03C0\u03AC\u03BD\u03C4\u03B7\u03C3\u03B7 \u03B1\u03C0\u03CC \u03C4\u03BF CM (\u03AD\u03BB\u03B5\u03B3\u03C7\u03BF\u03C2 \u03BA\u03BB\u03B5\u03B9\u03B4\u03B9\u03BF\u03CD/\u03B4\u03B9\u03BA\u03C4\u03CD\u03BF\u03C5).")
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
                    Gui, Call:Add, Text, w380 cRed, % U("\u03A3\u03C6\u03AC\u03BB\u03BC\u03B1: ") . A_LoopField
                    break
                }
                continue
            }
            f := StrSplit(A_LoopField, "`t")
            if (f.MaxIndex() < 7)
                continue
            n++
            kind := (f[1] = "case") ? U("\u03A5\u03A0\u039F\u0398\u0395\u03A3\u0397") : "LEAD"
            label := kind . "  -  " . f[3] . "`n" . f[4] . "  |  " . f[5]
            if (f[6] != "")
                label .= "  |  " . f[6]
            Gui, Call:Add, Button, w380 h46 gOpenItem HwndhBtn, %label%
            urlByHwnd[hBtn + 0] := f[7]
        }
        if (n = 0)
        {
            Gui, Call:Add, Text, w380, % U("\u0386\u03B3\u03BD\u03C9\u03C3\u03C4\u03BF\u03C2 \u03B1\u03C1\u03B9\u03B8\u03BC\u03CC\u03C2 \u2014 \u03B4\u03B5\u03BD \u03B2\u03C1\u03AD\u03B8\u03B7\u03BA\u03B5 \u03C5\u03C0\u03CC\u03B8\u03B5\u03C3\u03B7 \u03AE lead.")
            Gui, Call:Add, Button, w380 h34 gNewLead, % U("\u039D\u03AD\u03BF lead \u03BC\u03B5 \u03B1\u03C5\u03C4\u03CC\u03BD \u03C4\u03BF\u03BD \u03B1\u03C1\u03B9\u03B8\u03BC\u03CC")
        }
    }
    Gui, Call:Add, Button, w380 h26 gCallClose, % U("\u039A\u03BB\u03B5\u03AF\u03C3\u03B9\u03BC\u03BF (Esc)")
    px := A_ScreenWidth - 420
    Gui, Call:Show, x%px% y60 NoActivate, i-Mentor
    SetTimer, CallClose, -90000
}

OpenItem:
MouseGetPos, , , , ctl, 2
target := urlByHwnd[ctl + 0]
if (target != "")
    Run, %target%
Gui, Call:Destroy
return

NewLead:
u := HttpPost(CM_BASE . "/api/cm/calls/create-lead-text?number=" . curPhone, CM_KEY)
if (SubStr(u, 1, 4) = "http")
    Run, %u%
Gui, Call:Destroy
return

CallClose:
CallGuiEscape:
Gui, Call:Destroy
return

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

; ============================ EXISTING SHORTCUT ============================
F11::  ; dial the selected number with PhonerLite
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
    MsgBox, Invalid phone number format: "%number%"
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
    MsgBox, PhonerLite window (TMainForm) not found.
}
return
