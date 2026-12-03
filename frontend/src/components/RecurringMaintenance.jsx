import { useEffect, useState } from 'react'
import {
  getMaintenanceSchedules, createMaintenanceSchedule, updateMaintenanceSchedule,
  deleteMaintenanceSchedule, markMaintenanceDone, getMaintenanceLogs, deleteMaintenanceLog,
  sendMaintenanceRemindersNow,
} from '../api'
import {
  PlusIcon, PencilSquareIcon, TrashIcon, XMarkIcon, CheckCircleIcon, ClockIcon, EnvelopeIcon,
} from '@heroicons/react/24/outline'
import toast from 'react-hot-toast'

const UNITS = { day: 'Ημέρες', week: 'Εβδομάδες', month: 'Μήνες', year: 'Έτη' }
const STATE = {
  overdue:  { label: d => `Εκπρόθεσμη ${Math.abs(d)} ημ.`, chip: 'bg-red-100 text-red-700 border-red-300', card: 'border-red-300 bg-red-50' },
  due:      { label: () => 'Σήμερα', chip: 'bg-red-100 text-red-700 border-red-300', card: 'border-red-300 bg-red-50' },
  soon:     { label: d => `Σε ${d} ημ.`, chip: 'bg-amber-100 text-amber-800 border-amber-300', card: 'border-amber-300 bg-amber-50' },
  ok:       { label: d => `Σε ${d} ημ.`, chip: 'bg-green-100 text-green-700 border-green-300', card: 'border-gray-200 bg-white' },
  inactive: { label: () => 'Ανενεργή', chip: 'bg-gray-100 text-gray-500 border-gray-300', card: 'border-gray-200 bg-gray-50 opacity-70' },
}
const PRESETS = [
  { title: 'Ετήσια απολύμανση / μυοκτονία', frequency_value: 1, frequency_unit: 'year', category: 'Γενικά', remind_days_before: 14 },
  { title: 'Καθαρισμός φίλτρων νερού', frequency_value: 1, frequency_unit: 'month', category: 'Υδραυλικός', remind_days_before: 5 },
  { title: 'Service κλιματιστικών', frequency_value: 6, frequency_unit: 'month', category: 'AC / Κλιματισμός', remind_days_before: 14 },
  { title: 'Έλεγχος πυροσβεστήρων', frequency_value: 1, frequency_unit: 'year', category: 'Ασφάλεια / Κλειδαριές', remind_days_before: 30 },
  { title: 'Καθαρισμός φίλτρου πισίνας', frequency_value: 1, frequency_unit: 'week', category: 'Πισίνα', remind_days_before: 1 },
  { title: 'Service θερμοσίφωνα / λέβητα', frequency_value: 1, frequency_unit: 'year', category: 'Υδραυλικός', remind_days_before: 21 },
]
const fmt = (iso) => iso ? new Date(iso + 'T00:00:00').toLocaleDateString('el-GR') : '—'
const today = () => new Date().toISOString().slice(0, 10)
const eur = (n) => `€${Math.round(n || 0).toLocaleString('el-GR')}`

function addInterval(iso, value, unit) {
  const d = new Date(iso + 'T00:00:00')
  if (unit === 'day') d.setDate(d.getDate() + value)
  else if (unit === 'week') d.setDate(d.getDate() + 7 * value)
  else {
    const months = value * (unit === 'year' ? 12 : 1)
    const day = d.getDate()
    d.setDate(1); d.setMonth(d.getMonth() + months)
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
    d.setDate(Math.min(day, last))
  }
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function Modal({ title, onClose, children }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end md:items-center justify-center p-0 md:p-4">
      <div className="bg-white w-full md:max-w-lg rounded-t-2xl md:rounded-2xl shadow-xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b sticky top-0 bg-white z-10">
          <h3 className="font-bold text-gray-800">{title}</h3>
          <button onClick={onClose} aria-label="Κλείσιμο"><XMarkIcon className="h-5 w-5 text-gray-500" aria-hidden="true" /></button>
        </div>
        {children}
      </div>
    </div>
  )
}

