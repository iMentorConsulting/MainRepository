import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'react-hot-toast'
import * as api from '../api'
import { useInbox } from './InboxContext'

const VIBER_MAX = 1000
const POLL_MS = 10_000
const FRESH_DOT_MS = 6000

const fmtDateTime = (ts) => {
  try { return new Date(ts).toLocaleString('el-GR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) }
  catch { return '' }
}
const dayKey = (ts) => { try { return new Date(ts).toLocaleDateString('el-GR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) } catch { return '' } }

function FreshDot({ show }) {
  if (!show) return null
  return <span className="inline-block w-2 h-2 rounded-full bg-red-500 animate-pulse mr-1.5 align-middle" title="Νέο μήνυμα" />
}

const REACTIONS = ['👍', '❤️', '😊', '🙏', '👏']
const isImage = (a) => a.type === 'image' || /\.(png|jpe?g|gif|webp|bmp)(\?|$)/i.test(a.url || a.name || '')
const isVideo = (a) => a.type === 'video' || /\.(mp4|mov|webm)(\?|$)/i.test(a.url || '')
const isAudio = (a) => a.type === 'audio' || /\.(mp3|ogg|m4a|wav)(\?|$)/i.test(a.url || '')

function Attachment({ a, out }) {
  if (!a.url) return <div className="text-xs opacity-70 mt-1">📎 {a.name || a.type || 'συνημμένο'}</div>
  if (isImage(a)) {
    return (
      <a href={a.url} target="_blank" rel="noopener noreferrer" className="block mt-1">
        <img src={a.url} alt={a.name || 'εικόνα'} loading="lazy" className="rounded-lg max-h-64 max-w-full object-contain bg-white/10" />
      </a>
    )
  }
  if (isVideo(a)) return <video src={a.url} controls className="rounded-lg max-h-64 max-w-full mt-1" />
  if (isAudio(a)) return <audio src={a.url} controls className="mt-1 max-w-full" />
  return <a href={a.url} target="_blank" rel="noopener noreferrer" className={`block text-xs underline mt-1 ${out ? 'text-blue-100' : 'text-blue-600'}`}>📎 {a.name || a.type || 'συνημμένο'}</a>
}

function ViberBubble({ m, fresh, onReact }) {
  const out = m.direction === 'out'
  return (
    <div className={`group flex ${out ? 'justify-end' : 'justify-start'}`}>
      <div className={`relative max-w-[78%] rounded-2xl px-3 py-1.5 text-sm shadow-sm ${out ? 'bg-blue-600 text-white rounded-br-sm' : 'bg-purple-50 border border-purple-100 text-gray-800 rounded-bl-sm'}`}>
        {!out && onReact && m.external_id && (
          <div className="absolute -top-3 right-2 hidden group-hover:flex bg-white border border-gray-200 rounded-full shadow px-1 py-0.5 gap-0.5 z-10">
            {REACTIONS.map(e => (
              <button key={e} onClick={() => onReact(m, e)} title={`Στείλε ${e}`} className="text-base hover:scale-125 transition-transform px-0.5">{e}</button>
            ))}
          </div>
        )}
        {m.text && (
          <div className="whitespace-pre-wrap break-words">
            <FreshDot show={fresh} />
            {m.text}
          </div>
        )}
        {!m.text && !(m.attachments?.length) && <div><FreshDot show={fresh} />—</div>}
        {(m.attachments || []).map((a, i) => <Attachment key={i} a={a} out={out} />)}
        <div className={`text-[10px] mt-0.5 ${out ? 'text-blue-200' : 'text-gray-400'} text-right`}>
          📱 {out && m.sent_by ? `${m.sent_by} · ` : ''}{fmtDateTime(m.ts)}
        </div>
      </div>
    </div>
  )
}

function EmailCard({ m, fresh }) {
  const [open, setOpen] = useState(false)
  const out = m.direction === 'out'
  const long = (m.text || '').length > 280 || (m.text || '').split('\n').length > 5
  return (
    <div className={`rounded-lg border bg-white shadow-sm ${out ? 'border-blue-200 ml-8' : 'border-amber-200 mr-8'}`}>
      <div className={`px-3 py-1.5 rounded-t-lg flex items-center gap-2 text-xs ${out ? 'bg-blue-50' : 'bg-amber-50'}`}>
        <span>✉️</span>
        <span className="font-semibold text-gray-700">{out ? `Εμείς${m.sent_by ? ` (${m.sent_by})` : ''}` : (m.contact_name || m.contact)}</span>
        <span className="text-gray-400">{out ? `→ ${m.contact}` : ''}</span>
        <span className="ml-auto text-gray-400">{fmtDateTime(m.ts)}</span>
      </div>
      <div className="px-3 py-2">
        <div className="text-sm font-semibold text-gray-800"><FreshDot show={fresh} />{m.subject || '(χωρίς θέμα)'}</div>
        <div className={`text-sm text-gray-700 whitespace-pre-wrap break-words mt-1 ${!open && long ? 'line-clamp-4' : ''}`}>{m.text}</div>
        {long && (
          <button onClick={() => setOpen(o => !o)} className="text-xs text-blue-600 hover:underline mt-1">
            {open ? 'Λιγότερα ▴' : 'Περισσότερα ▾'}
          </button>
        )}
        {(m.attachments || []).length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {m.attachments.map((a, i) => (
              <span key={i} className="text-xs bg-gray-100 text-gray-600 rounded px-1.5 py-0.5">📎 {a.name}</span>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Merged Viber + email thread of one client, with composer and read/unread handling.
 * Shared by the Inbox page (mode="inbox") and the lead card (mode="lead") — same endpoints, same counters.
 */
export default function CommunicationThread({ leadId, mode = 'lead', active = true, initialTab = 'all', onMarkedUnread, onOpenLead, currentEmployee }) {
  const { refresh: refreshSummary } = useInbox()
  const ref = { lead_id: leadId }
  const key = `l${leadId}`
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [tab, setTab] = useState(initialTab)
  const [attach, setAttach] = useState(null)       // image waiting to be sent over Viber
  const fileInput = useRef(null)
  const [channel, setChannel] = useState('viber')
  const [text, setText] = useState('')
  const [subject, setSubject] = useState('')
  const [subjectTouched, setSubjectTouched] = useState(false)
  const [to, setTo] = useState('')
  const [toTouched, setToTouched] = useState(false)
  const [sending, setSending] = useState(false)
  const [fresh, setFresh] = useState(() => new Set())
  const suppressAutoRead = useRef(false)     // set after "Mark unread" — stays until the thread is closed/changed
  const busyRead = useRef(false)
  const channelInit = useRef(false)
  const scroller = useRef(null)
  const stickBottom = useRef(true)

  const load = useCallback(async () => {
    try {
      const res = await api.getInboxThread({ lead_id: leadId })
      setData(res.data)
      setError('')
      if (!channelInit.current) { setChannel(res.data.default_channel || 'viber'); channelInit.current = true }
    } catch (e) {
      setError(e?.response?.data?.detail || 'Σφάλμα φόρτωσης επικοινωνίας')
    }
  }, [leadId])

  // (re)load when the conversation changes
  useEffect(() => {
    setData(null); setTab(initialTab); setAttach(null); setText(''); setSubject(''); setSubjectTouched(false); setTo(''); setToTouched(false); setFresh(new Set())
    suppressAutoRead.current = false; channelInit.current = false; stickBottom.current = true
    load()
  }, [key, load, initialTab])

  useEffect(() => {
    if (!active) return
    const id = setInterval(() => { if (!document.hidden) load() }, POLL_MS)
    return () => clearInterval(id)
  }, [active, load])

  // auto mark read while the thread is open and visible
  useEffect(() => {
    if (!active || !data || data.unread <= 0 || suppressAutoRead.current || busyRead.current) return
    const ids = data.messages.filter(m => m.direction === 'in' && !m.is_read).map(m => m.id)
    busyRead.current = true
    setFresh(prev => new Set([...prev, ...ids]))
    api.markInboxRead(ref)
      .then(() => { load(); refreshSummary() })
      .catch(() => {})
      .finally(() => { busyRead.current = false })
    setTimeout(() => setFresh(prev => { const n = new Set(prev); ids.forEach(i => n.delete(i)); return n }), FRESH_DOT_MS)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, active])

  // keep the view at the newest message
  useEffect(() => {
    const el = scroller.current
    if (el && stickBottom.current) el.scrollTop = el.scrollHeight
  }, [data, tab])

  const toggleRead = async () => {
    try {
      if (data.unread > 0) {
        suppressAutoRead.current = false
        await api.markInboxRead(ref)
      } else {
        suppressAutoRead.current = true
        await api.markInboxUnread(ref)
        onMarkedUnread && onMarkedUnread()
      }
      await load()
      refreshSummary()
    } catch { toast.error('Αποτυχία αλλαγής κατάστασης') }
  }

  const normSubj = (v) => { let s = (v || '').trim(); for (;;) { const n = s.replace(/^\s*(re|απ|fwd|fw)\s*:\s*/i, ''); if (n === s) return s.toLowerCase(); s = n } }
  const lastEmailSubject = [...(data?.messages || [])].reverse().find(m => m.channel === 'email')?.subject || ''
  const replySubj = lastEmailSubject ? (/^\s*(re|απ)\s*:/i.test(lastEmailSubject) ? lastEmailSubject : `Re: ${lastEmailSubject}`) : ''
  const lastInEmail = [...(data?.messages || [])].reverse().find(m => m.channel === 'email' && m.direction === 'in')?.contact || ''
  const ownEmail = ((data?.client?.email || '').match(/[^\s,;|<>]+@[^\s,;|<>]+/g) || []).join(', ')
  const defaultTo = ownEmail && (!lastInEmail || !ownEmail.toLowerCase().split(', ').includes(lastInEmail.toLowerCase())) ? ownEmail : (lastInEmail || ownEmail)
  const effectiveTo = toTouched ? to : defaultTo
  const effectiveSubject = subjectTouched ? subject : replySubj
  const startsNewThread = !!lastEmailSubject && !!effectiveSubject.trim() && normSubj(effectiveSubject) !== normSubj(lastEmailSubject)

  const react = async (m, emoji) => {
    try {
      await api.sendInboxMessage({ ...ref, channel: 'viber', text: emoji, reply_to: m.external_id })
      stickBottom.current = true
      toast.success(`${emoji} εστάλη`)
      await load(); refreshSummary()
    } catch (e) { toast.error(e?.response?.data?.detail || 'Αποτυχία αποστολής') }
  }

  const pickFile = (file) => {
    if (!file) return
    if (!/^image\/(jpeg|png|gif|webp)$/.test(file.type)) return toast.error('Μόνο εικόνες (JPG, PNG, GIF, WEBP)')
    if (file.size > 10 * 1024 * 1024) return toast.error('Η εικόνα ξεπερνά τα 10 MB')
    setAttach({ file, url: URL.createObjectURL(file) })
    setChannel('viber')
  }

  const send = async () => {
    const t = text.trim()
    if (attach && channel === 'viber') {
      if (sending) return
      setSending(true)
      try {
        await api.sendInboxMedia(leadId, attach.file, t)
        setText(''); setAttach(null)
        stickBottom.current = true
        toast.success('Η εικόνα εστάλη')
        await load(); refreshSummary()
      } catch (e) { toast.error(e?.response?.data?.detail || 'Αποτυχία αποστολής εικόνας') }
      finally { setSending(false) }
      return
    }
    if (!t || sending) return
    if (channel === 'viber' && t.length > VIBER_MAX) return toast.error(`Μέχρι ${VIBER_MAX} χαρακτήρες για Viber`)
    setSending(true)
    try {
      await api.sendInboxMessage({ ...ref, channel, text: t, subject: effectiveSubject, to: effectiveTo })
      setText('')
      setSubject(''); setSubjectTouched(false)
      stickBottom.current = true
      toast.success(channel === 'viber' ? 'Viber εστάλη' : 'Email εστάλη')
      await load()
      refreshSummary()
    } catch (e) {
      toast.error(e?.response?.data?.detail || 'Αποτυχία αποστολής')
    } finally { setSending(false) }
  }

  if (error && !data) return <div className="text-sm text-red-600 p-3">{error}</div>
  if (!data) return <div className="text-sm text-gray-400 p-3">Φόρτωση…</div>

  const msgs = data.messages.filter(m => tab === 'all' || m.channel === tab)
  const hasEmailThread = data.messages.some(m => m.channel === 'email')
  const canEmail = !!(data.lead && (data.client.email || hasEmailThread))
  const canViber = !!data.client.phone
  const counts = { all: data.messages.length, viber: data.messages.filter(m => m.channel === 'viber').length, email: data.messages.filter(m => m.channel === 'email').length }
  let lastDay = ''

  return (
    <div className="flex flex-col min-h-0 h-full">
      {mode === 'inbox' && (
        <div className="border-b border-gray-100 pb-2 mb-2">
          <div className="flex items-center gap-3 flex-wrap">
            <h2 className="text-base font-bold text-gray-800">{data.client.name}</h2>
            {data.client.phone && <span className="text-sm text-gray-500 font-mono">📞 {data.client.phone}</span>}
            {data.client.email && <span className="text-sm text-gray-500">✉️ {data.client.email}</span>}
          </div>
          {data.leads.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-1.5">
              {data.leads.map(l => (
                <button key={l.id} onClick={() => onOpenLead && onOpenLead(l.id)}
                  className={`text-xs rounded-full px-2.5 py-0.5 border ${l.id === data.lead?.id ? 'bg-blue-600 text-white border-blue-600' : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100'}`}
                  title={`${l.name} — ${l.assigned_to || 'χωρίς σύμβουλο'}`}>
                  {(l.service_type || 'Lead')} · {l.status || '—'}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {mode === 'lead' && data.leads.length > 1 && (
        <div className="text-[11px] text-gray-500 mb-1.5">
          Ο πελάτης έχει {data.leads.length} leads (κοινό {Array.from(new Set(data.leads.flatMap(l => l.via || []))).join(' / ') || 'στοιχείο'}):{' '}
          {data.leads.map((l, i) => (
            <span key={l.id}>{i > 0 && ' · '}<b className={l.id === leadId ? 'text-blue-700' : ''}>{l.name || '—'}</b> <span className="text-gray-400">({l.service_type || 'Lead'}, {l.status || '—'}{l.via?.length ? `, ${l.via.join('+')}` : ''})</span></span>
          ))}
        </div>
      )}
      <div className="flex items-center gap-1.5 mb-2">
        {[['all', 'Όλα'], ['viber', '📱 Viber'], ['email', '✉️ Email']].map(([id, label]) => (
          <button key={id} onClick={() => setTab(id)}
            className={`text-xs px-2.5 py-1 rounded-full font-semibold ${tab === id ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}>
            {label} <span className="opacity-70">({counts[id]})</span>
          </button>
        ))}
        <div className="flex-1" />
        <button onClick={toggleRead} className="text-[11px] text-gray-400 hover:text-gray-700 underline decoration-dotted">
          {data.unread > 0 ? `Σήμανση ως αναγνωσμένο (${data.unread})` : 'Σήμανση ως μη αναγνωσμένο'}
        </button>
      </div>

      <div ref={scroller}
        onScroll={e => { const el = e.currentTarget; stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80 }}
        className={`overflow-y-auto space-y-2 pr-1 ${mode === 'inbox' ? 'flex-1 min-h-[200px]' : 'max-h-[360px]'}`}>
        {msgs.length === 0 && <div className="text-sm text-gray-400 text-center py-6">Δεν υπάρχουν μηνύματα</div>}
        {msgs.map(m => {
          const dk = dayKey(m.ts)
          const sep = dk !== lastDay ? <div key={`d${m.id}`} className="text-center text-[10px] uppercase tracking-wide text-gray-400 pt-1">{dk}</div> : null
          lastDay = dk
          return (
            <div key={m.id}>
              {sep}
              {m.channel === 'viber' ? <ViberBubble m={m} fresh={fresh.has(m.id)} onReact={react} /> : <EmailCard m={m} fresh={fresh.has(m.id)} />}
            </div>
          )
        })}
      </div>

      {/* Composer */}
      <div className="border-t border-gray-100 mt-2 pt-2">
        <div className="flex items-center gap-1.5 mb-1.5">
          {[['viber', '📱 Viber', canViber], ['email', '✉️ Email', canEmail]].map(([id, label, ok]) => (
            <button key={id} disabled={!ok} onClick={() => setChannel(id)}
              className={`text-xs px-2.5 py-1 rounded-full font-semibold disabled:opacity-30 ${channel === id ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}>
              {label}
            </button>
          ))}
          {channel === 'viber' && (
            <>
              <button onClick={() => fileInput.current?.click()} title="Επισύναψη εικόνας"
                className="text-xs px-2 py-1 rounded-full bg-gray-100 text-gray-600 hover:bg-gray-200">🖼 Εικόνα</button>
              <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/gif,image/webp" className="hidden"
                onChange={e => { pickFile(e.target.files?.[0]); e.target.value = '' }} />
              {['👍', '😊', '🙏', '❤️'].map(e => (
                <button key={e} onClick={() => setText(t => t + e)} className="text-base leading-none hover:scale-125 transition-transform" title="Εισαγωγή emoji">{e}</button>
              ))}
              <span className={`ml-auto text-[10px] ${text.length > VIBER_MAX ? 'text-red-600 font-bold' : 'text-gray-400'}`}>{text.length}/{VIBER_MAX}</span>
            </>
          )}
        </div>
        {attach && channel === 'viber' && (
          <div className="flex items-center gap-2 mb-1.5 bg-gray-50 border border-gray-200 rounded-lg p-1.5">
            <img src={attach.url} alt="" className="h-14 rounded" />
            <span className="text-xs text-gray-500 truncate flex-1">{attach.file.name}</span>
            <button onClick={() => setAttach(null)} className="text-gray-400 hover:text-red-600 px-1" title="Αφαίρεση">✕</button>
          </div>
        )}
        {channel === 'email' && (
          <div className="mb-1.5 space-y-1">
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-gray-500 w-8">Προς</span>
              <input value={effectiveTo} onChange={e => { setTo(e.target.value); setToTouched(true) }} placeholder="email παραλήπτη"
                className="flex-1 border border-gray-200 rounded-lg px-2 py-1 text-sm" />
            </div>
            <input value={effectiveSubject} onChange={e => { setSubject(e.target.value); setSubjectTouched(true) }} placeholder="Θέμα"
              className="w-full border border-gray-200 rounded-lg px-2 py-1 text-sm" />
            {hasEmailThread && (
              <div className={`text-[11px] mt-0.5 ${startsNewThread ? 'text-amber-600 font-semibold' : 'text-gray-400'}`}>
                {startsNewThread ? '➕ Θα σταλεί ως ΝΕΟ thread (άλλαξε το θέμα)' : 'Απάντηση στο ίδιο thread — άλλαξε το θέμα για νέο thread'}
              </div>
            )}
          </div>
        )}
        <div className="flex gap-2 items-end">
          <textarea value={text} onChange={e => setText(e.target.value)} rows={2}
            onPaste={e => { const f = [...(e.clipboardData?.files || [])].find(x => x.type.startsWith('image/')); if (f && channel === 'viber') { e.preventDefault(); pickFile(f) } }}
            onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); send() } }}
            placeholder={channel === 'viber' ? 'Μήνυμα Viber… (Ctrl+Enter για αποστολή)' : 'Μήνυμα email… (Ctrl+Enter για αποστολή)'}
            className="flex-1 border border-gray-200 rounded-lg px-2 py-1.5 text-sm resize-none focus:outline-none focus:ring-1 focus:ring-blue-400" />
          <button onClick={send} disabled={sending || (!text.trim() && !(attach && channel === 'viber')) || (channel === 'viber' && text.length > VIBER_MAX)}
            className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-40">
            {sending ? '…' : 'Αποστολή'}
          </button>
        </div>
      </div>
    </div>
  )
}
