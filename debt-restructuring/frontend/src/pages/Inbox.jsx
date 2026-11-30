import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import * as api from '../api'
import CommunicationThread from '../components/CommunicationThread'
import { useInbox } from '../components/InboxContext'

const FILTERS = [
  ['all', 'Όλα'], ['unread', 'Μη αναγνωσμένα'], ['viber', '📱 Viber'], ['email', '✉️ Email'],
]

const fmtShort = (ts) => {
  if (!ts) return ''
  const d = new Date(ts)
  const today = new Date()
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString('el-GR', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('el-GR', { day: '2-digit', month: '2-digit' })
}

export default function Inbox({ currentEmployee }) {
  const isAdmin = currentEmployee === 'HARIS'
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const { refresh: refreshSummary, summary } = useInbox()
  const [filter, setFilter] = useState('all')
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [backfill, setBackfill] = useState(null)

  const selLead = params.get('lead') ? Number(params.get('lead')) : null

  useEffect(() => { const id = setTimeout(() => setSearch(q), 350); return () => clearTimeout(id) }, [q])

  const load = useCallback(async () => {
    try {
      const res = await api.getInboxConversations({ filter, q: search })
      setRows(res.data)
    } catch {} finally { setLoading(false) }
  }, [filter, search])

  useEffect(() => { load() }, [load, summary.unread_total, summary.max_id])
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) load() }, 20_000)
    return () => clearInterval(id)
  }, [load])

  // First open: pull the last 3 months from Chatwoot / Gmail (marked read)
  useEffect(() => {
    let timer
    const check = async () => {
      try {
        const st = (await api.getInboxStatus()).data
        setBackfill(st)
        const state = st.backfill?.state
        if (!state) { await api.startInboxBackfill(); timer = setTimeout(check, 4000) }
        else if (state === 'running') timer = setTimeout(check, 5000)
        else { load(); refreshSummary() }
      } catch {}
    }
    check()
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const select = (c) => {
    if (c.lead_id) setParams({ lead: String(c.lead_id) })
  }
  const closeConversation = () => setParams({})
  const isSelected = (c) => selLead && c.lead_ids?.includes(selLead)

  const running = backfill?.backfill?.state === 'running' || (backfill && !backfill.backfill?.state)

  return (
    <div className="p-4 h-[calc(100vh-2rem)] flex flex-col">
      <div className="flex items-center gap-3 mb-3">
        <h1 className="text-xl font-bold text-gray-800">📥 Εισερχόμενα</h1>
        {summary.unread_total > 0 && <span className="text-xs font-bold bg-red-600 text-white rounded-full px-2 py-0.5">{summary.unread_total} μη αναγνωσμένα</span>}
        {running && <span className="text-xs text-blue-600 animate-pulse">Εισαγωγή ιστορικού τελευταίων 3 μηνών…</span>}
        {backfill && !backfill.chatwoot_configured && <span className="text-xs text-amber-600">Chatwoot δεν είναι ρυθμισμένο</span>}
        {backfill && isAdmin && Object.entries(backfill.gmail || {}).map(([mb, g]) => (
          g.ok === false
            ? <span key={mb} className="text-xs text-red-600" title={g.error}>✉️ Gmail {mb}: ΣΦΑΛΜΑ — {String(g.error || '').slice(0, 90)}</span>
            : g.ok ? <span key={mb} className="text-xs text-green-600">✉️ Gmail {mb}: ΟΚ</span> : null
        ))}
        {backfill && isAdmin && (backfill.webhook_secret_set ? <span className="text-xs text-gray-400">webhook secret: {backfill.webhook_secret_length} χαρ.</span> : <span className="text-xs text-amber-600">Λείπει CHATWOOT_WEBHOOK_SECRET (δεν θα έρχονται νέα Viber)</span>)}
      </div>

      <div className="flex-1 min-h-0 grid grid-cols-[340px_1fr] gap-4">
        {/* Conversations */}
        <div className="bg-white rounded-xl border border-gray-100 shadow-sm flex flex-col min-h-0">
          <div className="p-2 border-b border-gray-100 space-y-2">
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Αναζήτηση (όνομα, τηλ, email, κείμενο)…"
              className="w-full border border-gray-200 rounded-lg px-2.5 py-1.5 text-sm" />
            <div className="flex flex-wrap gap-1">
              {FILTERS.map(([id, label]) => (
                <button key={id} onClick={() => setFilter(id)}
                  className={`text-xs px-2 py-0.5 rounded-full font-semibold ${filter === id ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex-1 overflow-y-auto">
            {loading && <div className="p-4 text-sm text-gray-400">Φόρτωση…</div>}
            {!loading && rows.length === 0 && <div className="p-4 text-sm text-gray-400">Δεν υπάρχουν συνομιλίες</div>}
            {rows.map(c => (
              <button key={c.key} onClick={() => select(c)}
                className={`w-full text-left px-3 py-2 border-b border-gray-50 hover:bg-blue-50/50 ${isSelected(c) ? 'bg-blue-50' : ''}`}>
                <div className="flex items-center gap-2">
                  <span className={`text-sm truncate ${c.unread ? 'font-bold text-gray-900' : 'font-medium text-gray-700'}`}>{c.name}</span>
                  <span className="ml-auto text-[10px] text-gray-400 shrink-0">{fmtShort(c.last_ts)}</span>
                  {c.unread > 0 && <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-red-600 text-white text-[10px] font-bold flex items-center justify-center">{c.unread}</span>}
                </div>
                <div className="flex items-center gap-1.5 text-xs text-gray-500 mt-0.5">
                  <span className={`shrink-0 text-[9px] font-bold uppercase rounded px-1 py-px ${c.last_channel === 'viber' ? 'bg-purple-100 text-purple-700' : 'bg-amber-100 text-amber-700'}`}>
                    {c.last_channel === 'viber' ? 'Viber' : 'Email'}
                  </span>
                  <span className="truncate">{c.last_direction === 'out' ? '↩ ' : ''}{c.last_snippet}</span>
                </div>
                <div className="text-[10px] text-gray-400 mt-0.5">
                  {Object.entries(c.by_channel || {}).map(([ch, d]) => `${ch === 'viber' ? 'Viber' : 'Email'}: ${d.count}${d.unread ? ` (${d.unread} νέα)` : ''}`).join(' · ')}
                </div>
                {(c.program || c.assigned_to) && (
                  <div className="text-[10px] text-gray-400 mt-0.5">{[c.program, c.status, c.assigned_to].filter(Boolean).join(' · ')}</div>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Thread */}
        <div className="bg-white rounded-xl border border-gray-100 shadow-sm p-3 flex flex-col min-h-0">
          {!selLead
            ? <div className="m-auto text-gray-400 text-sm">Επίλεξε μια συνομιλία</div>
            : <CommunicationThread
                leadId={selLead} mode="inbox" initialTab={filter === 'viber' || filter === 'email' ? filter : 'all'} currentEmployee={currentEmployee}
                onMarkedUnread={closeConversation}
                onOpenLead={(id) => navigate(`/leads?client=${id}&open=${id}&section=communication`)} />}
        </div>
      </div>
    </div>
  )
}