function ScheduleModal({ schedule, units, categories, onClose, onSaved }) {
  const [form, setForm] = useState(schedule?.id ? {
    ...schedule, unit_id: schedule.unit_id ? String(schedule.unit_id) : '',
  } : {
    unit_id: '', title: '', category: 'Γενικά', description: '', frequency_value: 1, frequency_unit: 'month',
    next_due: today(), remind_days_before: 7, assignee: '', notify_email: '', is_active: true,
  })
  const [saving, setSaving] = useState(false)
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))

  const submit = async (e) => {
    e.preventDefault()
    if (!form.title.trim()) return toast.error('Δώστε τίτλο')
    setSaving(true)
    try {
      const payload = {
        unit_id: form.unit_id ? parseInt(form.unit_id) : null, title: form.title, category: form.category,
        description: form.description, frequency_value: parseInt(form.frequency_value) || 1,
        frequency_unit: form.frequency_unit, next_due: form.next_due,
        remind_days_before: parseInt(form.remind_days_before) || 0, assignee: form.assignee,
        notify_email: form.notify_email, is_active: form.is_active,
      }
      if (schedule?.id) await updateMaintenanceSchedule(schedule.id, payload)
      else await createMaintenanceSchedule(payload)
      toast.success('Αποθηκεύτηκε')
      onSaved()
    } catch (err) { toast.error(err.response?.data?.detail || 'Σφάλμα') } finally { setSaving(false) }
  }

  return (
    <Modal title={schedule?.id ? 'Επεξεργασία τακτικής συντήρησης' : 'Νέα τακτική συντήρηση'} onClose={onClose}>
      <form onSubmit={submit} className="p-5 space-y-4">
        {!schedule?.id && (
          <div>
            <p className="label">Γρήγορη επιλογή</p>
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map(p => (
                <button type="button" key={p.title} onClick={() => setForm(f => ({ ...f, ...p }))}
                  className="text-xs px-2 py-1 rounded-full border border-gray-300 text-gray-600 hover:border-blue-400 hover:text-blue-700">
                  {p.title}
                </button>
              ))}
            </div>
          </div>
        )}
        <div>
          <label className="label">Τίτλος *</label>
          <input className="input" placeholder="π.χ. Καθαρισμός φίλτρων νερού" value={form.title}
            onChange={e => set('title', e.target.value)} required />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label">Μονάδα</label>
            <select className="input" value={form.unit_id} onChange={e => set('unit_id', e.target.value)}>
              <option value="">Όλες οι μονάδες / κοινόχρηστα</option>
              {units.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Κατηγορία</label>
            <select className="input" value={form.category} onChange={e => set('category', e.target.value)}>
              {categories.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <div>
            <label className="label">Κάθε</label>
            <input type="number" min="1" max="365" className="input" value={form.frequency_value}
              onChange={e => set('frequency_value', e.target.value)} />
          </div>
          <div className="col-span-2">
            <label className="label">Περίοδος</label>
            <select className="input" value={form.frequency_unit} onChange={e => set('frequency_unit', e.target.value)}>
              {Object.entries(UNITS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label">{schedule?.id ? 'Επόμενη ημερομηνία' : 'Πρώτη / επόμενη ημερομηνία'}</label>
            <input type="date" className="input" value={form.next_due} onChange={e => set('next_due', e.target.value)} required />
          </div>
          <div>
            <label className="label">Υπενθύμιση πριν (ημέρες)</label>
            <input type="number" min="0" max="365" className="input" value={form.remind_days_before}
              onChange={e => set('remind_days_before', e.target.value)} />
          </div>
        </div>
        <div>
          <label className="label">Υπεύθυνος / συνεργείο</label>
          <input className="input" placeholder="π.χ. Απολυμάνσεις Κρήτης" value={form.assignee}
            onChange={e => set('assignee', e.target.value)} />
        </div>
        <div>
          <label className="label">Επιπλέον email υπενθύμισης</label>
          <input className="input" placeholder="π.χ. texnikos@example.gr, partner@example.gr" value={form.notify_email}
            onChange={e => set('notify_email', e.target.value)} />
          <p className="text-xs text-gray-400 mt-1">Το email ειδοποιήσεων του λογαριασμού λαμβάνει πάντα την υπενθύμιση.</p>
        </div>
        <div>
          <label className="label">Σημειώσεις / οδηγίες</label>
          <textarea className="input" rows={2} value={form.description || ''} onChange={e => set('description', e.target.value)} />
        </div>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" checked={form.is_active} onChange={e => set('is_active', e.target.checked)} />
          Ενεργή (στέλνει υπενθυμίσεις)
        </label>
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={onClose} className="btn-secondary flex-1">Ακύρωση</button>
          <button type="submit" disabled={saving} className="btn-primary flex-1">{saving ? 'Αποθήκευση...' : 'Αποθήκευση'}</button>
        </div>
      </form>
    </Modal>
  )
}

function DoneModal({ schedule, onClose, onSaved }) {
  const [form, setForm] = useState({ done_date: today(), done_by: schedule.assignee || '', cost: '', notes: '', create_expense: true })
  const [nextDue, setNextDue] = useState(addInterval(today(), schedule.frequency_value, schedule.frequency_unit))
  const [saving, setSaving] = useState(false)
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))
  const setDate = (v) => { set('done_date', v); if (v) setNextDue(addInterval(v, schedule.frequency_value, schedule.frequency_unit)) }

  const submit = async (e) => {
    e.preventDefault()
    setSaving(true)
    try {
      const cost = parseFloat(form.cost) || 0
      const r = await markMaintenanceDone(schedule.id, { ...form, cost, create_expense: form.create_expense && cost > 0, next_due: nextDue })
      toast.success(`Καταγράφηκε — επόμενη: ${fmt(r.data.next_due)}${r.data.expense_id ? ' · καταχωρήθηκε έξοδο' : ''}`)
      onSaved()
    } catch (err) { toast.error(err.response?.data?.detail || 'Σφάλμα') } finally { setSaving(false) }
  }

  return (
    <Modal title={`✓ Έγινε: ${schedule.title}`} onClose={onClose}>
      <form onSubmit={submit} className="p-5 space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label">Ημερομηνία εκτέλεσης</label>
            <input type="date" className="input" value={form.done_date} onChange={e => setDate(e.target.value)} required />
          </div>
          <div>
            <label className="label">Επόμενη φορά</label>
            <input type="date" className="input" value={nextDue} onChange={e => setNextDue(e.target.value)} required />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label">Από ποιον</label>
            <input className="input" value={form.done_by} onChange={e => set('done_by', e.target.value)} />
          </div>
          <div>
            <label className="label">Κόστος €</label>
            <input type="number" min="0" step="0.01" className="input" value={form.cost} onChange={e => set('cost', e.target.value)} />
          </div>
        </div>
        <div>
          <label className="label">Σημειώσεις</label>
          <textarea className="input" rows={2} placeholder="π.χ. Αλλάχτηκε ανταλλακτικό φίλτρου" value={form.notes}
            onChange={e => set('notes', e.target.value)} />
        </div>
        <label className={`flex items-center gap-2 text-sm ${parseFloat(form.cost) > 0 ? 'text-gray-700' : 'text-gray-400'}`}>
          <input type="checkbox" checked={form.create_expense} disabled={!(parseFloat(form.cost) > 0)}
            onChange={e => set('create_expense', e.target.checked)} />
          Καταχώριση του κόστους στα Έξοδα (κατηγορία ΣΥΝΤΗΡΗΣΕΙΣ)
        </label>
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={onClose} className="btn-secondary flex-1">Ακύρωση</button>
          <button type="submit" disabled={saving} className="btn-primary flex-1">{saving ? 'Καταγραφή...' : 'Καταγραφή'}</button>
        </div>
      </form>
    </Modal>
  )
}

