; ============================================================================
;  i-Mentor - Incoming call recognition (PhonerLite -> Exodikastikos app)          AutoHotkey v1
;  When PhonerLite rings, shows a small window at once with the client and buttons
;  to open the case / lead (case always has priority).
;  SETUP: put your personal key from the app -> Calls page on the CM_KEY line.
;  NOTE: this file is plain ASCII on purpose (Greek texts are \u escapes), so it
;  works whatever encoding Notepad saves it with.
; ============================================================================
#Persistent
#NoEnv
SetTitleMatchMode, 2
DetectHiddenWindows, On

CM_BASE := "https://innovative-nourishment-production-dd3b.up.railway.app"   ; backend of the Exodikastikos app (see Calls page)
CM_API  := "/calls"             ; path of the call endpoints on the server
CM_KEY  := "PUT_YOUR_KEY_HERE"
CANCEL_STATUS := "CANCEL"       ; leads with this status are hidden (shown only as "+N more")

lastPhone := ""
curPhone := ""
urlByHwnd := {}
OnMessage(0x201, "WM_LBUTTONDOWN")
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
    global CM_BASE, CM_API, CM_KEY, curPhone
    curPhone := phone
    BuildGui(phone, "", true)
    resp := HttpPost(CM_BASE . CM_API . "/incoming-text?number=" . phone, CM_KEY)
    BuildGui(phone, resp, false)
}

Cnt(a)
{
    m := a.MaxIndex()
    return m ? m : 0
}

LeadColor(status)
{
    if (status = "HOT")
        return "F97316"
    if (status = "ACTIVE")
        return "16A34A"
    if (status = "WORKED" or status = "CALL")
        return "7C3AED"
    if (status = "NEW LEAD")
        return "2563EB"
    return "9CA3AF"
}

SectionLabel(txt, ByRef y)
{
    Gui, Call:Font, s8 Bold c9CA3AF, Segoe UI
    Gui, Call:Add, Text, x16 y%y% w300 BackgroundTrans, %txt%
    y += 22
}

DrawRow(it, ByRef y, color)
{
    global urlByHwnd
    nm := it.name
    if (StrLen(nm) > 32)
        nm := SubStr(nm, 1, 31) . "..."
    subText := it.prog . "  |  " . it.status
    if (it.agent != "")
        subText .= "  |  " . it.agent
    y2 := y + 22
    Gui, Call:Add, Text, x16 y%y% w4 h44 Background%color%
    Gui, Call:Font, s10 Bold c1F2937, Segoe UI
    Gui, Call:Add, Text, x28 y%y% w300 h20 BackgroundTrans, %nm%
    Gui, Call:Font, s8 Norm c6B7280, Segoe UI
    Gui, Call:Add, Text, x28 y%y2% w300 h20 BackgroundTrans, %subText%
    Gui, Call:Font, s9 Norm cBlack, Segoe UI
    Gui, Call:Add, Button, x336 y%y% w88 h44 gOpenItem HwndhBtn, % U("\u0386\u03BD\u03BF\u03B9\u03B3\u03BC\u03B1")
    urlByHwnd[hBtn + 0] := it.url
    y += 54
}

