import { useState, useEffect, useRef, useMemo } from 'react'
import { getLeadComms, getCommsEmailBody } from '../api'

const fmt = (iso) => {
  try { return new Date(iso).toLocaleString('el-GR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) }
  catch { return iso }
}

function EmailCard({ it }) {
  const [open, setOpen] = useState(false)
  const [body, setBody] = useState(null)
  const [busy, setBusy] = useState(false)
  const toggle = async () => {
    setOpen(o => !o)
    if (!body && !busy) {
      setBusy(true)
      try { setBody(await getCommsEmailBody(it.mailbox, it.message_id)) }
      catch (e) { setBody({ body: e.response?.data?.detail || 'Σφάλμα φόρτωσης', attachments: [] }) }
      finally { setBusy(false) }
    }
  }
  const out = it.direction === 'out'
  return (
    <div className={`border rounded-lg p-2.5 bg-white ${out ? 'border-blue-200' : 'border-amber-200'}`}>
      <div className="flex items-center gap-2 text-[11px] text-gray-500">
        <span className={`px-1.5 py-0.5 rounded font-semibold ${out ? 'bg-blue-100 text-blue-700' : 'bg-amber-100 text-amber-700'}`}>{out ? '→ Εξερχόμενο' : '← Εισερχόμενο'}</span>
        <span>✉️ Email</span><span className="ml-auto">{fmt(it.ts)}</span>
      </div>
      <div className="text-sm font-semibold text-gray-800 mt-1">{it.subject}</div>
      <div className="text-[11px] text-gray-400 truncate">{it.from} → {it.to}</div>
      {!open && <div className="text-xs text-gray-600 mt-1 line-clamp-2">{it.snippet}</div>}
      {open && (
        <div className="text-xs text-gray-700 mt-2 whitespace-pre-wrap break-words max-h-72 overflow-y-auto border-t pt-2">
          {busy ? 'Φόρτωση…' : (body?.body || it.snippet)}
          {body?.attachments?.length > 0 && <div className="mt-2 text-gray-500">📎 {body.attachments.join(', ')}</div>}
        </div>
      )}
      <button onClick={toggle} className="text-[11px] text-blue-600 hover:underline mt-1">{open ? 'Απόκρυψη' : 'Ανάγνωση'}</button>
    </div>
  )
}

function ViberBubble({ it }) {
  const out = it.direction === 'out'
  return (
    <div className={`flex ${out ? 'justify-end' : 'justify-start'}`}>
      <div className={`max-w-[80%] rounded-2xl px-3 py-1.5 text-sm ${out ? 'bg-violet-500 text-white' : 'bg-white border text-gray-800'}`}>
        <div className={`text-[10px] mb-0.5 ${out ? 'text-violet-100' : 'text-gray-400'}`}>💜 {it.channel_label}{it.author ? ` · ${it.author}` : ''} · {fmt(it.ts)}</div>
        <div className="whitespace-pre-wrap break-words">{it.text || (it.attachments?.length ? '📎 συνημμένο' : '')}</div>
        {it.attachments?.map((a, i) => a.url && <a key={i} href={a.url} target="_blank" rel="noreferrer" className={`block text-[11px] underline ${out ? 'text-white' : 'text-blue-600'}`}>📎 {a.type || 'αρχείο'}</a>)}
      </div>
    </div>
  )
}

export default function LeadComms({ leadId }) {
  const [opened, setOpened] = useState(false)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [tab, setTab] = useState('all')
  const [days, setDays] = useState(90)
  const boxRef = useRef(null)

  const load = async (d = days) => {
    setLoading(true)
    try { setData(await getLeadComms(leadId, d)) } catch (e) { setData({ error: e.response?.data?.detail || 'Σφάλμα φόρτωσης' }) }
    finally { setLoading(false) }
  }
  useEffect(() => { if (opened) load(days) }, [opened, days]) // eslint-disable-line

  const items = useMemo(() => {
    if (!data || data.error) return []
    const v = data.viber?.items || [], e = data.email?.items || []
    const all = tab === 'viber' ? v : tab === 'email' ? e : [...v, ...e]
    return all.slice().sort((a, b) => new Date(a.ts) - new Date(b.ts))
  }, [data, tab])

  useEffect(() => { if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight }, [items])

  const nV = data?.viber?.items?.length || 0
  const nE = data?.email?.items?.length || 0
  const notes = []
  if (data?.viber && ['not_configured', 'error'].includes(data.viber.status)) notes.push(`Viber: ${data.viber.hint || data.viber.status}`)
  if (data?.viber?.status === 'no_phone') notes.push('Viber: το lead δεν έχει τηλέφωνο.')
  if (data?.email && ['not_configured', 'error'].includes(data.email.status)) {
    notes.push(`Email: ${data.email.hint || (data.email.errors || []).map(x => x.hint).join(' ') || data.email.status}`)
  }
  if (data?.email?.status === 'no_email') notes.push('Email: το lead δεν έχει έγκυρο email.')
  if (data?.email?.errors?.length && data.email.status === 'ok') notes.push(`Email (μερικό): ${data.email.errors[0].hint}`)

  return (
    <details className="mb-3 bg-violet-50/40 border border-violet-100 rounded-lg p-3" onToggle={e => { if (e.target.open) setOpened(true) }}>
      <summary className="text-sm font-semibold text-violet-700 cursor-pointer">
        💬 Επικοινωνία — Viber & Email {data && !data.error ? <span className="font-normal text-gray-500">({nV} Viber · {nE} email, τελευταίες {days} ημέρες)</span> : null}
      </summary>
      <div className="mt-3">
        <div className="flex flex-wrap items-center gap-2 mb-2">
          {[['all', 'Όλα'], ['viber', `Viber (${nV})`], ['email', `Email (${nE})`]].map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)} className={`px-2.5 py-1 rounded-full text-xs border ${tab === k ? 'bg-violet-100 border-violet-400 text-violet-700' : 'bg-white border-gray-300 text-gray-600'}`}>{l}</button>
          ))}
          <select value={days} onChange={e => setDays(Number(e.target.value))} className="ml-auto text-xs border rounded px-2 py-1">
            <option value={30}>30 ημέρες</option><option value={90}>3 μήνες</option><option value={180}>6 μήνες</option><option value={365}>1 έτος</option>
          </select>
          <button onClick={() => load()} className="text-xs text-blue-600 hover:underline">↻ Ανανέωση</button>
        </div>
        {loading && <div className="text-xs text-gray-400">Φόρτωση…</div>}
        {data?.error && <div className="text-xs text-red-600">{data.error}</div>}
        {notes.map((n, i) => <div key={i} className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2 mb-2">{n}</div>)}
        <div ref={boxRef} className="space-y-2 max-h-96 overflow-y-auto pr-1">
          {!loading && data && !data.error && items.length === 0 && <div className="text-xs text-gray-400">Δεν βρέθηκαν μηνύματα.</div>}
          {items.map(it => it.channel === 'viber' ? <ViberBubble key={it.id} it={it} /> : <EmailCard key={it.id} it={it} />)}
        </div>
      </div>
    </details>
  )
}
