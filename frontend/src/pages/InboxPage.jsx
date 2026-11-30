import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import {
  getInboxConversations, getInboxThread, markInboxRead, sendInboxMessage, sendInboxImage, getInboxSummary,
  setupChatwootWebhook, getInboxWebhookUrl, pollInboxNow, markInboxUnread, startInboxBacklog, getInboxBacklogStatus, createLeadFromUnmatched, getAuth,
} from '../api'
import { setInboxSummary, useInbox } from '../inboxStore'
import { defaultReplySubject } from '../utils/mailSubject'
import Attachments, { EmojiPalette, useImagePick, ImagePickButton, ImagePreview } from '../components/Attachments'

const fmtTime = (iso) => {
  try {
    const d = new Date(iso); const now = new Date()
    const same = d.toDateString() === now.toDateString()
    return same ? d.toLocaleTimeString('el-GR', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString('el-GR', { day: '2-digit', month: '2-digit' })
  } catch { return '' }
}
const fmtFull = (iso) => { try { return new Date(iso).toLocaleString('el-GR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return iso } }
const chIcon = (c) => (c === 'viber' ? '💜' : '✉️')

function Bubble({ m }) {
  const out = m.direction === 'out'
  const [open, setOpen] = useState(false)
  if (m.channel === 'email') {
    const long = (m.text || '').length > 280
    return (
      <div className={`flex ${out ? 'justify-end' : 'justify-start'}`}>
        <div className={`max-w-[85%] rounded-xl border p-3 text-sm ${out ? 'bg-blue-50 border-blue-200' : 'bg-amber-50 border-amber-200'}`}>
          <div className="text-[10px] text-gray-500 mb-1">✉️ Email · {out ? `→ ${m.sent_by || 'εξερχόμενο'}` : '← εισερχόμενο'} · {fmtFull(m.ts)}</div>
          <div className="font-semibold text-gray-800">{m.subject}</div>
          <div className="mt-1 text-gray-700 whitespace-pre-wrap break-words">{open || !long ? m.text : `${m.text.slice(0, 280)}…`}</div>
          {long && <button onClick={() => setOpen(o => !o)} className="text-[11px] text-blue-600 hover:underline mt-1">{open ? 'Λιγότερα' : 'Περισσότερα'}</button>}
          {m.attachments?.length > 0 && <div className="mt-1 text-[11px] text-gray-500">📎 {m.attachments.map(a => a.name || a.type).join(', ')}</div>}
        </div>
      </div>
    )
  }
  return (
    <div className={`flex ${out ? 'justify-end' : 'justify-start'}`}>
      <div className={`max-w-[75%] rounded-2xl px-3 py-1.5 text-sm ${out ? 'bg-violet-500 text-white' : 'bg-white border text-gray-800'}`}>
        <div className={`text-[10px] mb-0.5 ${out ? 'text-violet-100' : 'text-gray-400'}`}>💜 Viber{m.sent_by ? ` · ${m.sent_by}` : ''} · {fmtFull(m.ts)}</div>
        {m.text ? <div className="whitespace-pre-wrap break-words">{m.text}</div> : null}
        <Attachments items={m.attachments} tone={out ? 'light' : 'dark'} />
      </div>
    </div>
  )
}

export default function InboxPage() {
  const isAdmin = getAuth()?.user?.role === 'admin'
  const [params, setParams] = useSearchParams()
  const selected = params.get('lead') ? Number(params.get('lead')) : null
  const [filter, setFilter] = useState('all')
  const [q, setQ] = useState('')
  const [list, setList] = useState([])
  const [loadingList, setLoadingList] = useState(false)
  const [thread, setThread] = useState(null)
  const [loadingThread, setLoadingThread] = useState(false)
  const [channel, setChannel] = useState('viber')
  const [text, setText] = useState('')
  const [subject, setSubject] = useState('')
  const [sending, setSending] = useState(false)
  const [warn, setWarn] = useState('')
  const [bl, setBl] = useState(null)   // backlog import dialog: { phase, dry, result, error }
  const inbox = useInbox()
  const endRef = useRef(null)
  const pick = useImagePick()
  const subjectTouched = useRef(false)

  const loadList = useCallback(async () => {
    setLoadingList(true)
    try { setList(await getInboxConversations({ filter, q: q || undefined })) } catch { /* silent */ } finally { setLoadingList(false) }
  }, [filter, q])
  useEffect(() => { const t = setTimeout(loadList, q ? 300 : 0); return () => clearTimeout(t) }, [loadList, q])
  // refresh the list when new messages arrive
  useEffect(() => { if (inbox.loaded) loadList() }, [inbox.unread_total]) // eslint-disable-line

  const refreshSummary = async () => { try { setInboxSummary(await getInboxSummary()) } catch { /* ignore */ } }

  const openThread = useCallback(async (leadId, quiet = false) => {
    if (!quiet) setLoadingThread(true)
    try {
      const t = await getInboxThread(leadId)
      setThread(t)
      if (!quiet) setChannel(t.last_inbound_channel || (t.lead.phone ? 'viber' : 'email'))
      if (t.in_scope !== false && t.messages.some(m => m.direction === 'in' && !m.is_read)) {
        const r = await markInboxRead(leadId)
        if (r.warnings?.length) setWarn(r.warnings.join(' · '))
        setThread(prev => prev && ({ ...prev, messages: prev.messages.map(m => ({ ...m, is_read: true })) }))
        refreshSummary(); loadList()
      }
    } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα φόρτωσης συνομιλίας'); setThread(null) }
    finally { setLoadingThread(false) }
  }, [loadList])

  useEffect(() => { if (selected) { setWarn(''); setText(''); setSubject(''); openThread(selected) } else setThread(null) }, [selected]) // eslint-disable-line
  // new message in the open conversation
  useEffect(() => { if (selected && inbox.unread_by_lead?.[String(selected)]) openThread(selected, true) }, [inbox.unread_by_lead]) // eslint-disable-line
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }) }, [thread?.messages?.length])
  useEffect(() => { subjectTouched.current = false }, [selected])
  useEffect(() => {
    if (channel === 'email' && !subjectTouched.current && thread) setSubject(defaultReplySubject(thread.messages))
  }, [channel, thread])

  const send = async () => {
    if ((!text.trim() && !(channel === 'viber' && pick.image)) || !selected) return
    setSending(true)
    try {
      if (channel === 'viber' && pick.image) { await sendInboxImage(selected, pick.image, text.trim()); pick.clear() }
      else await sendInboxMessage(selected, { channel, text: text.trim(), subject: channel === 'email' && subject.trim() ? subject.trim() : undefined })
      setText(''); subjectTouched.current = false
      await openThread(selected, true); loadList()
    } catch (e) { toast.error(e.response?.data?.detail || 'Αποτυχία αποστολής') } finally { setSending(false) }
  }

  const runBacklog = async (dry) => {
    setBl({ phase: 'running', dry })
    try {
      await startInboxBacklog(dry)
      for (let i = 0; i < 150; i++) {
        await new Promise(r => setTimeout(r, 2000))
        const st = await getInboxBacklogStatus()
        if (st.state === 'done') { setBl({ phase: 'done', dry, result: st.result }); if (!dry) { loadList(); refreshSummary() } return }
        if (st.state === 'error') { setBl({ phase: 'error', dry, error: st.error }); return }
      }
      setBl({ phase: 'error', dry, error: 'Η διαδικασία αργεί — ξαναδοκιμάστε σε λίγο.' })
    } catch (e) { setBl({ phase: 'error', dry, error: e.response?.data?.detail || 'Σφάλμα' }) }
  }

  const grouped = useMemo(() => thread?.messages || [], [thread])
  const FILTERS = [['all', 'Όλα'], ['unread', 'Μη διαβασμένα'], ['viber', 'Viber'], ['email', 'Email'], ...(isAdmin ? [['nolead', `Χωρίς lead${inbox.unread_nolead ? ` (${inbox.unread_nolead})` : ''}`]] : [])]

  return (
    <div className="flex flex-col h-[calc(100vh-4rem)] md:h-screen">
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b bg-white">
        <h1 className="text-lg font-bold text-gray-900 mr-2">Εισερχόμενα</h1>
        {FILTERS.map(([k, l]) => (
          <button key={k} onClick={() => setFilter(k)} className={`px-3 py-1 rounded-full text-xs border ${filter === k ? 'bg-violet-100 border-violet-400 text-violet-700' : 'bg-white border-gray-300 text-gray-600'}`}>{l}</button>
        ))}
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Αναζήτηση…" className="ml-2 text-xs border rounded-lg px-2 py-1 w-40" />
        <div className="ml-auto flex flex-wrap gap-2">
          {'Notification' in window && Notification.permission === 'default' && (
            <button onClick={() => Notification.requestPermission()} className="text-xs border rounded px-2 py-1 hover:bg-gray-50">🔔 Ειδοποιήσεις browser</button>
          )}
          {isAdmin && <>
            <button onClick={async () => { try { const r = await setupChatwootWebhook(); toast.success(r.already ? 'Το webhook Chatwoot υπάρχει ήδη' : 'Το webhook Chatwoot συνδέθηκε') } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') } }} className="text-xs border rounded px-2 py-1 hover:bg-gray-50">🔗 Σύνδεση Chatwoot</button>
            <button onClick={async () => { try { const r = await getInboxWebhookUrl(); try { await navigator.clipboard.writeText(r.url) } catch { /* ignore */ } window.prompt('URL για το Chatwoot webhook (αντιγράφηκε — Settings → Integrations → Webhooks → Add new webhook, event: Message created):', r.url) } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') } }} className="text-xs border rounded px-2 py-1 hover:bg-gray-50">📋 URL webhook</button>
            <button onClick={() => setBl({ phase: 'idle', dry: true })} className="text-xs border rounded px-2 py-1 hover:bg-gray-50">📥 Μη διαβασμένα (30 ημ.)</button>
            <button onClick={async () => { try { const r = await pollInboxNow(); toast.success(`Gmail: ${r.stored ?? 0} νέα · ${r.skipped || 'ok'}`); loadList(); refreshSummary() } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') } }} className="text-xs border rounded px-2 py-1 hover:bg-gray-50">↻ Έλεγχος Gmail τώρα</button>
          </>}
        </div>
      </div>

      <div className="flex flex-1 min-h-0">
        {/* Conversation list */}
        <div className={`${selected ? 'hidden md:block' : 'block'} w-full md:w-80 border-r bg-white overflow-y-auto`}>
          {loadingList && list.length === 0 && <div className="p-4 text-xs text-gray-400">Φόρτωση…</div>}
          {!loadingList && list.length === 0 && <div className="p-4 text-xs text-gray-400">Δεν υπάρχουν συνομιλίες.</div>}
          {list.map(c => (
            <div key={`${c.lead_id || c.contact}-${c.channel || ''}`}
              onClick={() => c.lead_id && setParams({ lead: c.lead_id })}
              className={`px-3 py-2.5 border-b cursor-pointer hover:bg-violet-50/50 ${selected === c.lead_id ? 'bg-violet-50' : ''}`}>
              <div className="flex items-center gap-2">
                <span className={`text-sm truncate ${c.unread ? 'font-bold text-gray-900' : 'font-medium text-gray-700'}`}>{c.name}</span>
                <span className="ml-auto text-[10px] text-gray-400 shrink-0">{fmtTime(c.last_ts)}</span>
              </div>
              <div className="flex items-center gap-2 mt-0.5">
                <span className={`text-xs truncate ${c.unread ? 'text-gray-800' : 'text-gray-500'}`}>{c.channel ? chIcon(c.channel) : ''} {c.direction === 'out' ? 'Εσείς: ' : ''}{c.snippet}</span>
                {c.unread > 0 && <span className="ml-auto shrink-0 text-[10px] font-bold bg-violet-600 text-white rounded-full px-1.5 py-0.5">{c.unread}</span>}
              </div>
              {c.program && <div className="text-[10px] text-gray-400 mt-0.5 truncate">{c.program_title || c.program}{isAdmin && c.assigned_name ? ` · ${c.assigned_name}` : ''}</div>}
              {filter === 'nolead' && isAdmin && (
                <button onClick={async (e) => { e.stopPropagation(); try { const r = await createLeadFromUnmatched({ contact: c.contact, name: c.name, channel: c.channel }); toast.success('Δημιουργήθηκε lead'); setParams({ lead: r.lead_id }); setFilter('all') } catch (er) { toast.error(er.response?.data?.detail || 'Σφάλμα') } }}
                  className="mt-1 text-[11px] text-blue-600 hover:underline">➕ Δημιουργία lead</button>
              )}
            </div>
          ))}
        </div>

        {/* Thread */}
        <div className={`${selected ? 'flex' : 'hidden md:flex'} flex-1 flex-col min-w-0 bg-gray-50`}>
          {!selected && <div className="m-auto text-sm text-gray-400">Επιλέξτε συνομιλία</div>}
          {selected && (
            <>
              <div className="flex items-center gap-2 px-4 py-2 border-b bg-white">
                <button onClick={() => setParams({})} className="md:hidden text-sm text-blue-600">←</button>
                <div className="min-w-0">
                  <div className="font-semibold text-gray-900 truncate">{thread?.lead?.name || '…'}</div>
                  <div className="text-[11px] text-gray-500 truncate">{thread?.lead?.program} · {thread?.lead?.phone || '—'} · {thread?.lead?.email || '—'}</div>
                </div>
                <button
                  onClick={async () => {
                    try {
                      const r = await markInboxUnread(selected)
                      if (r.warnings?.length) toast.error(r.warnings.join(' · '))
                      else toast.success('Σημάνθηκε ως μη διαβασμένο — θα το βρείτε στα «Μη διαβασμένα»')
                      setParams({}); refreshSummary(); loadList()
                    } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') }
                  }}
                  title="Σήμανση ως μη διαβασμένο (Viber & Gmail) για να το χειριστώ αργότερα"
                  className="ml-auto text-[11px] text-gray-500 border border-gray-300 rounded-full px-2.5 py-1 hover:bg-gray-50 shrink-0">
                  ✉️ Μη διαβασμένο
                </button>
                <Link to={`/leads?open=${selected}`} className="text-xs text-blue-600 hover:underline shrink-0">Καρτέλα lead →</Link>
              </div>
              {thread?.client_leads?.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 px-4 py-1.5 bg-white border-b text-[11px]">
                  <span className="text-gray-400">Leads πελάτη:</span>
                  {thread.client_leads.map(cl => (
                    <Link key={cl.id} to={`/leads?open=${cl.id}`} title={`${cl.status}${cl.assigned_name ? ' · ' + cl.assigned_name : ''}`}
                      className={`px-2 py-0.5 rounded-full border ${cl.current ? 'bg-violet-100 border-violet-400 text-violet-700 font-semibold' : 'bg-gray-50 border-gray-300 text-gray-600 hover:bg-gray-100'}`}>
                      {cl.program || 'Lead'} · {cl.status}
                    </Link>
                  ))}
                </div>
              )}
              {warn && <div className="mx-4 mt-2 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">{warn}</div>}
              <div className="flex-1 overflow-y-auto p-4 space-y-2">
                {loadingThread && <div className="text-xs text-gray-400">Φόρτωση ιστορικού…</div>}
                {!loadingThread && grouped.length === 0 && <div className="text-xs text-gray-400">Δεν υπάρχουν μηνύματα (τελευταίοι 3 μήνες).</div>}
                {grouped.map(m => <Bubble key={m.id} m={m} />)}
                <div ref={endRef} />
              </div>
              <div className="border-t bg-white p-3">
                <div className="flex items-center gap-2 mb-2">
                  {[['viber', '💜 Viber', !!thread?.lead?.phone], ['email', '✉️ Email', !!thread?.lead?.email]].map(([k, l, ok]) => (
                    <button key={k} disabled={!ok} onClick={() => setChannel(k)} className={`px-3 py-1 rounded-full text-xs border disabled:opacity-40 ${channel === k ? 'bg-violet-100 border-violet-400 text-violet-700' : 'bg-white border-gray-300 text-gray-600'}`}>{l}</button>
                  ))}
                  <EmojiPalette onPick={e => setText(t => t + e)} />
                  {channel === 'viber' && <ImagePickButton pick={pick} />}
                  {channel === 'viber' && <span className="ml-auto text-[11px] text-gray-400">{text.length}/1000</span>}
                </div>
                {channel === 'viber' && <ImagePreview pick={pick} />}
                {channel === 'email' && (
                  <div className="mb-2">
                    <input value={subject} onChange={e => { subjectTouched.current = true; setSubject(e.target.value) }} placeholder="Θέμα" className="w-full text-sm border rounded-lg px-3 py-1.5" />
                    <div className="text-[10px] text-gray-400 mt-0.5">Αφήστε το θέμα όπως είναι ώστε η απάντηση να μείνει στο ίδιο νήμα.</div>
                  </div>
                )}
                <div className="flex gap-2">
                  <textarea value={text} onChange={e => setText(e.target.value)} rows={3} maxLength={channel === 'viber' ? 1000 : 20000}
                    onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') send() }} onPaste={channel === 'viber' ? pick.onPaste : undefined}
                    placeholder={channel === 'viber' ? 'Απάντηση Viber… (Ctrl+Enter για αποστολή)' : 'Απάντηση email… (Ctrl+Enter για αποστολή)'}
                    className="flex-1 text-sm border rounded-lg px-3 py-2 resize-none focus:ring-2 focus:ring-violet-400" />
                  <button onClick={send} disabled={sending || (!text.trim() && !(channel === 'viber' && pick.image))} className="self-end px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold disabled:opacity-50">{sending ? '…' : 'Αποστολή'}</button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
      {bl && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-5">
            <div className="flex items-center mb-3">
              <h2 className="font-bold text-gray-900">Εισαγωγή μη διαβασμένων (τελευταίες 30 ημέρες)</h2>
              <button onClick={() => setBl(null)} className="ml-auto text-gray-400 hover:text-gray-700">✕</button>
            </div>
            {bl.phase === 'idle' && (
              <div className="text-sm text-gray-600 space-y-3">
                <p>Φέρνει στο CM τα email (Gmail) και τα Viber (Chatwoot) που είναι ακόμα <b>μη διαβασμένα</b> και <b>δεν έχουν απαντηθεί</b>, για πελάτες που έχουν lead. Τα Viber από άγνωστους αριθμούς πάνε στο «Χωρίς lead».</p>
                <p className="text-xs text-gray-400">Δεν εμφανίζονται ειδοποιήσεις (ήχος/παράθυρα) για το backlog. Πρώτα γίνεται προεπισκόπηση χωρίς καμία αλλαγή.</p>
                <button onClick={() => runBacklog(true)} className="w-full px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold">Προεπισκόπηση</button>
              </div>
            )}
            {bl.phase === 'running' && <div className="text-sm text-gray-600 py-6 text-center">⏳ {bl.dry ? 'Έλεγχος…' : 'Εισαγωγή…'} (μπορεί να πάρει λίγα λεπτά)</div>}
            {bl.phase === 'error' && <div className="text-sm text-red-600">{bl.error}<button onClick={() => setBl({ phase: 'idle', dry: true })} className="block mt-3 text-xs underline text-gray-600">Πίσω</button></div>}
            {bl.phase === 'done' && bl.result && (() => {
              const e = bl.result.emails || {}; const v = bl.result.viber || {}
              return (
                <div className="text-sm text-gray-700 space-y-3">
                  <div className="font-semibold">{bl.dry ? 'Προεπισκόπηση — δεν έγινε καμία αλλαγή' : '✅ Η εισαγωγή ολοκληρώθηκε'}</div>
                  <div className="rounded-lg bg-amber-50 p-3">
                    <div className="font-semibold">✉️ Email</div>
                    <div>Μη διαβασμένα στο Gmail: {e.found ?? 0}</div>
                    <div><b>{bl.dry ? 'Θα εισαχθούν' : 'Εισήχθησαν'}: {e.matched ?? 0}</b> (πελάτες με lead)</div>
                    <div className="text-xs text-gray-500">Ήδη απαντημένα: {e.already_answered ?? 0} · Χωρίς lead (αγνοούνται): {e.unmatched_ignored ?? 0}</div>
                    {e.error && <div className="text-xs text-red-600">{e.error}</div>}
                  </div>
                  <div className="rounded-lg bg-violet-50 p-3">
                    <div className="font-semibold">💜 Viber</div>
                    <div><b>{bl.dry ? 'Θα εισαχθούν' : 'Εισήχθησαν'}: {v.conversations_unread ?? 0} συνομιλίες</b> ({v.messages ?? 0} μηνύματα)</div>
                    <div className="text-xs text-gray-500">Με lead: {v.matched_leads ?? 0} · Χωρίς lead: {v.no_lead ?? 0} · Ήδη απαντημένες: {v.already_answered ?? 0}</div>
                    {v.error && <div className="text-xs text-red-600">{v.error}</div>}
                  </div>
                  {bl.dry
                    ? <button onClick={() => runBacklog(false)} className="w-full px-4 py-2 rounded-lg bg-green-600 hover:bg-green-700 text-white text-sm font-semibold">Εισαγωγή τώρα</button>
                    : <button onClick={() => setBl(null)} className="w-full px-4 py-2 rounded-lg bg-gray-100 text-sm">Κλείσιμο</button>}
                </div>
              )
            })()}
          </div>
        </div>
      )}
    </div>
  )
}