BuildGui(phone, resp, loading)
{
    global urlByHwnd, CANCEL_STATUS
    urlByHwnd := {}
    Gui, Call:Destroy
    Gui, Call:+AlwaysOnTop +ToolWindow -Caption +Border
    Gui, Call:Color, FFFFFF
    ; header bar
    Gui, Call:Add, Text, x0 y0 w440 h68 Background1E3A5F
    Gui, Call:Font, s8 Bold cB9C7DB, Segoe UI
    Gui, Call:Add, Text, x16 y10 w300 BackgroundTrans, % U("\u0395\u0399\u03A3\u0395\u03A1\u03A7\u039F\u039C\u0395\u039D\u0397 \u039A\u039B\u0397\u03A3\u0397")
    Gui, Call:Font, s17 Bold cFFFFFF, Segoe UI
    Gui, Call:Add, Text, x16 y28 w360 BackgroundTrans, %phone%
    Gui, Call:Font, s14 Norm cFFFFFF, Segoe UI
    Gui, Call:Add, Text, x400 y6 w30 h28 Center BackgroundTrans +0x100 gCallClose, % U("\u00D7")
    y := 84

    cases := []
    leads := []
    canc := []
    err := ""
    if (!loading)
    {
        if (resp = "")
            err := U("\u039A\u03B1\u03BC\u03AF\u03B1 \u03B1\u03C0\u03AC\u03BD\u03C4\u03B7\u03C3\u03B7 \u03B1\u03C0\u03CC \u03C4\u03BF CM (\u03AD\u03BB\u03B5\u03B3\u03C7\u03BF\u03C2 \u03BA\u03BB\u03B5\u03B9\u03B4\u03B9\u03BF\u03CD/\u03B4\u03B9\u03BA\u03C4\u03CD\u03BF\u03C5).")
        else
        {
            Loop, Parse, resp, `n, `r
            {
                if (A_Index = 1)
                {
                    if (A_LoopField != "OK")
                        err := A_LoopField
                    continue
                }
                f := StrSplit(A_LoopField, "`t")
                if (f.MaxIndex() < 7)
                    continue
                it := {kind: f[1], name: f[3], prog: f[4], status: f[5], agent: f[6], url: f[7]}
                if (f[1] = "case")
                    cases.Push(it)
                else if (f[5] = CANCEL_STATUS)
                    canc.Push(it)
                else
                    leads.Push(it)
            }
        }
    }

    if (loading)
    {
        Gui, Call:Font, s10 Norm c6B7280, Segoe UI
        Gui, Call:Add, Text, x16 y%y% w400, % U("\u0391\u03BD\u03B1\u03B6\u03AE\u03C4\u03B7\u03C3\u03B7 \u03C0\u03B5\u03BB\u03AC\u03C4\u03B7\u2026")
        y += 30
    }
    else if (err != "")
    {
        Gui, Call:Font, s10 Norm cDC2626, Segoe UI
        Gui, Call:Add, Text, x16 y%y% w408, %err%
        y += 40
    }
    else
    {
        if (cases.MaxIndex() = "" and leads.MaxIndex() = "")
        {
            leads := canc
            canc := []
        }
        shown := 0
        total := Cnt(cases) + Cnt(leads) + Cnt(canc)
        if (cases.MaxIndex() != "")
        {
            SectionLabel(U("\u03A5\u03A0\u039F\u0398\u0395\u03A3\u0395\u0399\u03A3 (\u03A0\u0395\u039B\u0391\u03A4\u0397\u03A3)"), y)
            for i, it in cases
            {
                if (i > 4)
                    break
                DrawRow(it, y, "16A34A")
                shown++
            }
        }
        if (leads.MaxIndex() != "")
        {
            SectionLabel("LEADS", y)
            for i, it in leads
            {
                if (i > 3)
                    break
                DrawRow(it, y, LeadColor(it.status))
                shown++
            }
        }
        if (shown = 0)
        {
            Gui, Call:Font, s10 Norm c1F2937, Segoe UI
            Gui, Call:Add, Text, x16 y%y% w408, % U("\u0386\u03B3\u03BD\u03C9\u03C3\u03C4\u03BF\u03C2 \u03B1\u03C1\u03B9\u03B8\u03BC\u03CC\u03C2 \u2014 \u03B4\u03B5\u03BD \u03B2\u03C1\u03AD\u03B8\u03B7\u03BA\u03B5 \u03C5\u03C0\u03CC\u03B8\u03B5\u03C3\u03B7 \u03AE lead.")
            y += 30
            Gui, Call:Font, s10 Bold cBlack, Segoe UI
            Gui, Call:Add, Button, x16 y%y% w408 h40 gNewLead, % U("+ \u039D\u03AD\u03BF lead \u03BC\u03B5 \u03B1\u03C5\u03C4\u03CC\u03BD \u03C4\u03BF\u03BD \u03B1\u03C1\u03B9\u03B8\u03BC\u03CC")
            y += 52
        }
        else
        {
            more := total - shown
            if (more > 0)
            {
                Gui, Call:Font, s8 Norm c9CA3AF, Segoe UI
                Gui, Call:Add, Text, x16 y%y% w408, % "+ " . more . U(" \u03B1\u03BA\u03CC\u03BC\u03B7 (\u03B1\u03BA\u03C5\u03C1\u03C9\u03BC\u03AD\u03BD\u03B1 \u03AE \u03C0\u03B1\u03BB\u03B1\u03B9\u03CC\u03C4\u03B5\u03C1\u03B1) \u2014 \u03B4\u03B5\u03AF\u03C4\u03B5 \u03C4\u03B1 \u03C3\u03C4\u03BF CM")
                y += 24
            }
        }
    }
    px := A_ScreenWidth - 470
    h := y + 8
    Gui, Call:Show, x%px% y60 w440 h%h% NoActivate, i-Mentor
    SetTimer, CallClose, -90000
}

; allow dragging the window by its header
WM_LBUTTONDOWN()
{
    if (A_Gui != "Call")
        return
    CoordMode, Mouse, Window
    MouseGetPos, mx, my
    if (my < 68 and mx < 396)
    {
        Gui, Call:+LastFound
        PostMessage, 0xA1, 2
    }
}

OpenItem:
MouseGetPos, , , , ctl, 2
target := urlByHwnd[ctl + 0]
if (target != "")
    Run, %target%
Gui, Call:Destroy
return

NewLead:
u := HttpPost(CM_BASE . CM_API . "/create-lead-text?number=" . curPhone, CM_KEY)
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
