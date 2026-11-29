import { useState, useEffect, useCallback } from 'react'
import toast from 'react-hot-toast'
import { getFollowupSettings, saveFollowupSettings, getFollowupPreview, sendFollowupTestEmail } from '../api'

const card = 'bg-white rounded-xl border shadow-sm p-5 mb-5'
const input = 'w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500'

export default function FollowupPage() {
  const [s, setS] = useState(null)
  const [consultants, setConsultants] = useState([])
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const r = await getFollowupSettings()
      setS(r.settings); setConsultants(r.consultants || [])
      setPreview(await getFollowupPreview())
    } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα φόρτωσης') }
  }, [])
  useEffect(() => { load() }, [load])

  if (!s) return <div className="p-6 text-gray-400">Φόρτωση…</div>
  const set = (k, v) => setS(prev => ({ ...prev, [k]: v }))

  const save = async (next = s, msg = 'Αποθηκεύτηκε') => {
    setBusy(true)
    try {
      const saved = await saveFollowupSettings(next)
      setS(saved); toast.success(msg)
      setPreview(await getFollowupPreview())
    } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα αποθήκευσης') } finally { setBusy(false) }
  }

  const toggle = async () => {
    if (!s.enabled) {
      const n = preview?.due_now ?? 0
      const days = preview?.days_to_clear ?? 0
      if (!confirm(`Ενεργοποίηση αυτόματων follow-up;\n\nΘα σταλούν μηνύματα (Viber/email) στους πελάτες, ξεκινώντας από τα πιο "ζεστά" leads.\nΜε το σημερινό όριο (${s.daily_cap}/ημέρα) τα ${n} leads που είναι έτοιμα θα καλυφθούν σε ~${days} ημέρες.`)) return
    }
    await save({ ...s, enabled: !s.enabled }, !s.enabled ? 'Ενεργοποιήθηκε' : 'Απενεργοποιήθηκε')
  }

  const test = async (step) => {
    try { const r = await sendFollowupTestEmail(step); toast.success(`Δοκιμαστικό email στάλθηκε στο ${r.sent_to}`) }
    catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') }
  }

  const stepNames = { 0: '#1 (Viber)', 1: '#2 (email)', 2: '#3 (τελικό)' }

  return (
    <div className="max-w-3xl mx-auto p-4 md:p-6">
      <h1 className="text-xl font-bold text-gray-900 mb-1">Αυτόματο Follow-up Leads</h1>
      <p className="text-sm text-gray-500 mb-5">
        Για leads που δεν έχουν καλεστεί ακόμα (status NEW LEAD): έως 3 ευγενικά μηνύματα προς τον έλεγχο επιλεξιμότητας ΕΡΜΗΣ και το ραντεβού με σύμβουλο — πρώτα τα πιο «ζεστά».
      </p>

      {/* Master switch */}
      <div className={`${card} ${s.enabled ? 'border-green-400' : 'border-amber-300'}`}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="font-semibold text-gray-900">{s.enabled ? '🟢 Ενεργό' : '⏸️ Απενεργοποιημένο'}</div>
            <div className="text-xs text-gray-500">Δεν στέλνεται τίποτα όσο είναι απενεργοποιημένο.</div>
          </div>
          <button onClick={toggle} disabled={busy}
            className={`px-4 py-2 rounded-lg text-sm font-semibold text-white ${s.enabled ? 'bg-gray-500 hover:bg-gray-600' : 'bg-green-600 hover:bg-green-700'}`}>
            {s.enabled ? 'Απενεργοποίηση' : 'Ενεργοποίηση'}
          </button>
        </div>
      </div>

      {/* Preview */}
      {preview && (
        <div className={card}>
          <div className="font-semibold text-gray-900 mb-3">Τι είναι έτοιμο να σταλεί τώρα</div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-center">
            <div className="rounded-lg bg-blue-50 p-3"><div className="text-2xl font-bold text-blue-700">{preview.due_now}</div><div className="text-xs text-gray-500">leads σε αναμονή</div></div>
            <div className="rounded-lg bg-red-50 p-3"><div className="text-2xl font-bold text-red-600">{preview.hot_among_due}</div><div className="text-xs text-gray-500">🔥 ζεστά</div></div>
            <div className="rounded-lg bg-gray-50 p-3"><div className="text-2xl font-bold text-gray-700">{preview.sent_today}/{preview.daily_cap}</div><div className="text-xs text-gray-500">σήμερα / όριο</div></div>
            <div className="rounded-lg bg-amber-50 p-3"><div className="text-2xl font-bold text-amber-700">~{preview.days_to_clear ?? 0}</div><div className="text-xs text-gray-500">ημέρες για να καθαρίσει</div></div>
          </div>
          <div className="text-xs text-gray-500 mt-3">
            Ανά βήμα: {Object.entries(preview.by_step).map(([k, v]) => `${stepNames[k]}: ${v}`).join(' · ')}
            {preview.skipped_nothing_to_send > 0 && <> · {preview.skipped_nothing_to_send} παραλείπονται (δεν έχουν link ΕΡΜΗΣ ούτε ραντεβού)</>}
          </div>
          <div className="text-xs text-gray-400 mt-1">Ώρα αποστολής τώρα: {preview.in_window_now ? '✅ μέσα στο παράθυρο' : '⏳ εκτός παραθύρου'}</div>
        </div>
      )}

      {/* Limits */}
      <div className={card}>
        <div className="font-semibold text-gray-900 mb-3">Όρια & χρονισμός</div>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          <label className="text-xs text-gray-500">Μέγιστα leads / ημέρα
            <input type="number" min="1" max="1000" className={input} value={s.daily_cap} onChange={e => set('daily_cap', Number(e.target.value))} /></label>
          <label className="text-xs text-gray-500">Από ώρα (Αθήνα)
            <input type="number" min="0" max="23" className={input} value={s.window_start} onChange={e => set('window_start', Number(e.target.value))} /></label>
          <label className="text-xs text-gray-500">Έως ώρα
            <input type="number" min="1" max="24" className={input} value={s.window_end} onChange={e => set('window_end', Number(e.target.value))} /></label>
          <label className="text-xs text-gray-500">Αναμονή πριν το 1ο follow-up (ημέρες)
            <input type="number" min="0" max="30" className={input} value={s.first_delay_days} onChange={e => set('first_delay_days', Number(e.target.value))} /></label>
          <label className="text-xs text-gray-500">Απόσταση μεταξύ follow-up (ημέρες)
            <input type="number" min="1" max="30" className={input} value={s.gap_days} onChange={e => set('gap_days', Number(e.target.value))} /></label>
          <label className="text-xs text-gray-500">Μόνο leads από (προαιρετικό)
            <input type="date" className={input} value={s.since_date || ''} onChange={e => set('since_date', e.target.value)} /></label>
        </div>
        <p className="text-xs text-gray-400 mt-2">Η Κυριακή δεν στέλνεται ποτέ. Σταματά αυτόματα όταν ο σύμβουλος αλλάξει status ή ο πελάτης επιλέξει «Δεν θέλω ενημερώσεις».</p>
      </div>

      {/* Booking */}
      <div className={card}>
        <div className="font-semibold text-gray-900 mb-1">📅 Ραντεβού με σύμβουλο</div>
        <p className="text-xs text-gray-500 mb-3">Ένα link όπου ο πελάτης διαλέγει ώρα (π.χ. Google Calendar «Σελίδα ραντεβού» ή Calendly). Εμφανίζεται ως κουμπί στα emails και ως σύνδεσμος στα Viber.</p>
        <label className="text-xs text-gray-500">Προεπιλεγμένο link
          <input className={input} placeholder="https://calendar.app.google/…" value={s.booking_url || ''} onChange={e => set('booking_url', e.target.value)} /></label>
        <div className="mt-3 space-y-2">
          <div className="text-xs text-gray-500">Δικό link ανά σύμβουλο (προαιρετικό — υπερισχύει του προεπιλεγμένου):</div>
          {consultants.map(c => (
            <div key={c.id} className="flex items-center gap-2">
              <span className="w-44 text-sm text-gray-700 shrink-0">{c.name}</span>
              <input className={input} placeholder="https://…" value={(s.consultant_booking || {})[String(c.id)] || ''}
                onChange={e => set('consultant_booking', { ...(s.consultant_booking || {}), [String(c.id)]: e.target.value })} />
            </div>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap gap-3 items-center">
        <button onClick={() => save()} disabled={busy} className="px-5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold">Αποθήκευση ρυθμίσεων</button>
        <button onClick={() => test(1)} className="px-4 py-2 rounded-lg border text-sm hover:bg-gray-50">✉️ Στείλε μου δοκιμαστικό email #2</button>
        <button onClick={() => test(2)} className="px-4 py-2 rounded-lg border text-sm hover:bg-gray-50">✉️ Δοκιμαστικό τελικό email</button>
      </div>
      <p className="text-xs text-gray-400 mt-2">Αποθηκεύστε πρώτα, μετά στείλτε δοκιμαστικό: φτάνει μόνο στο email του δικού σας λογαριασμού.</p>
    </div>
  )
}
