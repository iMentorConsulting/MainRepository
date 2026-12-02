import { useEffect, useState, useMemo, useRef } from 'react'
import {
  getExpenses, createExpense, updateExpense, deleteExpense, deleteAllExpenses,
  getExpenseCategories, getExpenseUnitTypes, getExpenseVendors, getUnits,
  downloadExpensesTemplate, importExpenses, bulkAssignExpenseUnit,
} from '../api'
import { PlusIcon, PencilSquareIcon, TrashIcon, XMarkIcon, FunnelIcon, ArrowDownTrayIcon, ArrowUpTrayIcon, DocumentDuplicateIcon, ExclamationTriangleIcon } from '@heroicons/react/24/outline'
import toast from 'react-hot-toast'

const MONTHS_EL = ['Ιαν', 'Φεβ', 'Μαρ', 'Απρ', 'Μαϊ', 'Ιουν', 'Ιουλ', 'Αυγ', 'Σεπ', 'Οκτ', 'Νοε', 'Δεκ']

function MonthYearPicker({ value, onChange }) {
  const [y, m] = value.split('-').map(Number)
  const currentYear = new Date().getFullYear()
  const years = Array.from({ length: 10 }, (_, i) => currentYear - 4 + i)

  const shift = (delta) => {
    let nm = m + delta, ny = y
    if (nm > 12) { nm = 1; ny++ }
    if (nm < 1) { nm = 12; ny-- }
    onChange(`${ny}-${String(nm).padStart(2, '0')}`)
  }

  return (
    <div className="flex items-center gap-1">
      <button type="button" onClick={() => shift(-1)}
        className="w-7 h-7 flex items-center justify-center rounded-lg border border-gray-300 hover:bg-gray-100 text-gray-600 font-bold text-sm">‹</button>
      <select
        value={m}
        onChange={e => onChange(`${y}-${String(Number(e.target.value)).padStart(2, '0')}`)}
        className="h-7 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 px-1 bg-white cursor-pointer">
        {MONTHS_EL.map((lbl, i) => <option key={i+1} value={i+1}>{lbl}</option>)}
      </select>
      <select
        value={y}
        onChange={e => onChange(`${e.target.value}-${String(m).padStart(2, '0')}`)}
        className="h-7 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 px-1 bg-white cursor-pointer">
        {years.map(yr => <option key={yr} value={yr}>{yr}</option>)}
      </select>
      <button type="button" onClick={() => shift(1)}
        className="w-7 h-7 flex items-center justify-center rounded-lg border border-gray-300 hover:bg-gray-100 text-gray-600 font-bold text-sm">›</button>
    </div>
  )
}

function YearPicker({ value, onChange }) {
  const currentYear = new Date().getFullYear()
  const years = Array.from({ length: 10 }, (_, i) => currentYear - 4 + i)
  return (
    <div className="flex items-center gap-1">
      <button type="button" onClick={() => onChange(value - 1)}
        className="w-7 h-7 flex items-center justify-center rounded-lg border border-gray-300 hover:bg-gray-100 text-gray-600 font-bold text-sm">‹</button>
      <select value={value} onChange={e => onChange(Number(e.target.value))}
        className="h-7 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 px-2 bg-white cursor-pointer">
        {years.map(yr => <option key={yr} value={yr}>{yr}</option>)}
      </select>
      <button type="button" onClick={() => onChange(value + 1)}
        className="w-7 h-7 flex items-center justify-center rounded-lg border border-gray-300 hover:bg-gray-100 text-gray-600 font-bold text-sm">›</button>
    </div>
  )
}

