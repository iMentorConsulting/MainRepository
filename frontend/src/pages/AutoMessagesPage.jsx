import { useState, useEffect, useCallback } from 'react'
import toast from 'react-hot-toast'
import RichTextEditor from '../components/RichTextEditor'
import { getAutoRules, createAutoRule, updateAutoRule, deleteAutoRule, getAutoRulePreview, testAutoRule, duplicateAutoRule } from '../api'

const UNITS = [['minutes', 'λεπτά', 1], ['hours', 'ώρες', 60], ['days', 'ημέρες', 1440]]
const splitDelay = (m) => {
  if (m && m % 1440 === 0) return { v: m / 1440, u: 'days' }
  if (m && m % 60 === 0) return { v: m / 60, u: 'hours' }
  return { v: m || 0, u: 'minutes' }
}
const delayLabel = (m) => { const { v, u } = splitDelay(m); return `${v} ${UNITS.find(x => x[0] === u)[1]}` }
const CH = { email: '✉️ Email', viber: '💜 Viber', both: '✉️💜 Email + Viber' }

const BLANK = {
  name: '', enabled: false, programs: [], statuses: ['NEW LEAD'], delay_minutes: 1440, channel: 'email',
  email_subject: '', email_html: '<p>Αγαπητέ/ή {{name}},</p><p>…</p>', use_template: true, viber_text: '',
  stop_on_reply: true, respect_window: true, max_overdue_days: 3, daily_cap: 100, since_date: '', until_date: '',
}

function Chip({ on, onClick, children }) {
  return <button type="button" onClick={onClick} className={`px-2.5 py-1 rounded-full text-xs border ${on ? 'bg-violet-100 border-violet-400 text-violet-700 font-semibold' : 'bg-white border-gray-300 text-gray-600'}`}>{children}</button>
}

