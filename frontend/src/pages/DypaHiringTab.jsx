import { useState, useEffect, useCallback } from 'react'
import toast from 'react-hot-toast'
import { getDypaHiringData, updateDypaHiringData, getApdPeriods, sendApdRequest, markApdReceived, saveApdSettings } from '../api'
import { getAuth } from '../api'

function Card({ title, children, className = '' }) {
  return (
    <div className={`bg-white rounded-xl border border-gray-200 p-5 ${className}`}>
      {title && <h3 className="text-sm font-semibold text-gray-700 mb-4 pb-2 border-b">{title}</h3>}
      {children}
    </div>
  )
}

function FieldRow({ label, children }) {
  return (
    <div className="flex items-center gap-3 py-2">
      <span className="text-xs text-gray-500 w-44 shrink-0">{label}</span>
      <div className="flex-1">{children}</div>
    </div>
  )
}

const PERIOD_LABELS = ['1ο', '2ο', '3ο', '4ο', '5ο', '6ο', '7ο', '8ο', '9ο']

export default function DypaHiringTab({ caseId }) {
  const [data, setData] = useState(null)
  const [saving, setSaving] = useState(false)
  const [apd, setApd] = useState(null)
  const [busyK, setBusyK] = useState(null)
  const isAdmin = getAuth()?.user?.role === 'admin' || getAuth()?.role === 'admin'

  const loadApd = useCallback(async () => {
    try { setApd(await getApdPeriods(caseId)) } catch { /* ignore */ }
  }, [caseId])
  useEffect(() => { loadApd() }, [loadApd, data?.hiring_date, data?.program_duration_months])

  const load = useCallback(async () => {
    try {
      const d = await getDypaHiringData(caseId)
      setData(d)
    } catch (e) {
      toast.error('Αδυναμία φόρτωσης στοιχείων ΔΥΠΑ Πρόσληψης')
    }
  }, [caseId])

  useEffect(() => { load() }, [load])

  const save = async (patch) => {
    setSaving(true)
    try {
      const updated = await updateDypaHiringData(caseId, patch)
      setData(updated)
      toast.success('Αποθηκεύτηκε')
    } catch (e) {
      toast.error(e?.response?.data?.detail || 'Σφάλμα αποθήκευσης')
    } finally {
      setSaving(false)
    }
  }

  if (!data) return <div className="p-6 text-sm text-gray-400">Φόρτωση...</div>

  const fmtD = (iso) => iso ? iso.split('-').reverse().join('/') : ''
  const STATE = {
    future: ['Μελλοντικό', 'bg-gray-100 text-gray-500'],
    waiting: ['Περιμένει την 15η', 'bg-yellow-100 text-yellow-800'],
    due: ['Να ζητηθεί', 'bg-red-100 text-red-700'],
    requested: ['Ζητήθηκε – αναμένεται', 'bg-blue-100 text-blue-800'],
    received: ['Παραλήφθηκε ✓', 'bg-green-100 text-green-800'],
  }
  const doSend = async (p) => {
    const again = p.send_count > 0
    if (!confirm(`${again ? 'Επαναποστολή' : 'Αποστολή'} αιτήματος ΑΠΔ για το ${p.period_no}ο δίμηνο στο λογιστικό γραφείο${again ? '' : ' και ενημέρωση πελάτη'};`)) return
    setBusyK(p.period_no)
    try { const r = await sendApdRequest(caseId, p.period_no); toast.success(r.detail || 'Στάλθηκε'); loadApd() }
    catch (e) { toast.error(e?.response?.data?.detail || 'Σφάλμα αποστολής') }
    finally { setBusyK(null) }
  }
  const doMark = async (p, received) => {
    try { await markApdReceived(caseId, p.period_no, received); loadApd() } catch { toast.error('Σφάλμα') }
  }
  const toggleGlobal = async () => {
    const on = !apd?.global?.enabled
    if (on && !confirm('Ενεργοποίηση αυτόματης αποστολής αιτημάτων ΑΠΔ για ΟΛΕΣ τις υποθέσεις ΔΥΠΑ Πρόσληψης με email λογιστή;\n\nΘα στέλνονται την 15η μετά το τέλος κάθε διμήνου (ωράριο 10–19, έως 3 αποστολές/υπενθυμίσεις).')) return
    try { await saveApdSettings({ enabled: on }); loadApd(); toast.success(on ? 'Αυτόματη αποστολή ΕΝΕΡΓΗ' : 'Αυτόματη αποστολή ΑΝΕΝΕΡΓΗ') }
    catch (e) { toast.error(e?.response?.data?.detail || 'Σφάλμα') }
  }

  const totalSlots = (data.program_duration_months || 12) / 2
  const submitted = data.requests_submitted || 0
  const paid = data.periods_paid || 0

  return (
    <div className="space-y-4">
      {/* Basic info */}
      <Card title="Στοιχεία Προγράμματος Πρόσληψης">
        <FieldRow label="Διάρκεια προγράμματος">
          <select
            className="text-sm border rounded-lg px-3 py-1.5 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            value={data.program_duration_months || 12}
            disabled={saving}
            onChange={e => save({ program_duration_months: parseInt(e.target.value) })}
          >
            <option value={12}>12 μήνες (6 δίμηνα)</option>
            <option value={18}>18 μήνες (9 δίμηνα)</option>
          </select>
        </FieldRow>
        <FieldRow label="Ημ/νία Πρόσληψης">
          <input
            type="date"
            className="text-sm border rounded-lg px-3 py-1.5 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            value={data.hiring_date || ''}
            disabled={saving}
            onChange={e => save({ hiring_date: e.target.value || '' })}
          />
        </FieldRow>
      </Card>

      {/* Accountant + employee + ΑΠΔ requests */}
      <Card title="Λογιστικό γραφείο & ΑΠΔ ανά δίμηνο">
        <FieldRow label="Εργαζόμενος/-η">
          <input className="w-full text-sm border rounded-lg px-3 py-1.5" placeholder="Ονοματεπώνυμο εργαζομένου"
            value={data.employee_name || ''} onChange={e => setData(p => ({ ...p, employee_name: e.target.value }))}
            onBlur={e => save({ employee_name: e.target.value })} />
        </FieldRow>
        <FieldRow label="Λογιστικό γραφείο">
          <input className="w-full text-sm border rounded-lg px-3 py-1.5" placeholder="Όνομα λογιστή / γραφείου"
            value={data.accountant_name || ''} onChange={e => setData(p => ({ ...p, accountant_name: e.target.value }))}
            onBlur={e => save({ accountant_name: e.target.value })} />
        </FieldRow>
        <FieldRow label="Email λογιστικού">
          <input type="email" className="w-full text-sm border rounded-lg px-3 py-1.5" placeholder="email@logistis.gr"
            value={data.accountant_email || ''} onChange={e => setData(p => ({ ...p, accountant_email: e.target.value }))}
            onBlur={e => save({ accountant_email: e.target.value })} />
        </FieldRow>
        <FieldRow label="Αυτόματη αποστολή">
          <label className="text-sm flex items-center gap-2">
            <input type="checkbox" checked={data.auto_apd !== false} onChange={e => save({ auto_apd: e.target.checked })} />
            Στείλε αυτόματα την 15η μετά το τέλος κάθε διμήνου
          </label>
        </FieldRow>

        {!data.hiring_date && <div className="text-xs text-orange-600 bg-orange-50 rounded-lg px-3 py-2 mt-2">Συμπληρώστε ημερομηνία πρόσληψης για να υπολογιστούν τα δίμηνα.</div>}
        {apd?.ready && (
          <div className="mt-3">
            <div className="flex items-center gap-2 mb-2 text-xs">
              <span className={`px-2 py-0.5 rounded font-semibold ${apd.global?.enabled ? 'bg-green-100 text-green-800' : 'bg-gray-200 text-gray-600'}`}>
                Γενικός διακόπτης αυτόματης αποστολής: {apd.global?.enabled ? 'ΕΝΕΡΓΟΣ' : 'ΑΝΕΝΕΡΓΟΣ'}
              </span>
              {isAdmin && <button onClick={toggleGlobal} className="text-blue-600 hover:underline">{apd.global?.enabled ? 'Απενεργοποίηση' : 'Ενεργοποίηση'}</button>}
            </div>
            <div className="border rounded-lg divide-y">
              {apd.periods.map(p => {
                const [label, cls] = STATE[p.state] || ['', '']
                return (
                  <div key={p.period_no} className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs">
                    <div className="w-24 font-semibold">{p.period_no}ο δίμηνο</div>
                    <div className="text-gray-500 w-44">{fmtD(p.start)} – {fmtD(p.end)}</div>
                    <div className="text-gray-500 w-28">Αίτημα: {fmtD(p.due)}</div>
                    <span className={`px-2 py-0.5 rounded font-semibold ${cls}`}>{label}</span>
                    {p.send_count > 0 && <span className="text-gray-400">στάλθηκε {p.send_count}× (τελευταία {fmtD((p.last_sent_at || '').slice(0, 10))})</span>}
                    {p.files?.length > 0 && <span className="text-green-700">📎 {p.files.length} αρχεία</span>}
                    <div className="ml-auto flex gap-2">
                      {p.state !== 'received' && p.state !== 'future' && (
                        <button disabled={busyK === p.period_no} onClick={() => doSend(p)} className="px-2 py-1 rounded bg-blue-600 text-white font-semibold disabled:opacity-50">
                          {p.send_count > 0 ? 'Επαναποστολή' : 'Αποστολή τώρα'}
                        </button>
                      )}
                      {p.state === 'received'
                        ? <button onClick={() => doMark(p, false)} className="text-gray-500 hover:underline">Αναίρεση</button>
                        : p.state !== 'future' && <button onClick={() => doMark(p, true)} className="text-green-700 hover:underline">Σήμανση ως παραλήφθηκε</button>}
                    </div>
                  </div>
                )
              })}
            </div>
            <p className="text-[11px] text-gray-400 mt-2">Ο λογιστής ανεβάζει τα αρχεία από σύνδεσμο στο email (χωρίς κωδικό) ή απαντά με συνημμένα στο info@. Τα αρχεία εμφανίζονται στα Έγγραφα της υπόθεσης και το δίμηνο σημαίνεται «Παραλήφθηκε». Αν απαντήσει με email, πατήστε «Σήμανση ως παραλήφθηκε».</p>
          </div>
        )}
      </Card>

      {/* Bi-monthly requests tracker */}
      <Card title="Δίμηνα — Αιτήματα Πληρωμής ΔΥΠΑ">
        <div className="grid grid-cols-2 gap-4 mb-5">
          <div className="bg-blue-50 rounded-xl p-4 text-center">
            <div className="text-3xl font-bold text-blue-700">{submitted}<span className="text-base font-normal text-blue-500">/{totalSlots}</span></div>
            <div className="text-xs text-blue-600 mt-1">Αιτήματα Υποβληθέντα</div>
          </div>
          <div className="bg-green-50 rounded-xl p-4 text-center">
            <div className="text-3xl font-bold text-green-700">{paid}<span className="text-base font-normal text-green-500">/{totalSlots}</span></div>
            <div className="text-xs text-green-600 mt-1">Δίμηνα Πληρωμένα</div>
          </div>
        </div>

        {/* Period grid */}
        <div className="grid grid-cols-3 gap-2 mb-5">
          {Array.from({ length: totalSlots }, (_, i) => {
            const periodNum = i + 1
            const isPaid = periodNum <= paid
            const isSubmitted = !isPaid && periodNum <= submitted
            return (
              <div
                key={i}
                className={`rounded-xl border p-3 text-center text-xs font-semibold ${
                  isPaid ? 'bg-green-100 border-green-300 text-green-800' :
                  isSubmitted ? 'bg-blue-100 border-blue-300 text-blue-800' :
                  'bg-gray-50 border-gray-200 text-gray-400'
                }`}
              >
                <div className="text-lg mb-0.5">
                  {isPaid ? '✓' : isSubmitted ? '⏳' : '·'}
                </div>
                <div>{PERIOD_LABELS[i]} Δίμηνο</div>
                <div className="text-xs font-normal mt-0.5">
                  {isPaid ? 'Πληρωμένο' : isSubmitted ? 'Υποβλήθηκε' : 'Εκκρεμεί'}
                </div>
              </div>
            )
          })}
        </div>

        {/* Counters */}
        <div className="flex gap-4 flex-wrap">
          <div className="flex-1 min-w-40">
            <label className="text-xs text-gray-500 block mb-1">Αιτήματα υποβληθέντα</label>
            <div className="flex items-center gap-2">
              <button
                className="w-8 h-8 rounded-lg border bg-gray-50 hover:bg-gray-100 text-gray-700 font-bold disabled:opacity-40"
                disabled={saving || submitted <= 0}
                onClick={() => save({ requests_submitted: submitted - 1 })}
              >−</button>
              <span className="text-lg font-bold w-8 text-center">{submitted}</span>
              <button
                className="w-8 h-8 rounded-lg border bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold disabled:opacity-40"
                disabled={saving || submitted >= totalSlots}
                onClick={() => save({ requests_submitted: submitted + 1 })}
              >+</button>
            </div>
          </div>
          <div className="flex-1 min-w-40">
            <label className="text-xs text-gray-500 block mb-1">Δίμηνα πληρωμένα από ΔΥΠΑ</label>
            <div className="flex items-center gap-2">
              <button
                className="w-8 h-8 rounded-lg border bg-gray-50 hover:bg-gray-100 text-gray-700 font-bold disabled:opacity-40"
                disabled={saving || paid <= 0}
                onClick={() => save({ periods_paid: paid - 1 })}
              >−</button>
              <span className="text-lg font-bold w-8 text-center">{paid}</span>
              <button
                className="w-8 h-8 rounded-lg border bg-green-50 hover:bg-green-100 text-green-700 font-bold disabled:opacity-40"
                disabled={saving || paid >= totalSlots}
                onClick={() => save({ periods_paid: paid + 1 })}
              >+</button>
            </div>
          </div>
        </div>

        {submitted > paid && (
          <div className="mt-4 text-xs text-orange-600 bg-orange-50 rounded-lg px-3 py-2">
            {submitted - paid} {submitted - paid === 1 ? 'αίτημα υποβλήθηκε' : 'αιτήματα υποβλήθηκαν'} αλλά δεν έχουν εισπραχθεί ακόμα από τη ΔΥΠΑ.
          </div>
        )}
      </Card>

      {/* Notes */}
      <Card title="Σημειώσεις">
        <textarea
          className="w-full text-sm border rounded-lg px-3 py-2 h-24 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 resize-none"
          placeholder="Σημειώσεις για το πρόγραμμα πρόσληψης..."
          value={data.notes || ''}
          disabled={saving}
          onChange={e => setData(prev => ({ ...prev, notes: e.target.value }))}
          onBlur={e => save({ notes: e.target.value })}
        />
      </Card>
    </div>
  )
}
