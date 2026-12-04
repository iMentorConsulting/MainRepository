'use client'
import { useEffect, useState } from 'react'
import { useSession } from 'next-auth/react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { LogoUploader } from '@/components/shared/logo-uploader'
import { CheckCircle, XCircle, Mail, Settings, Image as ImageIcon, Shield, Download, Lock, Banknote, ListChecks } from 'lucide-react'
import Link from 'next/link'

export default function SettingsPage() {
  const { data: session } = useSession()

  // New consultant (σύμβουλος) account — the consultant sets their own password via emailed link.
  const [consName, setConsName] = useState('')
  const [consEmail, setConsEmail] = useState('')
  const [consBusy, setConsBusy] = useState(false)
  const [consResult, setConsResult] = useState<{ ok: boolean; text: string; link?: string } | null>(null)
  async function createConsultant() {
    setConsBusy(true)
    setConsResult(null)
    try {
      const res = await fetch('/api/admin/consultants', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: consName, email: consEmail }) })
      const d = await res.json()
      if (res.ok) {
        setConsResult({ ok: true, text: d.emailSent ? `Ο λογαριασμός δημιουργήθηκε και στάλθηκε email στο ${d.email}.` : `Ο λογαριασμός δημιουργήθηκε, αλλά το email ΔΕΝ στάλθηκε — δώστε τον σύνδεσμο χειροκίνητα.`, link: d.setPasswordUrl })
        setConsName(''); setConsEmail('')
      } else {
        setConsResult({ ok: false, text: d.error || 'Σφάλμα' })
      }
    } catch {
      setConsResult({ ok: false, text: 'Σφάλμα δικτύου' })
    } finally {
      setConsBusy(false)
    }
  }

  // Ερμής conversations cut off by the token cap (last 48h) — preview, pick, send "continue".
  type CapCand = { tokenId: string; businessName: string; afm: string | null; programTitle: string; email: string | null; phone: string | null; lastActivityAt: string; tokenUsage: number; lastClientMessage: string }
  const [capList, setCapList] = useState<CapCand[] | null>(null)
  const [capSel, setCapSel] = useState<Set<string>>(new Set())
  const [capBusy, setCapBusy] = useState(false)
  const [capMsg, setCapMsg] = useState<string[]>([])
  async function loadCap() {
    setCapBusy(true); setCapMsg([])
    try {
      const res = await fetch('/api/admin/ermis-cap-resume')
      const d = await res.json()
      setCapList(d.candidates || [])
      setCapSel(new Set())
    } finally { setCapBusy(false) }
  }
  async function sendCap() {
    if (!capSel.size || !window.confirm(`Αποστολή μηνύματος σε ${capSel.size} πελάτες;`)) return
    setCapBusy(true)
    try {
      const res = await fetch('/api/admin/ermis-cap-resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tokenIds: Array.from(capSel) }) })
      const d = await res.json()
      setCapMsg((d.results || []).map((r: any) => `${r.name}: ${r.status}`))
      setCapList(null)
    } finally { setCapBusy(false) }
  }

  // LEADER programs: list + apply Ερμής instruction files (docs/leader-instructions).
  const [leaderOut, setLeaderOut] = useState<string>('')
  const [leaderBusy, setLeaderBusy] = useState(false)
  const [dbSyncOut, setDbSyncOut] = useState('')
  const [dbSyncBusy, setDbSyncBusy] = useState(false)
  async function runDbSync() {
    setDbSyncBusy(true); setDbSyncOut('')
    try {
      const res = await fetch('/api/admin/db-sync', { method: 'POST' })
      const d = await res.json().catch(() => ({}))
      setDbSyncOut(res.ok ? `${d.ok ? 'ΕΤΟΙΜΟ — όλα εντάξει.' : 'Υπήρξαν σφάλματα:'}\n${(d.results || []).join('\n')}` : (d.error || 'Σφάλμα'))
    } catch { setDbSyncOut('Σφάλμα δικτύου') }
    setDbSyncBusy(false)
  }
  async function leaderCall(kind: 'list' | 'dry' | 'apply') {
    if (kind === 'apply' && !window.confirm('Εφαρμογή των οδηγιών LEADER στα προγράμματα;')) return
    setLeaderBusy(true)
    try {
      const res = kind === 'list'
        ? await fetch('/api/admin/leader-programs')
        : await fetch('/api/admin/leader-programs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dryRun: kind === 'dry' }) })
      setLeaderOut(JSON.stringify(await res.json(), null, 2))
    } finally { setLeaderBusy(false) }
  }

  const [smtpTest, setSmtpTest] = useState<'idle' | 'loading' | 'ok' | 'fail'>('idle')
  const [smtpError, setSmtpError] = useState('')
  const [imentorLogoUrl, setImentorLogoUrl] = useState<string | null>(null)
  const [logistisLogoUrl, setLogistisLogoUrl] = useState<string | null>(null)
  const [logoSaving, setLogoSaving] = useState(false)
  const [logoSaved, setLogoSaved] = useState(false)

  const [aadeUser, setAadeUser] = useState('')
  const [aadePass, setAadePass] = useState('')
  const [aadeCallerAfm, setAadeCallerAfm] = useState('')
  const [aadePassSet, setAadePassSet] = useState(false)
  const [aadeSaving, setAadeSaving] = useState(false)
  const [aadeSaved, setAadeSaved] = useState(false)
  const [aadeError, setAadeError] = useState('')

  const [dypa, setDypa] = useState({
    dypaInitialFeeCents: 15000, dypaRecurringFeeCents: 5000, dypaIbanHolderName: '',
    dypaIbanPiraeus: '', dypaIbanEurobank: '', dypaIbanAlpha: '',
  })
  const [dypaSaving, setDypaSaving] = useState(false)
  const [dypaSaved, setDypaSaved] = useState(false)

  useEffect(() => {
    fetch('/api/settings/logo').then(r => r.json()).then(d => {
      setImentorLogoUrl(d.imentorLogoUrl || null)
      setLogistisLogoUrl(d.logistisLogoUrl || null)
    })
    if (session?.user?.role === 'ADMIN') {
      fetch('/api/settings/aade').then(r => r.json()).then(d => {
        setAadeUser(d.aadeUser || '')
        setAadeCallerAfm(d.aadeCallerAfm || '')
        setAadePassSet(d.aadePassSet || false)
      })
      fetch('/api/settings/dypa').then(r => r.json()).then(d => setDypa(d))
    }
  }, [session])

  async function saveDypa(e: React.FormEvent) {
    e.preventDefault()
    setDypaSaving(true)
    setDypaSaved(false)
    const res = await fetch('/api/settings/dypa', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dypa),
    })
    setDypaSaving(false)
    if (res.ok) setDypaSaved(true)
  }

  async function saveImentorLogo(dataUrl: string | null) {
    setImentorLogoUrl(dataUrl)
    setLogoSaving(true)
    setLogoSaved(false)
    try {
      await fetch('/api/settings/logo', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imentorLogoUrl: dataUrl }),
      })
      setLogoSaved(true)
    } finally {
      setLogoSaving(false)
    }
  }

  async function saveLogistisLogo(dataUrl: string | null) {
    setLogistisLogoUrl(dataUrl)
    setLogoSaving(true)
    setLogoSaved(false)
    try {
      await fetch('/api/settings/logo', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logistisLogoUrl: dataUrl }),
      })
      setLogoSaved(true)
    } finally {
      setLogoSaving(false)
    }
  }

  async function saveAade(e: React.FormEvent) {
    e.preventDefault()
    setAadeSaving(true)
    setAadeSaved(false)
    setAadeError('')
    const res = await fetch('/api/settings/aade', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aadeUser, aadePass, aadeCallerAfm }),
    })
    setAadeSaving(false)
    if (res.ok) {
      const d = await res.json()
      setAadePassSet(d.aadePassSet)
      setAadePass('')
      setAadeSaved(true)
    } else {
      setAadeError('Σφάλμα αποθήκευσης')
    }
  }

  async function testSmtp() {
    setSmtpTest('loading')
    setSmtpError('')
    const res = await fetch('/api/settings/smtp-test', { method: 'POST' })
    if (res.ok) {
      setSmtpTest('ok')
    } else {
      const data = await res.json().catch(() => ({}))
      setSmtpError(data.error || '')
      setSmtpTest('fail')
    }
  }

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Ρυθμίσεις</h1>
        <p className="text-gray-500 mt-1">Διαχείριση παραμέτρων I-MENTOR Portal</p>
      </div>

      {session?.user?.role === 'ADMIN' && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Shield size={18} className="text-blue-600" />
              Διαπιστευτήρια ΑΑΔΕ / TAXISnet (GSIS)
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-gray-500 mb-4">
              Τα διαπιστευτήρια αυτά χρησιμοποιούνται για αναζήτηση επιχειρήσεων μέσω της Υπηρεσίας Αναζήτησης Βασικών Στοιχείων Μητρώου Επιχειρήσεων της ΑΑΔΕ.
              Δημιουργήστε <strong>Ειδικό Κωδικό</strong> στο TAXISnet για την εφαρμογή «Αναζήτηση Βασικών Στοιχείων Μητρώου Επιχειρήσεων».
            </p>
            <form onSubmit={saveAade} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Input
                  label="TAXISnet Username (Όνομα Χρήστη)"
                  value={aadeUser}
                  onChange={e => setAadeUser(e.target.value)}
                  placeholder="π.χ. WW1089396U158"
                  helperText="Το 'Όνομα Χρήστη στο TAXISnet' του Ειδικού Κωδικού"
                />
                <Input
                  label="ΑΦΜ Εκκαλούντος"
                  value={aadeCallerAfm}
                  onChange={e => setAadeCallerAfm(e.target.value)}
                  placeholder="π.χ. 110739500"
                  helperText="Το ΑΦΜ με το οποίο εκδόθηκε ο κωδικός"
                />
              </div>
              <Input
                label={aadePassSet ? 'Νέος Κωδικός Πρόσβασης TAXISnet (αφήστε κενό για να διατηρήσετε τον υπάρχοντα)' : 'Κωδικός Πρόσβασης TAXISnet'}
                type="password"
                value={aadePass}
                onChange={e => setAadePass(e.target.value)}
                placeholder={aadePassSet ? '••••••••' : 'Εισάγετε κωδικό TAXISnet'}
                helperText={aadePassSet ? '✓ Κωδικός έχει ήδη αποθηκευτεί' : 'Ο κωδικός αποθηκεύεται κρυπτογραφημένα'}
              />
              {aadeError && <p className="text-sm text-red-600">{aadeError}</p>}
              <div className="flex items-center gap-3">
                <Button type="submit" loading={aadeSaving}>
                  Αποθήκευση Διαπιστευτηρίων
                </Button>
                {aadeSaved && <span className="text-sm text-green-600 flex items-center gap-1"><CheckCircle size={14} /> Αποθηκεύτηκε!</span>}
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {session?.user?.role === 'ADMIN' && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Banknote size={18} className="text-emerald-600" />
              Τιμολόγηση & Τραπεζικοί Λογαριασμοί ΔΥΠΑ
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-gray-500 mb-4">
              Ρυθμίσεις χρέωσης και IBAN που εμφανίζονται στη φόρμα ανάθεσης πρόσληψης ανέργου ΔΥΠΑ (αρχική προκαταβολή & αμοιβή παρακολούθησης ανά δίμηνο).
            </p>
            <form onSubmit={saveDypa} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Input
                  label="Αρχική Προκαταβολή Υποβολής (σε λεπτά €)"
                  type="number"
                  value={dypa.dypaInitialFeeCents}
                  onChange={e => setDypa(d => ({ ...d, dypaInitialFeeCents: parseInt(e.target.value) || 0 }))}
                  helperText="π.χ. 15000 = €150,00"
                />
                <Input
                  label="Αμοιβή Παρακολούθησης ανά Δίμηνο (σε λεπτά €)"
                  type="number"
                  value={dypa.dypaRecurringFeeCents}
                  onChange={e => setDypa(d => ({ ...d, dypaRecurringFeeCents: parseInt(e.target.value) || 0 }))}
                  helperText="π.χ. 5000 = €50,00"
                />
              </div>
              <Input
                label="Δικαιούχος Λογαριασμού"
                value={dypa.dypaIbanHolderName}
                onChange={e => setDypa(d => ({ ...d, dypaIbanHolderName: e.target.value }))}
              />
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <Input label="IBAN Τράπεζα Πειραιώς" value={dypa.dypaIbanPiraeus} onChange={e => setDypa(d => ({ ...d, dypaIbanPiraeus: e.target.value }))} />
                <Input label="IBAN Eurobank" value={dypa.dypaIbanEurobank} onChange={e => setDypa(d => ({ ...d, dypaIbanEurobank: e.target.value }))} />
                <Input label="IBAN Alpha Bank" value={dypa.dypaIbanAlpha} onChange={e => setDypa(d => ({ ...d, dypaIbanAlpha: e.target.value }))} />
              </div>
              <div className="flex items-center gap-3">
                <Button type="submit" loading={dypaSaving}>Αποθήκευση Ρυθμίσεων ΔΥΠΑ</Button>
                {dypaSaved && <span className="text-sm text-green-600 flex items-center gap-1"><CheckCircle size={14} /> Αποθηκεύτηκε!</span>}
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {session?.user?.role === 'ADMIN' && <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Mail size={18} />
            SMTP Email
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input label="SMTP Host" defaultValue={process.env.SMTP_HOST || ''} disabled helperText="Ρυθμίζεται μέσω .env" />
            <Input label="SMTP Port" defaultValue="587" disabled />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input label="SMTP User" defaultValue="" disabled helperText="Ρυθμίζεται μέσω .env" />
            <Input label="From Address" defaultValue="noreply@i-mentor.gr" disabled />
          </div>
          <div className="flex items-center gap-3">
            <Button variant="outline" onClick={testSmtp} loading={smtpTest === 'loading'}>
              Δοκιμή Σύνδεσης SMTP
            </Button>
            {smtpTest === 'ok' && (
              <span className="flex items-center gap-1 text-green-600 text-sm"><CheckCircle size={16} />Επιτυχία!</span>
            )}
            {smtpTest === 'fail' && (
              <span className="flex items-center gap-1 text-red-600 text-sm">
                <XCircle size={16} />
                Αποτυχία σύνδεσης{smtpError ? `: ${smtpError}` : ''}
              </span>
            )}
          </div>
        </CardContent>
      </Card>}

      {session?.user?.role === 'ADMIN' && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ImageIcon size={18} />
              Λογότυπο I-MENTOR
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-gray-500">
              Το λογότυπο εμφανίζεται στο πάνω μέρος των email καμπανιών προς τους πελάτες, αντί του κειμένου «iMENTOR CONSULTING».
            </p>
            <LogoUploader label="Λογότυπο I-MENTOR (PNG, transparent)" value={imentorLogoUrl} onChange={saveImentorLogo} />
            {logoSaving && <span className="text-xs text-gray-400">Αποθήκευση...</span>}
            {!logoSaving && logoSaved && <span className="text-xs text-green-600">Αποθηκεύτηκε ✓</span>}
          </CardContent>
        </Card>
      )}

      {session?.user?.role === 'ADMIN' && (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Download size={18} className="text-blue-600" />
            Εξαγωγή Δεδομένων (GDPR Άρθρο 20)
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-gray-500">
            Κατεβάστε όλα τα δεδομένα επιχειρήσεων που διαχειρίζεστε σε μορφή Excel. Αυτό το αρχείο περιλαμβάνει ΑΦΜ, στοιχεία επικοινωνίας, ΚΑΔ και ιστορικό καμπανιών.
          </p>
          <Button variant="outline" onClick={() => window.open('/api/export/businesses', '_blank')}>
            <Download size={16} className="mr-2" />
            Εξαγωγή Επιχειρήσεων (.xlsx)
          </Button>
        </CardContent>
      </Card>
      )}

      {session?.user?.role === 'ADMIN' && <Card>
        <CardHeader><CardTitle className="flex items-center gap-2"><ListChecks size={18} />Ενημέρωση βάσης για νέες λειτουργίες</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-gray-500">Δημιουργεί τα νέα πεδία/πίνακες (έγγραφα LEADER, ξεχωριστό % υλοποίησης, «υπό ίδρυση»). Μόνο προσθέτει, δεν σβήνει τίποτα, και μπορεί να πατηθεί με ασφάλεια όσες φορές θέλετε.</p>
          <Button onClick={runDbSync} disabled={dbSyncBusy}>{dbSyncBusy ? 'Εκτέλεση…' : 'Ενημέρωση βάσης'}</Button>
          {dbSyncOut && <pre className="text-xs bg-gray-50 border rounded-lg p-3 overflow-auto max-h-60 whitespace-pre-wrap">{dbSyncOut}</pre>}
        </CardContent>
      </Card>}

      {session?.user?.role === 'ADMIN' && <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ListChecks size={18} />
            Οδηγίες Ερμή για LEADER
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-gray-500">Λίστα των προγραμμάτων LEADER και εφαρμογή των αρχείων οδηγιών (docs/leader-instructions) στο πεδίο «Ειδικές οδηγίες Ερμή» του κάθε προγράμματος. Η «Προεπισκόπηση» δεν αλλάζει τίποτα.</p>
          <div className="flex gap-2 flex-wrap">
            <Button variant="outline" onClick={() => leaderCall('list')} disabled={leaderBusy}>Λίστα LEADER</Button>
            <Button variant="outline" onClick={() => leaderCall('dry')} disabled={leaderBusy}>Προεπισκόπηση εφαρμογής</Button>
            <Button onClick={() => leaderCall('apply')} disabled={leaderBusy}>Εφαρμογή οδηγιών</Button>
          </div>
          {leaderOut && <pre className="text-xs bg-gray-50 border rounded-lg p-3 overflow-auto max-h-80 whitespace-pre-wrap">{leaderOut}</pre>}
        </CardContent>
      </Card>}

      {session?.user?.role === 'ADMIN' && <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Mail size={18} />
            Συνομιλίες Ερμή που κόπηκαν από το όριο
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-gray-500">Εμφανίζει συνομιλίες των τελευταίων 2 ημερών που έκλεισαν με το μήνυμα «φτάσαμε στο όριο», δεν έχουν συνεχιστεί, δεν έχουν δημιουργήσει υπόθεση και ο πελάτης δεν έχει αρνηθεί. Επιλέγετε εσείς σε ποιους θα σταλεί email/Viber με σύνδεσμο συνέχισης.</p>
          <Button variant="outline" onClick={loadCap} disabled={capBusy}>{capBusy ? 'Αναζήτηση…' : 'Εύρεση συνομιλιών'}</Button>
          {capList && capList.length === 0 && <p className="text-sm text-gray-500">Δεν βρέθηκαν συνομιλίες.</p>}
          {capList && capList.length > 0 && (
            <div className="space-y-2">
              {capList.map(c => (
                <label key={c.tokenId} className="flex gap-3 items-start border rounded-lg p-3 text-sm cursor-pointer">
                  <input type="checkbox" className="mt-1" checked={capSel.has(c.tokenId)} onChange={e => setCapSel(prev => { const n = new Set(prev); e.target.checked ? n.add(c.tokenId) : n.delete(c.tokenId); return n })} />
                  <span className="space-y-0.5">
                    <span className="block font-medium">{c.businessName}{c.afm ? ` · ΑΦΜ ${c.afm}` : ''} — {c.programTitle}</span>
                    <span className="block text-xs text-gray-500">{new Date(c.lastActivityAt).toLocaleString('el-GR')} · {c.email || 'χωρίς email'} · {c.phone || 'χωρίς τηλέφωνο'}</span>
                    <span className="block text-xs text-gray-600">Τελευταίο μήνυμα πελάτη: «{c.lastClientMessage}»</span>
                  </span>
                </label>
              ))}
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => setCapSel(new Set(capList.filter(c => c.email || c.phone).map(c => c.tokenId)))}>Επιλογή όλων</Button>
                <Button onClick={sendCap} disabled={capBusy || capSel.size === 0}>Αποστολή ({capSel.size})</Button>
              </div>
            </div>
          )}
          {capMsg.length > 0 && <div className="text-sm bg-emerald-50 text-emerald-800 rounded-lg px-3 py-2 space-y-0.5">{capMsg.map((m, i) => <div key={i}>{m}</div>)}</div>}
        </CardContent>
      </Card>}

      {session?.user?.role === 'ADMIN' && <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield size={18} />
            Νέος Σύμβουλος
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-gray-500">Δημιουργεί λογαριασμό με ρόλο σύμβουλος. Ο σύμβουλος λαμβάνει email με σύνδεσμο για να ορίσει μόνος του τον κωδικό του. Γράψτε το όνομα ως «Επώνυμο Όνομα» (π.χ. Βαρδιάμπασης Μάνος).</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input placeholder="Επώνυμο Όνομα" value={consName} onChange={e => setConsName(e.target.value)} />
            <Input placeholder="email@i-mentor.gr" type="email" value={consEmail} onChange={e => setConsEmail(e.target.value)} />
          </div>
          <Button onClick={createConsultant} disabled={consBusy || !consName.trim() || !consEmail.trim()}>
            {consBusy ? 'Δημιουργία…' : 'Δημιουργία συμβούλου'}
          </Button>
          {consResult && (
            <div className={`text-sm rounded-lg px-3 py-2 ${consResult.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>
              {consResult.text}
              {consResult.link && <div className="mt-1 break-all text-xs">Σύνδεσμος ορισμού κωδικού (72 ώρες): <span className="font-mono">{consResult.link}</span></div>}
            </div>
          )}
        </CardContent>
      </Card>}

      {session?.user?.role === 'ADMIN' && <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Settings size={18} />
            Γενικές Ρυθμίσεις
          </CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="space-y-3 text-sm">
            <div className="flex justify-between py-2 border-b border-gray-100">
              <dt className="text-gray-500">Εφαρμογή</dt>
              <dd className="font-medium">I-MENTOR Portal</dd>
            </div>
            <div className="flex justify-between py-2 border-b border-gray-100">
              <dt className="text-gray-500">Έκδοση</dt>
              <dd>0.1.0</dd>
            </div>
            <div className="flex justify-between py-2 border-b border-gray-100">
              <dt className="text-gray-500">GDPR Unsubscribe</dt>
              <dd className="text-green-600">Ενεργό</dd>
            </div>
            <div className="flex justify-between py-2 border-b border-gray-100">
              <dt className="text-gray-500">Audit Logging</dt>
              <dd className="text-green-600">Ενεργό</dd>
            </div>
            <div className="flex justify-between py-2">
              <dt className="text-gray-500">Νομικά / Ασφάλεια</dt>
              <dd className="flex gap-3">
                <Link href="/security" className="text-blue-600 hover:underline flex items-center gap-1"><Lock size={12} />Ασφάλεια</Link>
                <Link href="/privacy" className="text-blue-600 hover:underline">Απόρρητο</Link>
                <Link href="/terms" className="text-blue-600 hover:underline">Όροι</Link>
              </dd>
            </div>
          </dl>
        </CardContent>
      </Card>}
    </div>
  )
}