function HistoryModal({ schedule, onClose, onChanged }) {
  const [logs, setLogs] = useState(null)
  const load = () => getMaintenanceLogs(schedule.id).then(r => setLogs(r.data))
  useEffect(() => { load() }, [])
  const remove = async (l) => {
    if (!window.confirm(`Διαγραφή της εγγραφής ${fmt(l.done_date)};${l.expense_id ? ' (Το έξοδο στα Έξοδα δεν διαγράφεται.)' : ''}`)) return
    await deleteMaintenanceLog(l.id)
    toast.success('Διαγράφηκε')
    load(); onChanged()
  }
  const total = (logs || []).reduce((s, l) => s + (l.cost || 0), 0)
  return (
    <Modal title={`Ιστορικό: ${schedule.title}`} onClose={onClose}>
      <div className="p-5 space-y-3">
        <p className="text-xs text-gray-500">{schedule.unit_name} · {schedule.frequency_label} · επόμενη {fmt(schedule.next_due)}</p>
        {logs === null && <p className="text-gray-400 text-sm">Φόρτωση...</p>}
        {logs?.length === 0 && <p className="text-gray-400 text-sm py-6 text-center">Δεν έχει καταγραφεί ακόμη καμία εκτέλεση.</p>}
        {logs?.length > 0 && (
          <>
            <ul className="divide-y border rounded-lg">
              {logs.map(l => (
                <li key={l.id} className="px-3 py-2 flex items-start gap-3">
                  <CheckCircleIcon className="h-5 w-5 text-green-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-semibold text-gray-800 tabular-nums">{fmt(l.done_date)}</span>
                      {l.cost > 0 && <span className="text-sm text-gray-700 tabular-nums">{eur(l.cost)}{l.expense_id ? ' · στα Έξοδα' : ''}</span>}
                    </div>
                    {l.done_by && <p className="text-xs text-gray-500">{l.done_by}</p>}
                    {l.notes && <p className="text-sm text-gray-600 mt-0.5">{l.notes}</p>}
                  </div>
                  <button onClick={() => remove(l)} aria-label="Διαγραφή εγγραφής" className="p-1 text-gray-300 hover:text-red-500">
                    <TrashIcon className="h-4 w-4" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
            <p className="text-sm text-gray-600 text-right">{logs.length} {logs.length === 1 ? "εκτέλεση" : "εκτελέσεις"} · σύνολο κόστους <strong className="tabular-nums">{eur(total)}</strong></p>
          </>
        )}
      </div>
    </Modal>
  )
}

export default function RecurringMaintenance({ units, categories }) {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [filterUnit, setFilterUnit] = useState('')
  const [edit, setEdit] = useState(null)
  const [done, setDone] = useState(null)
  const [history, setHistory] = useState(null)
  const [sending, setSending] = useState(false)

  const load = async () => {
    setLoading(true)
    try { setRows((await getMaintenanceSchedules()).data) } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [])

  const remove = async (s) => {
    if (!window.confirm(`Διαγραφή της τακτικής συντήρησης «${s.title}» και όλου του ιστορικού της;`)) return
    await deleteMaintenanceSchedule(s.id)
    toast.success('Διαγράφηκε')
    load()
  }
  const remindNow = async () => {
    setSending(true)
    try {
      const r = (await sendMaintenanceRemindersNow()).data
      if (r.errors?.length) toast.error(r.errors.join('\n'))
      else if (r.sent) toast.success(`Στάλθηκαν ${r.sent} email υπενθύμισης`)
      else toast('Δεν υπάρχει εκκρεμής υπενθύμιση για σήμερα (ή έχει ήδη σταλεί).')
      load()
    } catch (err) { toast.error(err.response?.data?.detail || 'Σφάλμα αποστολής') } finally { setSending(false) }
  }

  const shown = rows.filter(r => !filterUnit || String(r.unit_id || '') === filterUnit || (filterUnit === 'all' && !r.unit_id))
  const attention = rows.filter(r => ['overdue', 'due', 'soon'].includes(r.state)).length

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex gap-2 items-center flex-wrap">
          <select className="input w-auto text-sm" value={filterUnit} onChange={e => setFilterUnit(e.target.value)}>
            <option value="">Όλες</option>
            <option value="all">Κοινόχρηστα / όλες οι μονάδες</option>
            {units.map(u => <option key={u.id} value={String(u.id)}>{u.name}</option>)}
          </select>
          {attention > 0 && <span className="text-xs font-semibold text-amber-700">{attention} θέλουν προσοχή</span>}
        </div>
        <div className="flex gap-2">
          <button onClick={remindNow} disabled={sending} className="btn-secondary flex items-center gap-1 text-sm"
            title="Στέλνει τώρα τις υπενθυμίσεις που εκκρεμούν (γίνεται και αυτόματα κάθε πρωί 08:10)">
            <EnvelopeIcon className="h-4 w-4" /> {sending ? 'Αποστολή...' : 'Αποστολή υπενθυμίσεων'}
          </button>
          <button onClick={() => setEdit({})} className="btn-primary flex items-center gap-1">
            <PlusIcon className="h-4 w-4" /> Νέα τακτική
          </button>
        </div>
      </div>

      <p className="text-xs text-gray-500">
        Κάθε πρωί στις 08:10 στέλνεται email όταν μια συντήρηση μπει στο διάστημα υπενθύμισης, ξανά την ημέρα που λήγει
        και κάθε εβδομάδα όσο παραμένει εκπρόθεσμη. Με «Έγινε» καταγράφεται στο ιστορικό και ορίζεται αυτόματα η επόμενη ημερομηνία.
      </p>

      {loading && <div className="text-center py-12 text-gray-400">Φόρτωση...</div>}
      {!loading && shown.length === 0 && (
        <div className="text-center py-14 text-gray-400">
          <ClockIcon className="h-10 w-10 mx-auto mb-2" aria-hidden="true" />
          <p className="font-medium">Δεν υπάρχουν τακτικές συντηρήσεις</p>
          <p className="text-sm">Προσθέστε π.χ. ετήσια απολύμανση ή μηνιαίο καθαρισμό φίλτρων.</p>
        </div>
      )}

      {!loading && shown.length > 0 && (
        <div className="space-y-2">
          {shown.map(s => {
            const st = STATE[s.state] || STATE.ok
            return (
              <div key={s.id} className={`rounded-xl border-2 p-4 ${st.card}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-bold text-gray-500 uppercase tracking-wide">{s.unit_name}</span>
                      <span className={`text-xs font-semibold px-2 py-0.5 rounded-full border ${st.chip}`}>{st.label(s.days_left)}</span>
                    </div>
                    <p className="font-bold text-gray-800 mt-0.5 leading-tight">{s.title}</p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      {s.category} · {s.frequency_label}{s.assignee ? ` · ${s.assignee}` : ''}
                    </p>
                  </div>
                  <div className="flex gap-1 flex-shrink-0">
                    <button onClick={() => setEdit(s)} aria-label="Επεξεργασία" className="p-1.5 rounded-lg hover:bg-white/60 text-gray-400 hover:text-blue-600">
                      <PencilSquareIcon className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <button onClick={() => remove(s)} aria-label="Διαγραφή" className="p-1.5 rounded-lg hover:bg-white/60 text-gray-400 hover:text-red-500">
                      <TrashIcon className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 mt-3 flex-wrap">
                  <div className="flex gap-4 text-xs text-gray-600 tabular-nums">
                    <span>Επόμενη: <strong>{fmt(s.next_due)}</strong></span>
                    <span>Τελευταία: <strong>{fmt(s.last_done)}</strong></span>
                  </div>
                  <div className="flex gap-1">
                    <button onClick={() => setHistory(s)}
                      className="text-xs px-2 py-1 rounded-lg bg-white/70 border border-gray-300 text-gray-600 hover:bg-gray-50">
                      Ιστορικό ({s.times_done})
                    </button>
                    <button onClick={() => setDone(s)}
                      className="text-xs px-2 py-1 rounded-lg bg-white/70 border border-green-300 text-green-700 hover:bg-green-100 font-medium">
                      ✓ Έγινε
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {edit !== null && (
        <ScheduleModal schedule={edit?.id ? edit : null} units={units} categories={categories}
          onClose={() => setEdit(null)} onSaved={() => { setEdit(null); load() }} />
      )}
      {done && <DoneModal schedule={done} onClose={() => setDone(null)} onSaved={() => { setDone(null); load() }} />}
      {history && <HistoryModal schedule={history} onClose={() => setHistory(null)} onChanged={load} />}
    </div>
  )
}
