import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import { getLeadActivityStats, getLeadActivityDetail } from '../api'

const iso = (d) => { const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 10) }
const KIND = { comment: 'Σχόλιο', status: 'Status', reminder: 'Reminder', message: 'Μήνυμα' }
const dayLabel = (s) => { const d = new Date(s + 'T12:00:00'); return d.toLocaleDateString('el-GR', { weekday: 'short', day: '2-digit', month: '2-digit' }) }

export default function LeadActivityPage() {
  const today = iso(new Date())
  const [from, setFrom] = useState(today)
  const [to, setTo] = useState(today)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [detail, setDetail] = useState(null)   // {user, day, leads}

  const load = useCallback(async () => {
    setLoading(true)
    try { setData(await getLeadActivityStats({ date_from: from, date_to: to })); setDetail(null) }
    catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα φόρτωσης', { id: 'la-err' }) }
    finally { setLoading(false) }
  }, [from, to])
  useEffect(() => { load() }, [load])

  const preset = (k) => {
    const t = new Date()
    if (k === 'today') { setFrom(iso(t)); setTo(iso(t)) }
    if (k === 'yesterday') { const y = new Date(t); y.setDate(t.getDate() - 1); setFrom(iso(y)); setTo(iso(y)) }
    if (k === 'week') { const m = new Date(t); m.setDate(t.getDate() - ((t.getDay() + 6) % 7)); setFrom(iso(m)); setTo(iso(t)) }
    if (k === 'month') { setFrom(iso(new Date(t.getFullYear(), t.getMonth(), 1))); setTo(iso(t)) }
    if (k === '7') { const m = new Date(t); m.setDate(t.getDate() - 6); setFrom(iso(m)); setTo(iso(t)) }
  }

  const open = async (row, day) => {
    try {
      const d = await getLeadActivityDetail({ user_id: row.user_id, ...(day ? { day } : { date_from: from, date_to: to }) })
      setDetail({ user: row.name, day, leads: d.leads })
    } catch { toast.error('Σφάλμα') }
  }

  const days = data?.days || []
  const showDays = days.length > 1 && days.length <= 31
  const max = Math.max(1, ...(data?.rows || []).map(r => r.leads))

  return (
    <div className="p-4 md:p-6 max-w-7xl mx-auto">
      <h1 className="text-xl font-bold text-gray-900">Επεξεργασία leads ανά σύμβουλο</h1>
      <p className="text-sm text-gray-500 mt-1">Ένα lead μετράει ως «επεξεργασμένο» όταν ο σύμβουλος έβαλε σχόλιο, άλλαξε status, άλλαξε reminder ή έστειλε μήνυμα στον πελάτη. Κάθε lead μετράται μία φορά ανά σύμβουλο.</p>

      <div className="flex flex-wrap items-center gap-2 mt-4 bg-white border rounded-lg p-3">
        {[['today', 'Σήμερα'], ['yesterday', 'Χθες'], ['7', '7 ημέρες'], ['week', 'Αυτή την εβδομάδα'], ['month', 'Αυτόν τον μήνα']].map(([k, l]) => (
          <button key={k} onClick={() => preset(k)} className="text-xs px-3 py-1.5 rounded-full border hover:bg-gray-50">{l}</button>
        ))}
        <span className="mx-2 text-gray-300">|</span>
        <label className="text-xs text-gray-600">Από <input type="date" value={from} max={to} onChange={e => setFrom(e.target.value)} className="border rounded px-2 py-1 ml-1" /></label>
        <label className="text-xs text-gray-600">Έως <input type="date" value={to} min={from} onChange={e => setTo(e.target.value)} className="border rounded px-2 py-1 ml-1" /></label>
        {loading && <span className="text-xs text-gray-400">Φόρτωση…</span>}
        {data && <span className="ml-auto text-sm text-gray-700">Σύνολο μοναδικών leads: <b>{data.unique_leads}</b></span>}
      </div>
      {data?.by_program && Object.keys(data.by_program).length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {Object.entries(data.by_program).map(([p, n]) => <span key={p} className="text-xs px-2 py-1 rounded-full bg-violet-50 text-violet-800 border border-violet-200">{p}: <b>{n}</b></span>)}
        </div>
      )}

      {data && (
        <div className="mt-4 bg-white border rounded-lg overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-xs text-gray-500">
              <tr>
                <th className="text-left px-3 py-2">Σύμβουλος</th>
                <th className="px-3 py-2 text-right">Leads</th>
                <th className="px-3 py-2 w-40"></th>
                <th className="px-3 py-2 text-left">Προγράμματα</th>
                <th className="px-2 py-2">Σχόλια</th><th className="px-2 py-2">Status</th>
                <th className="px-2 py-2">Reminder</th><th className="px-2 py-2">Μηνύματα</th>
                {showDays && days.map(d => <th key={d} className="px-2 py-2 whitespace-nowrap font-normal">{dayLabel(d)}</th>)}
              </tr>
            </thead>
            <tbody>
              {data.rows.map(r => (
                <tr key={r.user_id} className="border-t hover:bg-gray-50">
                  <td className="px-3 py-2 font-medium">{r.name}</td>
                  <td className="px-3 py-2 text-right"><button onClick={() => open(r, null)} className="font-bold text-blue-700 hover:underline">{r.leads}</button></td>
                  <td className="px-3 py-2"><div className="h-2 bg-gray-100 rounded"><div className="h-2 bg-blue-500 rounded" style={{ width: `${(r.leads / max) * 100}%` }} /></div></td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {Object.entries(r.by_program || {}).map(([p, n]) => <span key={p} className="text-[11px] px-1.5 py-0.5 rounded bg-violet-50 text-violet-800 border border-violet-200 whitespace-nowrap">{p} <b>{n}</b></span>)}
                    </div>
                  </td>
                  {['comment', 'status', 'reminder', 'message'].map(k => <td key={k} className="px-2 py-2 text-center text-gray-600">{r.kinds[k] || '–'}</td>)}
                  {showDays && days.map(d => (
                    <td key={d} className="px-2 py-2 text-center">
                      {r.by_day[d] ? <button onClick={() => open(r, d)} className="text-blue-700 hover:underline">{r.by_day[d]}</button> : <span className="text-gray-300">0</span>}
                    </td>
                  ))}
                </tr>
              ))}
              {data.rows.length === 0 && <tr><td colSpan={9} className="px-3 py-6 text-center text-gray-400">Καμία δραστηριότητα στην περίοδο.</td></tr>}
            </tbody>
          </table>
          <div className="px-3 py-2 text-[11px] text-gray-400 border-t">{data.note}</div>
        </div>
      )}

      {detail && (
        <div className="mt-4 bg-white border rounded-lg p-3">
          <div className="flex items-center">
            <h2 className="font-semibold text-sm">{detail.user} — {detail.day ? dayLabel(detail.day) : `${from} → ${to}`} ({detail.leads.length} leads)</h2>
            <button onClick={() => setDetail(null)} className="ml-auto text-xs text-gray-500">Κλείσιμο</button>
          </div>
          <div className="mt-2 divide-y">
            {detail.leads.map(l => (
              <div key={l.lead_id} className="py-1.5 flex flex-wrap items-center gap-2 text-sm">
                <Link to={`/leads?open=${l.lead_id}`} className="text-blue-700 hover:underline font-medium">{l.name}</Link>
                <span className="text-xs text-gray-500">{l.program} · {l.status}</span>
                <span className="ml-auto flex gap-1">
                  {Object.entries(l.kinds).map(([k, n]) => <span key={k} className="text-[11px] px-2 py-0.5 rounded-full bg-gray-100 text-gray-700">{KIND[k] || k} ×{n}</span>)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