function RuleEditor({ rule, meta, onClose, onSaved }) {
  const isNew = !rule.id
  const [f, setF] = useState({ ...BLANK, ...rule, since_date: '', until_date: rule.created_before ? rule.created_before.slice(0, 10) : '' })
  const d0 = splitDelay(f.delay_minutes)
  const [delayV, setDelayV] = useState(d0.v)
  const [delayU, setDelayU] = useState(d0.u)
  const [busy, setBusy] = useState(false)
  const set = (k, v) => setF(p => ({ ...p, [k]: v }))
  const toggle = (k, v) => setF(p => ({ ...p, [k]: p[k].includes(v) ? p[k].filter(x => x !== v) : [...p[k], v] }))

  const payload = () => ({ ...f, delay_minutes: Math.round(Number(delayV || 0) * UNITS.find(x => x[0] === delayU)[2]) })
  const save = async () => {
    setBusy(true)
    try {
      const saved = isNew ? await createAutoRule(payload()) : await updateAutoRule(rule.id, payload())
      toast.success('Αποθηκεύτηκε'); onSaved(saved); return saved
    } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα αποθήκευσης') } finally { setBusy(false) }
  }
  const test = async (channel) => {
    const saved = await save()
    if (!saved) return
    try { const r = await testAutoRule(saved.id, channel); toast.success(`Δοκιμαστικό στάλθηκε στο ${r.sent_to}`) }
    catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') }
  }

  const showEmail = f.channel === 'email' || f.channel === 'both'
  const showViber = f.channel === 'viber' || f.channel === 'both'

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-3 overflow-y-auto">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-3xl my-4">
        <div className="flex items-center p-4 border-b">
          <h2 className="font-bold text-gray-900">{isNew ? 'Νέος κανόνας' : `Κανόνας: ${rule.name}`}</h2>
          <button onClick={onClose} className="ml-auto text-gray-400 hover:text-gray-700">✕</button>
        </div>
        <div className="p-4 space-y-5">
          <label className="block text-xs text-gray-500">Όνομα κανόνα
            <input className="w-full border rounded-lg px-3 py-2 text-sm" value={f.name} onChange={e => set('name', e.target.value)} placeholder="π.χ. Μικροπιστώσεις — μετά από 1 ημέρα" /></label>

          <div>
            <div className="text-xs text-gray-500 mb-1">Προγράμματα (καμία επιλογή = όλα)</div>
            <div className="flex flex-wrap gap-2">{meta.programs.map(p => <Chip key={p} on={f.programs.includes(p)} onClick={() => toggle('programs', p)}>{p}</Chip>)}</div>
          </div>

          <div>
            <div className="text-xs text-gray-500 mb-1">Πότε στέλνεται: μετά τη δημιουργία του lead</div>
            <div className="flex items-center gap-2">
              <input type="number" min="0" className="w-24 border rounded-lg px-3 py-2 text-sm" value={delayV} onChange={e => setDelayV(e.target.value)} />
              <select className="border rounded-lg px-3 py-2 text-sm" value={delayU} onChange={e => setDelayU(e.target.value)}>
                {UNITS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </div>
          </div>

          <div>
            <div className="text-xs text-gray-500 mb-1">Στέλνεται μόνο αν, εκείνη τη στιγμή, το lead είναι σε status:</div>
            <div className="flex flex-wrap gap-2">{meta.statuses.map(s => <Chip key={s} on={f.statuses.includes(s)} onClick={() => toggle('statuses', s)}>{s}</Chip>)}</div>
            <div className="text-[11px] text-gray-400 mt-1">Αν το lead έχει αλλάξει status (π.χ. CANCEL) πριν περάσει ο χρόνος και το status δεν είναι επιλεγμένο, δεν στέλνεται τίποτα.</div>
          </div>

          <div>
            <div className="text-xs text-gray-500 mb-1">Κανάλι</div>
            <div className="flex gap-2">{Object.entries(CH).map(([k, l]) => <Chip key={k} on={f.channel === k} onClick={() => set('channel', k)}>{l}</Chip>)}</div>
          </div>

          {showEmail && (
            <div className="space-y-2 border rounded-lg p-3 bg-amber-50/30">
              <div className="font-semibold text-sm">✉️ Email (HTML)</div>
              <input className="w-full border rounded-lg px-3 py-2 text-sm" value={f.email_subject} onChange={e => set('email_subject', e.target.value)} placeholder="Θέμα email (μπορείτε να βάλετε {{name}}, {{program}}…)" />
              <RichTextEditor value={f.email_html} onChange={v => set('email_html', v)} />
              <label className="flex items-center gap-2 text-xs text-gray-600"><input type="checkbox" checked={f.use_template} onChange={e => set('use_template', e.target.checked)} /> Να μπει μέσα στο πρότυπο i-Mentor (λογότυπο, τηλέφωνο, υπογραφή)</label>
              <div className="text-[11px] text-gray-400">Σε κάθε email προστίθεται αυτόματα σύνδεσμος «Δεν θέλω άλλες ενημερώσεις».</div>
              <button type="button" onClick={() => test('email')} disabled={busy} className="text-xs border rounded-lg px-3 py-1.5 hover:bg-white">✉️ Στείλε μου δοκιμαστικό email</button>
            </div>
          )}

          {showViber && (
            <div className="space-y-2 border rounded-lg p-3 bg-violet-50/30">
              <div className="font-semibold text-sm">💜 Viber (απλό κείμενο)</div>
              <textarea rows={4} maxLength={900} className="w-full border rounded-lg px-3 py-2 text-sm" value={f.viber_text} onChange={e => set('viber_text', e.target.value)} placeholder="Γεια σας {{first_name}}! …" />
              <div className="text-[11px] text-gray-400">{(f.viber_text || '').length}/900 · Μεταβλητές: {'{{name}} {{first_name}} {{program}} {{consultant}} {{phone}} {{afm}}'} · προστίθεται σύνδεσμος διακοπής.</div>
              <button type="button" onClick={() => test('viber')} disabled={busy} className="text-xs border rounded-lg px-3 py-1.5 hover:bg-white">💜 Στείλε μου δοκιμαστικό Viber</button>
            </div>
          )}

          <details className="border rounded-lg p-3">
            <summary className="text-sm font-semibold cursor-pointer">Προχωρημένες ρυθμίσεις</summary>
            <div className="mt-3 grid grid-cols-2 gap-3 text-xs text-gray-600">
              <label className="flex items-center gap-2 col-span-2"><input type="checkbox" checked={f.stop_on_reply} onChange={e => set('stop_on_reply', e.target.checked)} /> Να μη στέλνεται σε πελάτες που έχουν ήδη απαντήσει (Viber/email)</label>
              <label className="flex items-center gap-2 col-span-2"><input type="checkbox" checked={f.respect_window} onChange={e => set('respect_window', e.target.checked)} /> Μόνο εντός ωραρίου αποστολής (10:00–19:00, όχι Κυριακές)</label>
              <label>Μέγιστη καθυστέρηση (ημέρες): <input type="number" min="0" max="730" className="w-20 border rounded px-2 py-1 ml-1" value={f.max_overdue_days} onChange={e => set('max_overdue_days', Number(e.target.value))} /></label>
              <label>Μέγιστα ανά ημέρα: <input type="number" min="1" max="1000" className="w-20 border rounded px-2 py-1 ml-1" value={f.daily_cap} onChange={e => set('daily_cap', Number(e.target.value))} /></label>
              {rule.active_from && (
                <div className="col-span-2 text-[11px] text-gray-500 bg-gray-50 rounded p-2">
                  Ισχύει σήμερα για leads που δημιουργήθηκαν <b>από {new Date(rule.effective_from || rule.active_from).toLocaleString('el-GR')}</b>
                  {rule.created_before ? <> και <b>πριν από {new Date(rule.created_before).toLocaleDateString('el-GR')}</b></> : null}.
                  {rule.limited_by_overdue && (
                    <div className="mt-1 text-orange-700 bg-orange-50 rounded p-1.5">
                      ⚠ Ο κανόνας είναι ορισμένος για leads από <b>{new Date(rule.active_from).toLocaleDateString('el-GR')}</b>, αλλά η «Μέγιστη καθυστέρηση» ({f.max_overdue_days} ημ.) αφήνει έξω τα παλαιότερα.
                      Για να συμπεριληφθούν όλα, βάλτε Μέγιστη καθυστέρηση <button type="button" className="underline font-semibold" onClick={() => set('max_overdue_days', Math.min(730, rule.suggested_overdue_days))}>{Math.min(730, rule.suggested_overdue_days)} ημέρες</button>.
                    </div>
                  )}
                </div>
              )}
              <label className="col-span-2">Μόνο leads που δημιουργήθηκαν <b>πριν</b> από: <input type="date" className="border rounded px-2 py-1 ml-1" value={f.until_date} onChange={e => set('until_date', e.target.value)} />
                <div className="text-[11px] text-gray-400 mt-1">Χρήσιμο για κανόνα «παλιών leads», ώστε να μην επικαλύπτεται με τον κανόνα των νέων leads. Κενό = χωρίς όριο.</div></label>
              <label className="col-span-2">Να περιλαμβάνει και leads που δημιουργήθηκαν από: <input type="date" className="border rounded px-2 py-1 ml-1" value={f.since_date} onChange={e => set('since_date', e.target.value)} />
                <div className="text-[11px] text-gray-400 mt-1">Κενό = μόνο νέα leads από τη στιγμή που ενεργοποιείτε τον κανόνα. Αν βάλετε παλιά ημερομηνία, αυξήστε και τη «μέγιστη καθυστέρηση», αλλιώς τα παλιά leads θα αγνοηθούν.</div></label>
            </div>
          </details>

          <label className="flex items-center gap-2 text-sm font-semibold"><input type="checkbox" checked={f.enabled} onChange={e => set('enabled', e.target.checked)} /> Ενεργός κανόνας</label>
        </div>
        <div className="flex gap-2 justify-end p-4 border-t">
          <button onClick={onClose} className="px-4 py-2 rounded-lg border text-sm">Άκυρο</button>
          <button onClick={async () => { const s = await save(); if (s) onClose() }} disabled={busy} className="px-5 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold">Αποθήκευση</button>
        </div>
      </div>
    </div>
  )
}

