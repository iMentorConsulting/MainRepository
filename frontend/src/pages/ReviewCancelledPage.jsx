import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import { getReviewCancelled, restoreCancelledLeads } from '../api'

const fmtDate = (iso) => { try { return new Date(iso).toLocaleDateString('el-GR') } catch { return '' } }

export default function ReviewCancelledPage() {
  const [days, setDays] = useState(90)
  const [data, setData] = useState(null)
  const [sel, setSel] = useState(new Set())
  const [onlyHigh, setOnlyHigh] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try { setData(await getReviewCancelled(days)); setSel(new Set()) }
    catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα φόρτωσης') }
  }, [days])
  useEffect(() => { load() }, [load])

  const items = (data?.items || []).filter(i => !onlyHigh || i.priority === 'high')
  const toggle = (id) => setSel(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  const allOn = items.length > 0 && items.every(i => sel.has(i.id))

  const restore = async (status) => {
    const ids = [...sel]
    if (!ids.length) return
    if (!confirm(`Επαναφορά ${ids.length} leads από CANCEL σε ${status};`)) return
    setBusy(true)
    try { const r = await restoreCancelledLeads(ids, status); toast.success(`Επαναφέρθηκαν ${r.restored} leads`); load() }
    catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') } finally { setBusy(false) }
  }

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto">
      <h1 className="text-xl font-bold text-gray-900">Έλεγχος αυτόματων ακυρώσεων</h1>
      <p className="text-sm text-gray-500 mb-4">
        Leads σε CANCEL που <b>κανένας σύμβουλος δεν έχει αγγίξει</b> και μοιάζουν ύποπτα: το Logistis άνοιξε υπόθεση, είναι νέα επιχείρηση υπό ίδρυση, ή ο ΕΡΜΗΣ τα σημείωσε «ineligible».
        Τίποτα δεν αλλάζει χωρίς τη δική σας επιλογή.
      </p>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <select value={days} onChange={e => setDays(Number(e.target.value))} className="text-sm border rounded-lg px-2 py-1">
          <option value={30}>Τελευταίες 30 ημέρες</option><option value={90}>Τελευταίες 90 ημέρες</option><option value={180}>Τελευταίες 180 ημέρες</option>
        </select>
        <label className="text-xs text-gray-600 flex items-center gap-1"><input type="checkbox" checked={onlyHigh} onChange={e => setOnlyHigh(e.target.checked)} /> Μόνο ισχυρές ενδείξεις (υπόθεση Logistis / νέα επιχείρηση)</label>
        <span className="text-xs text-gray-400 ml-auto">{data ? `${items.length} leads` : ''}</span>
      </div>
      {sel.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 mb-3 p-2 rounded-lg bg-violet-50 border border-violet-200 text-sm">
          <span>{sel.size} επιλεγμένα</span>
          <button disabled={busy} onClick={() => restore('NEW LEAD')} className="px-3 py-1 rounded-lg bg-blue-600 text-white text-xs font-semibold">Επαναφορά σε NEW LEAD</button>
          <button disabled={busy} onClick={() => restore('HOT')} className="px-3 py-1 rounded-lg bg-red-500 text-white text-xs font-semibold">Επαναφορά σε HOT</button>
        </div>
      )}
      <div className="bg-white rounded-xl border overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-xs text-gray-500">
            <tr>
              <th className="p-2 w-8"><input type="checkbox" checked={allOn} onChange={() => setSel(allOn ? new Set() : new Set(items.map(i => i.id)))} /></th>
              <th className="p-2 text-left">Πελάτης</th><th className="p-2 text-left">ΑΦΜ</th><th className="p-2 text-left">Πρόγραμμα</th>
              <th className="p-2 text-left">Ενδείξεις</th><th className="p-2 text-left">Σύμβουλος</th><th className="p-2 text-left">Ημ/νία</th><th className="p-2"></th>
            </tr>
          </thead>
          <tbody>
            {!data && <tr><td colSpan={8} className="p-6 text-center text-gray-400">Φόρτωση…</td></tr>}
            {data && items.length === 0 && <tr><td colSpan={8} className="p-6 text-center text-gray-400">Δεν βρέθηκαν leads για έλεγχο.</td></tr>}
            {items.map(i => (
              <tr key={i.id} className={`border-t ${i.priority === 'high' ? 'bg-amber-50/40' : ''}`}>
                <td className="p-2"><input type="checkbox" checked={sel.has(i.id)} onChange={() => toggle(i.id)} /></td>
                <td className="p-2 font-medium text-gray-800">{i.name || '—'}<div className="text-[11px] text-gray-400">{i.phone || ''}</div></td>
                <td className="p-2 text-gray-600">{i.afm || '—'}</td>
                <td className="p-2 text-gray-600 max-w-[220px]">{i.program || '—'}</td>
                <td className="p-2">{i.reasons.map(r => <span key={r} className={`inline-block mr-1 mb-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${r.startsWith('Υπόθεση') || r.startsWith('Νέα') ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-600'}`}>{r}</span>)}</td>
                <td className="p-2 text-gray-600">{i.assigned_name || '—'}</td>
                <td className="p-2 text-gray-500 whitespace-nowrap">{fmtDate(i.created_at)}</td>
                <td className="p-2"><Link to={`/leads?open=${i.id}`} className="text-xs text-blue-600 hover:underline">Καρτέλα →</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
