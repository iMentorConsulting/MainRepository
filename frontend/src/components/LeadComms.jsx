import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import toast from 'react-hot-toast'
import { getInboxThread, markInboxRead, markInboxUnread, sendInboxMessage, sendInboxImage, getInboxSummary } from '../api'
import { setInboxSummary, useInbox } from '../inboxStore'
import { defaultReplySubject } from '../utils/mailSubject'
import Attachments, { EmojiPalette, useImagePick, ImagePickButton, ImagePreview } from './Attachments'

const fmt = (iso) => {
  try { return new Date(iso).toLocaleString('el-GR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) }
  catch { return iso }
}

function Msg({ m }) {
  const out = m.direction === 'out'
  const [open, setOpen] = useState(false)
  const dot = !m.is_read && !out ? <span className="inline-block w-2 h-2 rounded-full bg-violet-600 mr-1 align-middle" title="Μη διαβασμένο" /> : null
  if (m.channel === 'email') {
    const long = (m.text || '').length > 300
    return (
      <div className={`flex ${out ? 'justify-end' : 'justify-start'}`}>
        <div className={`max-w-[88%] rounded-lg border p-2.5 text-sm ${out ? 'bg-blue-50 border-blue-200' : 'bg-amber-50 border-amber-200'}`}>
          <div className="text-[10px] text-gray-500 mb-0.5">{dot}✉️ Email · {out ? `→ ${m.sent_by || 'εξερχόμενο'}` : '← εισερχόμενο'} · {fmt(m.ts)}</div>
          <div className="font-semibold text-gray-800">{m.subject}</div>
          <div className="mt-1 text-xs text-gray-700 whitespace-pre-wrap break-words">{open || !long ? m.text : `${m.text.slice(0, 300)}…`}</div>
          {long && <button onClick={() => setOpen(o => !o)} className="text-[11px] text-blue-600 hover:underline mt-1">{open ? 'Λιγότερα' : 'Ανάγνωση'}</button>}
          {m.attachments?.length > 0 && <div className="mt-1 text-[11px] text-gray-500">📎 {m.attachments.map(a => a.name || a.type).join(', ')}</div>}
        </div>
      </div>
    )
  }
  return (
    <div className={`flex ${out ? 'justify-end' : 'justify-start'}`}>
      <div className={`max-w-[78%] rounded-2xl px-3 py-1.5 text-sm ${out ? 'bg-violet-500 text-white' : 'bg-white border text-gray-800'}`}>
        <div className={`text-[10px] mb-0.5 ${out ? 'text-violet-100' : 'text-gray-400'}`}>{dot}💜 Viber{m.sent_by ? ` · ${m.sent_by}` : ''} · {fmt(m.ts)}</div>
        {m.text ? <div className="whitespace-pre-wrap break-words">{m.text}</div> : null}
        <Attachments items={m.attachments} tone={out ? 'light' : 'dark'} />
      </div>
    </div>
  )
}

export default function LeadComms({ leadId, autoOpen = false }) {
  const [isOpen, setIsOpen] = useState(!!autoOpen)
  const [thread, setThread] = useState(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [tab, setTab] = useState('all')
  const [channel, setChannel] = useState('viber')
  const [text, setText] = useState('')
  const [subject, setSubject] = useState('')
  const [sending, setSending] = useState(false)
  const [warn, setWarn] = useState('')
  const pick = useImagePick()
  const subjectTouched = useRef(false)
  const suppressRead = useRef(false)   // after "mark unread" we must not auto-mark it read again
  const boxRef = useRef(null)
  const wrapRef = useRef(null)
  const inbox = useInbox()

  const refreshSummary = async () => { try { setInboxSummary(await getInboxSummary()) } catch { /* ignore */ } }

  const load = useCallback(async (initial = false) => {
    setLoading(initial)
    try {
      const t = await getInboxThread(leadId)
      setThread(t); setError('')
      if (initial) setChannel(t.last_inbound_channel || (t.lead.phone ? 'viber' : 'email'))
      if (!suppressRead.current && t.in_scope !== false && t.messages.some(m => m.direction === 'in' && !m.is_read)) {
        const r = await markInboxRead(leadId)
        if (r.warnings?.length) setWarn(r.warnings.join(' · '))
        // keep the blue "new" dots visible for a moment so the consultant sees what was new
        setTimeout(() => setThread(prev => prev && ({ ...prev, messages: prev.messages.map(x => ({ ...x, is_read: true })) })), 4000)
        refreshSummary()
      }
    } catch (e) { setError(e.response?.data?.detail || 'Σφάλμα φόρτωσης') } finally { setLoading(false) }
  }, [leadId])

  useEffect(() => { if (isOpen) { suppressRead.current = false; load(true) } }, [isOpen, load])
  // a new message arrived while the panel is open
  useEffect(() => { if (isOpen && !suppressRead.current && inbox.unread_by_lead?.[String(leadId)]) load(false) }, [inbox.unread_by_lead]) // eslint-disable-line
  // deep link: bring the panel into view
  useEffect(() => { if (autoOpen && wrapRef.current) setTimeout(() => wrapRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 250) }, [autoOpen])

  const items = useMemo(() => {
    const all = thread?.messages || []
    return tab === 'all' ? all : all.filter(m => m.channel === tab)
  }, [thread, tab])
  useEffect(() => { if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight }, [items.length, isOpen])

  // email replies keep the thread's subject unless the consultant edits it
  useEffect(() => {
    if (channel === 'email' && !subjectTouched.current && thread) setSubject(defaultReplySubject(thread.messages))
  }, [channel, thread])

  const nV = (thread?.messages || []).filter(m => m.channel === 'viber').length
  const nE = (thread?.messages || []).filter(m => m.channel === 'email').length
  const unreadNow = (thread?.messages || []).some(m => m.direction === 'in' && !m.is_read)

  const send = async () => {
    if (!text.trim() && !(channel === 'viber' && pick.image)) return
    setSending(true)
    try {
      if (channel === 'viber' && pick.image) { await sendInboxImage(leadId, pick.image, text.trim()); pick.clear() }
      else await sendInboxMessage(leadId, { channel, text: text.trim(), subject: channel === 'email' && subject.trim() ? subject.trim() : undefined })
      setText(''); subjectTouched.current = false
      suppressRead.current = false
      await load(false); refreshSummary()
    } catch (e) { toast.error(e.response?.data?.detail || 'Αποτυχία αποστολής') } finally { setSending(false) }
  }

  const setUnread = async () => {
    try {
      suppressRead.current = true
      const r = await markInboxUnread(leadId)
      if (r.warnings?.length) toast.error(r.warnings.join(' · ')); else toast.success('Σημάνθηκε ως μη διαβασμένο')
      await load(false); refreshSummary()
    } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') }
  }
  const setRead = async () => {
    try {
      suppressRead.current = false
      const r = await markInboxRead(leadId)
      if (r.warnings?.length) toast.error(r.warnings.join(' · ')); else toast.success('Σημάνθηκε ως διαβασμένο')
      await load(false); refreshSummary()
    } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') }
  }

  return (
    <details ref={wrapRef} open={isOpen} onToggle={e => setIsOpen(e.target.open)} className="mb-3 bg-violet-50/40 border border-violet-100 rounded-lg p-3">
      <summary className="text-sm font-semibold text-violet-700 cursor-pointer">
        💬 Επικοινωνία — Viber & Email {thread ? <span className="font-normal text-gray-500">({nV} Viber · {nE} email)</span> : null}
        {unreadNow && <span className="ml-2 text-[10px] font-bold bg-violet-600 text-white rounded-full px-1.5 py-0.5">νέο</span>}
      </summary>
      <div className="mt-3">
        <div className="flex flex-wrap items-center gap-2 mb-2">
          {[['all', 'Όλα'], ['viber', `Viber (${nV})`], ['email', `Email (${nE})`]].map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)} className={`px-2.5 py-1 rounded-full text-xs border ${tab === k ? 'bg-violet-100 border-violet-400 text-violet-700' : 'bg-white border-gray-300 text-gray-600'}`}>{l}</button>
          ))}
          <div className="ml-auto flex items-center gap-2">
            {unreadNow
              ? <button onClick={setRead} className="text-[11px] text-gray-600 border border-gray-300 rounded-full px-2.5 py-1 hover:bg-gray-50">✓ Σήμανση ως διαβασμένο</button>
              : <button onClick={setUnread} title="Θα εμφανιστεί ξανά στα Μη διαβασμένα (Viber & Gmail)" className="text-[11px] text-gray-600 border border-gray-300 rounded-full px-2.5 py-1 hover:bg-gray-50">✉️ Μη διαβασμένο</button>}
            <button onClick={() => load(true)} className="text-xs text-blue-600 hover:underline">↻ Ανανέωση</button>
          </div>
        </div>
        {loading && <div className="text-xs text-gray-400">Φόρτωση…</div>}
        {error && <div className="text-xs text-red-600 mb-2">{error}</div>}
        {warn && <div className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2 mb-2">{warn}</div>}
        {thread && thread.in_scope === false && <div className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded p-2 mb-2">Lead άλλου τμήματος — τα μηνύματα φαίνονται, αλλά δεν σημαίνονται διαβασμένα αυτόματα.</div>}
        {!error && (
          <>
            <div ref={boxRef} className="space-y-2 max-h-96 overflow-y-auto pr-1">
              {!loading && thread && items.length === 0 && <div className="text-xs text-gray-400">Δεν βρέθηκαν μηνύματα (τελευταίοι 3 μήνες).</div>}
              {items.map(m => <Msg key={m.id} m={m} />)}
            </div>
            {/* Reply */}
            <div className="mt-3 border-t pt-3">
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
    </details>
  )
}