export default function AutoMessagesPage() {
  const [data, setData] = useState(null)
  const [editing, setEditing] = useState(null)
  const [stats, setStats] = useState({})

  const load = useCallback(async () => {
    try { setData(await getAutoRules()) } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα φόρτωσης') }
  }, [])
  useEffect(() => { load() }, [load])

  const loadStats = async (id) => { try { setStats(s => ({ ...s, [id]: null })); const p = await getAutoRulePreview(id); setStats(s => ({ ...s, [id]: p })) } catch { /* ignore */ } }

  // r = ο κανόνας με την ΤΡΕΧΟΥΣΑ κατάσταση· ο διακόπτης τον αντιστρέφει.
  const toggleEnabled = async (r) => {
    const turnOn = !r.enabled
    if (turnOn && !confirm(`Ενεργοποίηση του κανόνα «${r.name}»;\n\nΘα στέλνονται μηνύματα σε νέα leads που ταιριάζουν, μετά από ${delayLabel(r.delay_minutes)}.`)) return
    try { await updateAutoRule(r.id, { ...r, enabled: turnOn, since_date: '' }); toast.success(turnOn ? 'Ο κανόνας ενεργοποιήθηκε' : 'Ο κανόνας απενεργοποιήθηκε'); load() }
    catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') }
  }
  const remove = async (r) => { if (confirm(`Διαγραφή του κανόνα «${r.name}»;`)) { await deleteAutoRule(r.id); load() } }

  if (!data) return <div className="p-6 text-gray-400">Φόρτωση…</div>
  const meta = { programs: data.programs, statuses: data.statuses }

  return (
    <div className="max-w-4xl mx-auto p-4 md:p-6">
      <div className="flex items-center mb-1">
        <h1 className="text-xl font-bold text-gray-900">Αυτόματα μηνύματα</h1>
        <button onClick={() => setEditing({})} className="ml-auto px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold">＋ Νέος κανόνας</button>
      </div>
      <p className="text-sm text-gray-500 mb-4">
        Κάθε κανόνας στέλνει email (HTML) και/ή Viber σε νέα leads ενός προγράμματος, μετά από χρόνο που ορίζετε, <b>μόνο αν το lead είναι ακόμα στα status που διαλέγετε</b>.
        Ένας κανόνας στέλνει <b>μία φορά</b> ανά lead και αγγίζει μόνο leads που δημιουργούνται μετά την ενεργοποίησή του.
      </p>
      {data.rules.length === 0 && <div className="bg-white border rounded-xl p-8 text-center text-gray-400 text-sm">Δεν υπάρχουν κανόνες ακόμα. Πατήστε «Νέος κανόνας».</div>}
      <div className="space-y-3">
        {data.rules.map(r => (
          <div key={r.id} className={`bg-white rounded-xl border p-4 ${r.enabled ? 'border-green-300' : ''}`}>
            <div className="flex items-start gap-3">
              <div className="min-w-0">
                <div className="font-semibold text-gray-900">{r.name}</div>
                <div className="text-xs text-gray-500 mt-0.5">
                  {CH[r.channel]} · <b>{delayLabel(r.delay_minutes)}</b> μετά τη δημιουργία · status: {r.statuses.join(', ')}
                </div>
                <div className="flex flex-wrap gap-1 mt-1">
                  {(r.programs.length ? r.programs : ['Όλα τα προγράμματα']).map(p => <span key={p} className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">{p}</span>)}
                </div>
                <div className="text-[11px] text-gray-400 mt-1">Στάλθηκαν: {r.sent_total} συνολικά · {r.sent_today} σήμερα</div>
              </div>
              <div className="ml-auto flex flex-col items-end gap-1 shrink-0">
                <button onClick={() => toggleEnabled(r)} title={r.enabled ? 'Πατήστε για απενεργοποίηση' : 'Πατήστε για ενεργοποίηση'} className="flex items-center gap-2">
                  <span className={`text-xs font-bold ${r.enabled ? 'text-green-700' : 'text-gray-500'}`}>{r.enabled ? 'ΕΝΕΡΓΟΣ' : 'ΑΝΕΝΕΡΓΟΣ'}</span>
                  <span className={`relative inline-block w-11 h-6 rounded-full transition-colors ${r.enabled ? 'bg-green-500' : 'bg-gray-300'}`}>
                    <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all ${r.enabled ? 'left-[22px]' : 'left-0.5'}`} />
                  </span>
                </button>
                <div className="flex gap-2 text-xs">
                  <button onClick={() => setEditing(r)} className="text-blue-600 hover:underline">Επεξεργασία</button>
                  <button onClick={() => loadStats(r.id)} className="text-gray-600 hover:underline">Στατιστικά</button>
                  <button onClick={async () => { try { await duplicateAutoRule(r.id); toast.success('Δημιουργήθηκε αντίγραφο (απενεργοποιημένο)'); load() } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') } }} className="text-gray-600 hover:underline">Αντιγραφή</button>
                  <button onClick={() => remove(r)} className="text-red-500 hover:underline">Διαγραφή</button>
                </div>
              </div>
            </div>
            {stats[r.id] && (
              <div className="mt-3 border-t pt-3 text-xs text-gray-600">
                <div className="flex flex-wrap gap-4">
                  <span>⏳ Έτοιμα να σταλούν τώρα: <b>{stats[r.id].due_now}</b></span>
                  <span>🕐 Αναμένουν τον χρόνο τους: <b>{stats[r.id].waiting}</b></span>
                  <span>✅ Σήμερα: <b>{stats[r.id].sent_today}</b></span>
                </div>
                {stats[r.id].respect_window && (
                  <div className={`mt-1 ${stats[r.id].in_window_now ? 'text-green-700' : 'text-amber-700'}`}>
                    {stats[r.id].in_window_now ? '✅ Είμαστε μέσα στο ωράριο αποστολής' : `⏸️ Τώρα είμαστε εκτός ωραρίου αποστολής (${stats[r.id].window}, όχι Κυριακές) — τα μηνύματα στέλνονται όταν ανοίξει το ωράριο.`}
                  </div>
                )}
                {stats[r.id].upcoming?.length > 0 && (
                  <div className="mt-2">
                    <div className="font-semibold text-gray-700 mb-0.5">🗓️ Πότε θα σταλούν (επόμενα 15)</div>
                    <div className="space-y-0.5 max-h-44 overflow-y-auto">
                      {stats[r.id].upcoming.map((u, i) => (
                        <div key={i}>{new Date(u.planned_at).toLocaleString('el-GR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} — {u.name} <span className="text-gray-400">({u.program})</span></div>
                      ))}
                    </div>
                  </div>
                )}
                {stats[r.id].recent.length > 0 && (
                  <div className="mt-2 space-y-0.5 max-h-40 overflow-y-auto">
                    {stats[r.id].recent.map((x, i) => (
                      <div key={i}>{new Date(x.at).toLocaleString('el-GR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} — {x.name} {x.email ? '✉️' : ''}{x.viber ? '💜' : ''} <span className={x.status === 'sent' ? 'text-green-600' : 'text-amber-600'}>{x.status || '…'}</span>{x.error ? <span className="text-red-500"> ({x.error})</span> : null}</div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
      {editing && <RuleEditor rule={editing} meta={meta} onClose={() => setEditing(null)} onSaved={() => load()} />}
    </div>
  )
}