function InlineUnitPicker({ expense, units, unitTypes, onSaved }) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const ref = useRef()

  useEffect(() => {
    if (!open) return
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])

  const pick = async (unit_id, unit_type) => {
    setSaving(true)
    try {
      await updateExpense(expense.id, {
        date: expense.date, category: expense.category, item: expense.item,
        vendor: expense.vendor || null, amount: expense.amount,
        unit_id: unit_id || null, unit_type: unit_type || null, notes: expense.notes || null,
      })
      onSaved()
      setOpen(false)
    } catch { toast.error('Σφάλμα') } finally { setSaving(false) }
  }

  const label = expense.unit_id
    ? (units.find(u => u.id === expense.unit_id)?.name || `#${expense.unit_id}`)
    : expense.unit_type || ''

  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen(o => !o)}
        className="text-xs text-gray-400 hover:text-blue-600 hover:bg-blue-50 px-1.5 py-0.5 rounded transition-colors min-w-[60px] text-left">
        {saving ? '…' : label || <span className="text-gray-300 italic">—</span>}
      </button>
      {open && (
        <div className="absolute z-50 left-0 top-full mt-1 bg-white border border-gray-200 rounded-xl shadow-xl w-52 py-1 text-sm">
          <button onClick={() => pick(null, null)}
            className="w-full text-left px-3 py-1.5 hover:bg-gray-50 text-gray-500 italic">— Γενικό (όλες)</button>
          <div className="border-t border-gray-100 my-1" />
          {units.map(u => (
            <button key={u.id} onClick={() => pick(u.id, null)}
              className={`w-full text-left px-3 py-1.5 hover:bg-blue-50 ${expense.unit_id === u.id ? 'font-semibold text-blue-700' : 'text-gray-700'}`}>
              {u.name}
            </button>
          ))}
          {unitTypes.length > 0 && <div className="border-t border-gray-100 my-1" />}
          {unitTypes.map(t => (
            <button key={t} onClick={() => pick(null, t)}
              className={`w-full text-left px-3 py-1.5 hover:bg-purple-50 ${expense.unit_type === t ? 'font-semibold text-purple-700' : 'text-gray-500'}`}>
              [{t}]
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

const EMPTY = {
  date: new Date().toISOString().split('T')[0],
  category: '',
  item: '',
  vendor: '',
  amount: '',
  unit_id: '',
  unit_type: '',
  period_from: '',
  period_to: '',
  notes: '',
}

// Period an expense relates to (e.g. an August bill issued in October)
const lastDayOf = (ym) => { const [y, m] = ym.split('-').map(Number); return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}` }
const isWholeMonth = (from, to) => !!from && from.endsWith('-01') && to === lastDayOf(from.slice(0, 7))
const dm = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`
export function periodLabel(e) {
  if (!e.period_from || !e.period_to) return null
  if (isWholeMonth(e.period_from, e.period_to)) return `${e.period_from.slice(5, 7)}-${e.period_from.slice(0, 4)}`
  return `${dm(e.period_from)}–${dm(e.period_to)}/${e.period_to.slice(2, 4)}`
}

function fmt(n) {
  return Number(n || 0).toLocaleString('el-GR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function monthRange(ym) {
  const [y, m] = ym.split('-').map(Number)
  const from = `${y}-${String(m).padStart(2, '0')}-01`
  const last = new Date(y, m, 0).getDate()
  const to = `${y}-${String(m).padStart(2, '0')}-${last}`
  return [from, to]
}

function BulkAssignModal({ units, unitTypes, onClose, onDone }) {
  const [unitId, setUnitId] = useState('')
  const [unitType, setUnitType] = useState('')
  const [onlyUnassigned, setOnlyUnassigned] = useState(false)
  const [saving, setSaving] = useState(false)

  const handleSave = async () => {
    if (!unitId && !unitType) { toast.error('Επιλέξτε μονάδα ή τύπο'); return }
    setSaving(true)
    try {
      const r = await bulkAssignExpenseUnit({
        unit_id: unitId ? parseInt(unitId) : null,
        unit_type: unitType || null,
        only_unassigned: onlyUnassigned,
      })
      toast.success(`Ενημερώθηκαν ${r.data.updated} εγγραφές`)
      onDone()
    } catch { toast.error('Σφάλμα') } finally { setSaving(false) }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-xl p-6 max-w-sm w-full space-y-4">
        <h3 className="font-bold text-gray-800">Μαζική ανάθεση μονάδας</h3>
        <p className="text-sm text-gray-500">Εφαρμόστε μια μονάδα σε πολλά έξοδα ταυτόχρονα.</p>
        <div className="grid grid-cols-2 gap-2">
          <select className="input" value={unitId} onChange={e => { setUnitId(e.target.value); setUnitType('') }}>
            <option value="">Συγκεκριμένη μονάδα</option>
            {units.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <select className="input" value={unitType} onChange={e => { setUnitType(e.target.value); setUnitId('') }} disabled={!!unitId}>
            <option value="">Τύπος μονάδας</option>
            {unitTypes.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        <label className="flex items-center gap-2 cursor-pointer text-sm text-gray-700">
          <input type="checkbox" checked={onlyUnassigned} onChange={e => setOnlyUnassigned(e.target.checked)} className="accent-blue-600" />
          Μόνο εγγραφές χωρίς μονάδα
        </label>
        <div className="flex gap-2 pt-1">
          <button onClick={onClose} className="btn-secondary flex-1">Ακύρωση</button>
          <button onClick={handleSave} disabled={saving} className="btn-primary flex-1">
            {saving ? 'Εφαρμογή...' : 'Εφαρμογή'}
          </button>
        </div>
      </div>
    </div>
  )
}

function ExpenseModal({ categories, units, unitTypes, editing, onClose, onSaved }) {
  const [form, setForm] = useState(editing ? { ...EMPTY, ...editing, period_from: editing.period_from || '', period_to: editing.period_to || '' } : { ...EMPTY })
  const [periodMode, setPeriodMode] = useState(
    !editing?.period_from ? 'none' : isWholeMonth(editing.period_from, editing.period_to) ? 'month' : 'range')
  const [saving, setSaving] = useState(false)
  const [customCat, setCustomCat] = useState(false)

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!form.category || !form.item || !form.amount) {
      toast.error('Συμπληρώστε Κατηγορία, Περιγραφή και Ποσό')
      return
    }
    setSaving(true)
    try {
      const payload = {
        ...form,
        amount: parseFloat(form.amount) || 0,
        unit_id: form.unit_id ? parseInt(form.unit_id) : null,
        unit_type: form.unit_type || null,
        vendor: form.vendor || null,
        notes: form.notes || null,
        period_from: periodMode !== 'none' && form.period_from ? form.period_from : null,
        period_to: periodMode !== 'none' && form.period_to ? form.period_to : null,
      }
      if (periodMode !== 'none' && (!payload.period_from || !payload.period_to)) {
        toast.error('Συμπληρώστε την περίοδο που αφορά το έξοδο')
        setSaving(false)
        return
      }
      if (editing?.id) {
        await updateExpense(editing.id, payload)
        toast.success('Αποθηκεύτηκε')
      } else {
        await createExpense(payload)
        toast.success('Προστέθηκε')
      }
      onSaved()
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Σφάλμα αποθήκευσης')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end md:items-center justify-center p-0 md:p-4">
      <div className="bg-white w-full md:max-w-lg rounded-t-2xl md:rounded-2xl shadow-xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b sticky top-0 bg-white z-10">
          <h3 className="font-bold text-gray-800">{editing?.id ? 'Επεξεργασία Εξόδου' : 'Νέο Έξοδο'}</h3>
          <button onClick={onClose}><XMarkIcon className="h-5 w-5 text-gray-500" /></button>
        </div>
        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">Ημ. έκδοσης *</label>
              <input className="input" type="date" value={form.date} onChange={e => set('date', e.target.value)} required />
            </div>
            <div>
              <label className="label">Ποσό (€) *</label>
              <input className="input" type="number" step="0.01" min="0" placeholder="0.00"
                value={form.amount} onChange={e => set('amount', e.target.value)} required />
            </div>
          </div>

          <div className="rounded-lg border border-gray-200 bg-gray-50/60 p-3 space-y-2">
            <label className="label mb-0">Περίοδος που αφορά</label>
            <div className="flex gap-1 bg-white border border-gray-200 rounded-lg p-0.5 w-fit">
              {[['none', 'Ημ. έκδοσης'], ['month', 'Μήνας'], ['range', 'Από – έως']].map(([v, l]) => (
                <button key={v} type="button" onClick={() => setPeriodMode(v)}
                  className={`px-3 py-1 rounded-md text-xs font-medium ${periodMode === v ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-100'}`}>{l}</button>
              ))}
            </div>
            {periodMode === 'month' && (
              <input className="input w-auto" type="month" value={form.period_from ? form.period_from.slice(0, 7) : ''}
                onChange={e => e.target.value
                  ? setForm(f => ({ ...f, period_from: `${e.target.value}-01`, period_to: lastDayOf(e.target.value) }))
                  : setForm(f => ({ ...f, period_from: '', period_to: '' }))} />
            )}
            {periodMode === 'range' && (
              <div className="grid grid-cols-2 gap-2">
                <input className="input" type="date" value={form.period_from} onChange={e => set('period_from', e.target.value)} />
                <input className="input" type="date" value={form.period_to} min={form.period_from || undefined} onChange={e => set('period_to', e.target.value)} />
              </div>
            )}
            <p className="text-[11px] text-gray-500">
              {periodMode === 'none'
                ? 'Το έξοδο μετράει στον μήνα έκδοσης.'
                : 'Στις αναφορές το έξοδο μετράει στην περίοδο που αφορά· αν καλύπτει δύο μήνες, μοιράζεται ανάλογα με τις ημέρες.'}
            </p>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="label">Κατηγορία *</label>
              <button type="button" onClick={() => setCustomCat(c => !c)}
                className="text-xs text-blue-600 hover:underline">{customCat ? 'Επιλογή από λίστα' : '+ Νέα κατηγορία'}</button>
            </div>
            {customCat
              ? <input className="input" placeholder="Νέα κατηγορία..." value={form.category}
                  onChange={e => set('category', e.target.value.toUpperCase())} required />
              : <select className="input" value={form.category} onChange={e => set('category', e.target.value)} required>
                  <option value="">Επιλέξτε κατηγορία</option>
                  {categories.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
            }
          </div>

          <div>
            <label className="label">Περιγραφή *</label>
            <input className="input" placeholder="π.χ. Λογαριασμός ΔΕΗ Ιουλίου" value={form.item}
              onChange={e => set('item', e.target.value)} required />
          </div>

          <div>
            <label className="label">Προμηθευτής</label>
            <input className="input" placeholder="π.χ. ΔΕΗ" value={form.vendor}
              onChange={e => set('vendor', e.target.value)} />
          </div>

          <div>
            <label className="label">Μονάδα (προαιρετικό)</label>
            <div className="grid grid-cols-2 gap-2">
              <select className="input" value={form.unit_id} onChange={e => { set('unit_id', e.target.value); set('unit_type', '') }}>
                <option value="">Συγκεκριμένη μονάδα</option>
                {units.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
              <select className="input" value={form.unit_type} onChange={e => { set('unit_type', e.target.value); set('unit_id', '') }}
                disabled={!!form.unit_id}>
                <option value="">Τύπος μονάδας</option>
                {unitTypes.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            <p className="text-xs text-gray-400 mt-1">Αφήστε κενό για γενικό έξοδο που αφορά όλες τις μονάδες</p>
          </div>

          <div>
            <label className="label">Σημειώσεις</label>
            <textarea className="input" rows={2} value={form.notes} onChange={e => set('notes', e.target.value)} />
          </div>

          <div className="flex gap-2 pt-1">
            <button type="button" onClick={onClose} className="btn-secondary flex-1">Ακύρωση</button>
            <button type="submit" disabled={saving} className="btn-primary flex-1">
              {saving ? 'Αποθήκευση...' : 'Αποθήκευση'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export default function Expenses() {
  const now = new Date()
  const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

  const [expenses, setExpenses] = useState([])
  const [total, setTotal] = useState(0)
  const [categories, setCategories] = useState([])
  const [units, setUnits] = useState([])
  const [unitTypes, setUnitTypes] = useState([])
  const [loading, setLoading] = useState(true)
  const [filterMode, setFilterMode] = useState('month') // 'month' | 'year' | 'all'
  // issue: by issue date · period: by the period each expense relates to (bills split by days)
  const [basis, setBasis] = useState('issue')

  const [filterMonth, setFilterMonth] = useState(defaultMonth)
  const [filterYear, setFilterYear] = useState(now.getFullYear())
  const [filterCat, setFilterCat] = useState('')
  const [filterUnit, setFilterUnit] = useState('')
  const [filterVendor, setFilterVendor] = useState('')
  const [vendors, setVendors] = useState([])

  const [modal, setModal] = useState(null) // null | {} (new) | expense obj (edit)
  const [deleting, setDeleting] = useState(null)
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false)
  const [bulkModal, setBulkModal] = useState(false)
  const [importing, setImporting] = useState(false)
  const [showBreakdown, setShowBreakdown] = useState(true)
  const importRef = useRef()

  const load = async () => {
    setLoading(true)
    try {
      const params = {}
      if (filterMode === 'month') {
        const [from, to] = monthRange(filterMonth)
        params.from_date = from
        params.to_date = to
      } else if (filterMode === 'year') {
        params.from_date = `${filterYear}-01-01`
        params.to_date = `${filterYear}-12-31`
      }
      if (filterCat) params.category = filterCat
      if (filterVendor) params.vendor = filterVendor
      if (basis === 'period' && filterMode !== 'all') params.basis = 'period'
      if (filterUnit) {
        const uid = parseInt(filterUnit)
        if (isNaN(uid)) params.unit_type = filterUnit
        else params.unit_id = uid
      }
      const r = await getExpenses(params)
      // By period: each row counts only its part relating to the shown month/year (full amount kept for editing)
      setExpenses(r.data.basis === 'period'
        ? r.data.expenses.map(x => ({ ...x, full_amount: x.amount, amount: x.allocated }))
        : r.data.expenses)
      setTotal(r.data.total)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    getExpenseCategories().then(r => setCategories(r.data))
    getExpenseUnitTypes().then(r => setUnitTypes(r.data))
    getExpenseVendors().then(r => setVendors(r.data)).catch(() => {})
    getUnits({ active_only: false }).then(r => setUnits(r.data))
  }, [])

  const [sortKey, setSortKey] = useState('date')
  const [sortDir, setSortDir] = useState('desc')

  const toggleSort = (key) => {
    if (sortKey === key) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortKey(key); setSortDir('asc') }
  }

  useEffect(() => { load() }, [filterMonth, filterYear, filterCat, filterUnit, filterVendor, filterMode, basis])

  const handleDownloadTemplate = async () => {
    try {
      const r = await downloadExpensesTemplate()
      const url = URL.createObjectURL(new Blob([r.data]))
      const a = document.createElement('a'); a.href = url; a.download = 'expenses_template.xlsx'; a.click()
      URL.revokeObjectURL(url)
    } catch { toast.error('Σφάλμα λήψης template') }
  }

  const handleDeleteAll = async () => {
    try {
      const r = await deleteAllExpenses()
      toast.success(`Διαγράφηκαν ${r.data.deleted} εγγραφές`)
      setConfirmDeleteAll(false)
      load()
    } catch { toast.error('Σφάλμα διαγραφής') }
  }

  const handleImport = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setImporting(true)
    try {
      const r = await importExpenses(file)
      const { imported, skipped = 0, errors } = r.data
      const parts = [`Εισάγθηκαν ${imported} εγγραφές`]
      if (skipped > 0) parts.push(`${skipped} παραλείφθηκαν (διπλότυπα)`)
      toast.success(parts.join(' · '))
      if (errors.length) toast.error(`${errors.length} σφάλματα:\n${errors.slice(0, 3).join('\n')}`, { duration: 6000 })
      load()
    } catch { toast.error('Σφάλμα εισαγωγής') } finally {
      setImporting(false)
      e.target.value = ''
    }
  }

  const handleDelete = async (e) => {
    try {
      await deleteExpense(e.id)
      toast.success('Διαγράφηκε')
      setDeleting(null)
      load()
    } catch {
      toast.error('Σφάλμα διαγραφής')
    }
  }

  // Category breakdown
  const catBreakdown = useMemo(() => {
    const map = {}
    expenses.forEach(e => { map[e.category] = (map[e.category] || 0) + e.amount })
    return Object.entries(map).sort((a, b) => b[1] - a[1]).map(([cat, amt]) => ({ cat, amt }))
  }, [expenses])

  // Sorted expenses
  const sortedExpenses = useMemo(() => {
    return [...expenses].sort((a, b) => {
      let av = a[sortKey], bv = b[sortKey]
      if (sortKey === 'amount') { av = Number(av); bv = Number(bv) }
      else { av = String(av || '').toLowerCase(); bv = String(bv || '').toLowerCase() }
      if (av < bv) return sortDir === 'asc' ? -1 : 1
      if (av > bv) return sortDir === 'asc' ? 1 : -1
      return 0
    })
  }, [expenses, sortKey, sortDir])

  // When sorting by date: group by month (respecting sort direction for group order)
  // When sorting by any other column: flat list (no grouping — preserves sort)
  const grouped = useMemo(() => {
    if (sortKey !== 'date') {
      // Single pseudo-group containing the flat sorted list
      return [{ key: 'flat', label: '', items: sortedExpenses, flat: true }]
    }
    const map = {}
    sortedExpenses.forEach(e => {
      const pk = basis === 'period' && e.by_month ? Object.keys(e.by_month).sort()[0] : null
      const key = pk || e.date.slice(0, 7)
      if (!map[key]) map[key] = { key, label: pk ? `${pk.slice(5, 7)} - ${pk.slice(0, 4)}` : e.month_year, items: [] }
      map[key].items.push(e)
    })
    return Object.values(map).sort((a, b) =>
      sortDir === 'asc' ? a.key.localeCompare(b.key) : b.key.localeCompare(a.key)
    )
  }, [sortedExpenses, sortKey, sortDir, basis])

  const unitLabel = (e) => {
    if (e.unit_id) {
      const u = units.find(u => u.id === e.unit_id)
      return u ? u.name : `#${e.unit_id}`
    }
    if (e.unit_type) return e.unit_type
    return ''
  }

  const filterUnitOptions = [
    ...units.map(u => ({ value: String(u.id), label: u.name })),
    ...unitTypes.map(t => ({ value: t, label: `[Τύπος] ${t}` })),
  ]

  return (
    <div className="p-4 md:p-6 space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h2 className="text-xl font-bold text-gray-800">💶 Έξοδα</h2>
        <div className="flex items-center gap-2 flex-wrap">
          <button onClick={handleDownloadTemplate} className="btn-secondary flex items-center gap-1 text-sm">
            <ArrowDownTrayIcon className="h-4 w-4" /> Template
          </button>
          <button onClick={() => importRef.current?.click()} disabled={importing} className="btn-secondary flex items-center gap-1 text-sm">
            <ArrowUpTrayIcon className="h-4 w-4" /> {importing ? 'Εισαγωγή...' : 'Εισαγωγή Excel'}
          </button>
          <input ref={importRef} type="file" accept=".xlsx,.xls" className="hidden" onChange={handleImport} />
          <button onClick={() => setBulkModal(true)}
            className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-blue-300 text-blue-600 hover:bg-blue-50 text-sm font-medium transition-colors">
            Μαζική ανάθεση μονάδας
          </button>
          <button onClick={() => setConfirmDeleteAll(true)}
            className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-red-300 text-red-600 hover:bg-red-50 text-sm font-medium transition-colors">
            <TrashIcon className="h-4 w-4" /> Διαγραφή όλων
          </button>
          <button onClick={() => setModal({})} className="btn-primary flex items-center gap-1">
            <PlusIcon className="h-4 w-4" /> Νέο Έξοδο
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white rounded-xl border border-gray-200 p-3 flex flex-wrap gap-3 items-center">
        <FunnelIcon className="h-4 w-4 text-gray-400 flex-shrink-0" />
        {/* Mode toggle */}
        <div className="flex rounded-lg border border-gray-300 overflow-hidden text-sm font-medium">
          {[['month','Μήνας'],['year','Έτος'],['all','Όλα']].map(([mode, label]) => (
            <button key={mode} type="button" onClick={() => setFilterMode(mode)}
              className={`px-3 py-1.5 transition-colors ${filterMode === mode ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}>
              {label}
            </button>
          ))}
        </div>
        {filterMode === 'month' && <MonthYearPicker value={filterMonth} onChange={setFilterMonth} />}
        {filterMode !== 'all' && (
          <select className="input w-auto text-sm" value={basis} onChange={e => setBasis(e.target.value)}
            title="Πώς μετράει ένας λογαριασμός που εκδόθηκε σε άλλον μήνα από αυτόν που αφορά">
            <option value="issue">Κατά ημ. έκδοσης</option>
            <option value="period">Κατά περίοδο που αφορά</option>
          </select>
        )}
        {filterMode === 'year' && <YearPicker value={filterYear} onChange={setFilterYear} />}
        <select className="input w-auto text-sm" value={filterCat} onChange={e => setFilterCat(e.target.value)}>
          <option value="">Όλες οι κατηγορίες</option>
          {categories.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <select className="input w-auto text-sm" value={filterUnit} onChange={e => setFilterUnit(e.target.value)}>
          <option value="">Όλες οι μονάδες</option>
          {filterUnitOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        <select className="input w-auto text-sm" value={filterVendor} onChange={e => setFilterVendor(e.target.value)}>
          <option value="">Όλοι οι προμηθευτές</option>
          {vendors.map(v => <option key={v} value={v}>{v}</option>)}
        </select>
        {(filterCat || filterUnit || filterVendor) && (
          <button onClick={() => { setFilterCat(''); setFilterUnit(''); setFilterVendor('') }}
            className="text-xs text-gray-400 hover:text-red-500">✕ Καθαρισμός</button>
        )}
      </div>

      {/* Total banner */}
      <div className="bg-gradient-to-r from-red-50 to-orange-50 border border-red-200 rounded-xl px-4 py-3 flex items-center justify-between">
        <span className="text-sm font-medium text-gray-600">
          {filterMode === 'all' ? 'Σύνολο εξόδων' : filterMode === 'year' ? `Σύνολο έτους ${filterYear}` : `Σύνολο ${filterMonth.replace('-', '/')}`}
          {filterCat && <span className="ml-2 text-gray-400">· {filterCat}</span>}
          {filterVendor && <span className="ml-2 text-gray-400">· {filterVendor}</span>}
        </span>
        <span className="text-2xl font-bold text-red-700">€{fmt(total)}</span>
      </div>

      {/* Category breakdown */}
      {!loading && expenses.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
          <button
            onClick={() => setShowBreakdown(s => !s)}
            className="w-full flex items-center justify-between px-4 py-3 text-sm font-semibold text-gray-700 hover:bg-gray-50 transition-colors"
          >
            <span>📊 Ανάλυση ανά Κατηγορία</span>
            <span className="text-gray-400 text-xs">{showBreakdown ? '▲ Απόκρυψη' : '▼ Εμφάνιση'}</span>
          </button>
          {showBreakdown && (
            <div className="px-4 pb-4 space-y-2 border-t border-gray-100 pt-3">
              {catBreakdown.map(({ cat, amt }) => (
                <div key={cat} className="flex items-center gap-3">
                  <span className="text-xs text-gray-600 w-44 truncate flex-shrink-0">{cat}</span>
                  <div className="flex-1 bg-gray-100 rounded-full h-2.5 overflow-hidden">
                    <div
                      className="bg-red-400 h-2.5 rounded-full transition-all"
                      style={{ width: `${total > 0 ? Math.max(3, (amt / total) * 100) : 0}%` }}
                    />
                  </div>
                  <span className="text-xs font-semibold text-gray-700 w-24 text-right flex-shrink-0">
                    €{fmt(amt)}
                    <span className="text-gray-400 font-normal ml-1">({total > 0 ? ((amt / total) * 100).toFixed(0) : 0}%)</span>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {loading && <div className="text-center py-10 text-gray-400">Φόρτωση...</div>}

      {/* Table */}
      {!loading && (
        <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-gray-50 text-xs text-gray-700 uppercase select-none">
                  {[
                    { key: 'date', label: 'Ημ/νία', cls: 'w-24' },
                    { key: null,   label: 'Αφορά',  cls: 'w-24' },
                    { key: 'item', label: 'Περιγραφή', cls: '' },
                    { key: 'category', label: 'Κατηγορία', cls: 'w-40' },
                    { key: 'vendor',   label: 'Προμηθευτής', cls: 'w-32 hidden md:table-cell' },
                    { key: null,       label: 'Μονάδα', cls: 'w-28 hidden lg:table-cell' },
                    { key: 'amount',   label: 'Ποσό €', cls: 'w-28 text-right' },
                  ].map(({ key, label, cls }) => (
                    <th key={label}
                      onClick={() => key && toggleSort(key)}
                      className={`px-4 py-3 text-left ${cls} ${key ? 'cursor-pointer hover:text-gray-800' : ''}`}>
                      {label}
                      {key && sortKey === key && <span className="ml-1">{sortDir === 'asc' ? '▲' : '▼'}</span>}
                      {key && sortKey !== key && <span className="ml-1 opacity-20">▲</span>}
                    </th>
                  ))}
                  <th className="px-3 py-3 w-16"></th>
                </tr>
              </thead>
              <tbody>
                {grouped.length === 0 && (
                  <tr><td colSpan={8} className="text-center py-12 text-gray-400">Δεν βρέθηκαν έξοδα</td></tr>
                )}
                {grouped.map(({ key, label, items, flat }) => {
                  const monthTotal = items.reduce((s, e) => s + e.amount, 0)
                  return [
                    // Month header row (only when showing all or multiple months)
                    !flat && (filterMode !== 'month' || grouped.length > 1) && (
                      <tr key={`hdr-${key}`} className="bg-blue-50 border-y border-blue-100">
                        <td colSpan={6} className="px-4 py-2 text-xs font-bold text-blue-700 uppercase tracking-wide">
                          {label}
                        </td>
                        <td className="px-4 py-2 text-right text-xs font-bold text-blue-700">
                          €{fmt(monthTotal)}
                        </td>
                        <td />
                      </tr>
                    ),
                    ...items.map(e => (
                      <tr key={e.id} className="border-b border-gray-100 hover:bg-gray-50 group">
                        <td className="px-4 py-3 text-gray-600 whitespace-nowrap">
                          {new Date(e.date + 'T00:00:00').toLocaleDateString('el-GR')}
                        </td>
                        <td className="px-4 py-3 text-xs whitespace-nowrap" title={periodLabel(e) ? `Έκδοση ${e.month_year} · αφορά ${periodLabel(e)}` : undefined}>
                          {periodLabel(e)
                            ? <><span className="font-semibold text-blue-700">{periodLabel(e)}</span><span className="block text-[10px] text-gray-400">έκδ. {e.month_year}</span></>
                            : <span className="text-gray-500">{e.month_year}</span>}
                        </td>
                        <td className="px-4 py-3 font-medium text-gray-800">{e.item}</td>
                        <td className="px-4 py-3">
                          <span className="inline-block bg-gray-100 text-gray-700 text-xs px-2 py-0.5 rounded-full font-medium">
                            {e.category}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-gray-500 hidden md:table-cell">{e.vendor}</td>
                        <td className="px-4 py-3 hidden lg:table-cell">
                          <InlineUnitPicker expense={e} units={units} unitTypes={unitTypes} onSaved={load} />
                        </td>
                        <td className="px-4 py-3 text-right font-semibold text-gray-800 whitespace-nowrap">
                          €{fmt(e.amount)}
                          {e.full_amount != null && Math.abs(e.full_amount - e.amount) > 0.005 && (
                            <span className="block text-[10px] font-normal text-gray-400" title="Μέρος του λογαριασμού που αφορά αυτή την περίοδο">από €{fmt(e.full_amount)}</span>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button onClick={() => setModal({ ...e, amount: e.full_amount ?? e.amount })} title="Επεξεργασία" className="p-1 rounded hover:bg-blue-50 text-gray-400 hover:text-blue-600">
                              <PencilSquareIcon className="h-4 w-4" />
                            </button>
                            <button onClick={() => setModal({ ...e, amount: e.full_amount ?? e.amount, id: undefined, date: new Date().toISOString().split('T')[0], _copy: true })} title="Αντιγραφή" className="p-1 rounded hover:bg-green-50 text-gray-400 hover:text-green-600">
                              <DocumentDuplicateIcon className="h-4 w-4" />
                            </button>
                            <button onClick={() => setDeleting(e)} title="Διαγραφή" className="p-1 rounded hover:bg-red-50 text-gray-400 hover:text-red-500">
                              <TrashIcon className="h-4 w-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    )),
                  ]
                })}
              </tbody>
              {expenses.length > 0 && (
                <tfoot>
                  <tr className="bg-gray-50 border-t-2 border-gray-300">
                    <td colSpan={6} className="px-4 py-3 text-sm font-bold text-gray-700">ΣΥΝΟΛΟ</td>
                    <td className="px-4 py-3 text-right text-base font-bold text-red-700">€{fmt(total)}</td>
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}

      {/* Bulk assign modal */}
      {bulkModal && (
        <BulkAssignModal
          units={units}
          unitTypes={unitTypes}
          onClose={() => setBulkModal(false)}
          onDone={() => { setBulkModal(false); load() }}
        />
      )}

      {/* Add/Edit modal */}
      {modal !== null && (
        <ExpenseModal
          categories={categories}
          units={units}
          unitTypes={unitTypes}
          editing={modal?.id ? modal : modal?._copy ? { ...modal, _copy: undefined } : null}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); load() }}
        />
      )}

      {/* Delete ALL confirm */}
      {confirmDeleteAll && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl p-6 max-w-sm w-full space-y-4">
            <div className="flex items-center gap-3">
              <ExclamationTriangleIcon className="h-8 w-8 text-red-500 flex-shrink-0" />
              <h3 className="font-bold text-gray-800 text-lg">Διαγραφή ΟΛΩΝ των εξόδων;</h3>
            </div>
            <p className="text-sm text-gray-600">Αυτή η ενέργεια θα διαγράψει <strong>όλες</strong> τις εγγραφές εξόδων μόνιμα. Δεν μπορεί να αναιρεθεί.</p>
            <div className="flex gap-2">
              <button onClick={() => setConfirmDeleteAll(false)} className="btn-secondary flex-1">Ακύρωση</button>
              <button onClick={handleDeleteAll} className="flex-1 bg-red-600 hover:bg-red-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors">
                Διαγραφή όλων
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirm */}
      {deleting && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl p-6 max-w-sm w-full space-y-4">
            <h3 className="font-bold text-gray-800">Διαγραφή εξόδου;</h3>
            <p className="text-sm text-gray-600">
              <strong>{deleting.item}</strong> — €{fmt(deleting.amount)}
            </p>
            <div className="flex gap-2">
              <button onClick={() => setDeleting(null)} className="btn-secondary flex-1">Ακύρωση</button>
              <button onClick={() => handleDelete(deleting)} className="flex-1 bg-red-600 hover:bg-red-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors">
                Διαγραφή
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
