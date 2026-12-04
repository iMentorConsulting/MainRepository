import { useState, useEffect, useCallback, useRef, Fragment, useMemo } from 'react'
import {
  getLeads, getLeadFilterOptions, getLead, createLead, updateLead, deleteLead,
  getLeadComments, addLeadComment, editLeadComment, deleteLeadComment,
  sendLeadMessage, bulkSendLeadMessage, bulkOnboardLeads, convertLeadToCase, startLeadErmis, resendLeadErmisLink, bulkStartErmis, bulkResendErmis, bulkAssignLeads, getLeadDuplicates, mergeLeads,
  retryErmisErrors, backfillErmisTranscripts, fetchLeadErmisTranscript, getAuth, dedupLeads, normalizeConsultants, upgradeWorkedLeads, downgradeWorkedLeads,
  sendLeadToFinance, cloneLead,
  getMessageTemplates, getAllMessageTemplates, createMessageTemplate, updateMessageTemplate, deleteMessageTemplate,
  getServiceTypeGroups, getSettingList,
} from '../api'
import {
  MagnifyingGlassIcon, PlusIcon, TrashIcon, ChevronDownIcon, ChevronUpIcon, ChevronRightIcon,
  ChatBubbleLeftRightIcon, SparklesIcon, ArrowRightCircleIcon, PaperAirplaneIcon,
  PhoneIcon, EnvelopeIcon, PencilIcon, CheckIcon, DocumentTextIcon, ExclamationTriangleIcon,
  EyeIcon, EyeSlashIcon, DocumentDuplicateIcon,
} from '@heroicons/react/24/outline'
import toast from 'react-hot-toast'
import { Link, useSearchParams } from 'react-router-dom'
import LeadComms from '../components/LeadComms'
import CallsPanel from '../components/CallsPanel'
import { useInbox } from '../inboxStore'

export const LEAD_STATUSES = ['NEW LEAD', 'WORKED', 'CALL', 'HOT', 'ACTIVE', 'DEAL', 'CANCEL']

// Email domain typo corrections (common Greek user mistakes)
const EMAIL_DOMAIN_FIXES = {
  'hotmail.fr': 'hotmail.gr',
  'hotmail.com.gr': 'hotmail.gr',
  'hotmail.co': 'hotmail.com',
  'hotmai.com': 'hotmail.com',
  'hotmali.com': 'hotmail.com',
  'homail.com': 'hotmail.com',
  'hotmil.com': 'hotmail.com',
  'gmail.gr': 'gmail.com',
  'gmail.com.gr': 'gmail.com',
  'gamil.com': 'gmail.com',
  'gmial.com': 'gmail.com',
  'gmai.com': 'gmail.com',
  'gmal.com': 'gmail.com',
  'gnail.com': 'gmail.com',
  'gmaill.com': 'gmail.com',
  'yahoo.com.gr': 'yahoo.com',
  'yahooo.com': 'yahoo.com',
  'yaho.com': 'yahoo.com',
  'yhoo.com': 'yahoo.com',
  'outlook.gr': 'outlook.com',
  'outlok.com': 'outlook.com',
  'outook.com': 'outlook.com',
  'windowslive.com': 'live.com',
  'iclould.com': 'icloud.com',
  'icloud.gr': 'icloud.com',
}
function suggestEmailFix(email) {
  if (!email || !email.includes('@')) return null
  const [local, domain] = email.split('@')
  const fix = EMAIL_DOMAIN_FIXES[domain?.toLowerCase()]
  if (fix) return `${local}@${fix}`
  return null
}

const STATUS_BADGE = {
  'NEW LEAD': 'bg-yellow-100 text-yellow-800',
  'WORKED': 'bg-purple-100 text-purple-800',
  'CALL': 'bg-blue-100 text-blue-800',
  'HOT': 'bg-red-100 text-red-700',
  'ACTIVE': 'bg-amber-100 text-amber-800',
  'DEAL': 'bg-green-100 text-green-800',
  'CANCEL': 'bg-gray-200 text-gray-600',
}
const STATUS_ROW = {
  'NEW LEAD': 'bg-yellow-50/40', 'WORKED': 'bg-purple-50/40', 'CALL': 'bg-blue-50/40', 'HOT': 'bg-red-50/40',
  'ACTIVE': 'bg-amber-50/30', 'DEAL': 'bg-green-50/40', 'CANCEL': 'bg-gray-50/60',
}
const ERMIS_BADGE = { starting: 'bg-amber-100 text-amber-700', in_progress: 'bg-indigo-100 text-indigo-700', reminded: 'bg-orange-100 text-orange-700', eligible: 'bg-green-100 text-green-700', ineligible: 'bg-gray-100 text-gray-500', error: 'bg-red-100 text-red-700' }
const REMINDERS = [
  { key: 'overdue', label: 'Ληξιπρόθεσμα', dot: 'bg-red-500' },
  { key: 'today', label: 'Σήμερα', dot: 'bg-yellow-400' },
  { key: 'week', label: 'Εβδομάδα', dot: 'bg-orange-400' },
  { key: 'none', label: 'Χωρίς reminder', dot: 'bg-gray-300' },
]
const COLORS = ['#DC2626', '#EA580C', '#2563EB', '#16A34A', '#7C3AED']

function fmtDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  return d.toLocaleDateString('el-GR', { day: '2-digit', month: '2-digit', year: '2-digit' })
}
function nextCallClass(dateStr) {
  if (!dateStr) return 'text-gray-300 border-gray-200'
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const d = new Date(dateStr); d.setHours(0, 0, 0, 0)
  const diff = Math.round((d - today) / 86400000)
  if (diff < 0) return 'bg-red-50 text-red-700 border-red-200'
  if (diff === 0) return 'bg-orange-50 text-orange-700 border-orange-200'
  return 'bg-green-50 text-green-700 border-green-200'
}
function stripMarkup(s) {
  if (!s) return ''
  return String(s).replace(/\[c=#[0-9a-fA-F]{3,6}\]/g, '').replace(/\[\/c\]/g, '').replace(/\*\*/g, '')
}
// Render **bold** and [c=#hex]…[/c] safely
function renderMarkup(text) {
  if (!text) return null
  const nodes = []; let key = 0
  const colorRe = /\[c=(#[0-9a-fA-F]{3,6})\]([\s\S]*?)\[\/c\]/g
  let last = 0, m
  const pushBold = (str, color) => {
    String(str).split(/(\*\*[\s\S]*?\*\*)/g).forEach(p => {
      if (!p) return
      if (p.startsWith('**') && p.endsWith('**')) nodes.push(<strong key={key++} style={color ? { color } : undefined}>{p.slice(2, -2)}</strong>)
      else nodes.push(<span key={key++} style={color ? { color } : undefined}>{p}</span>)
    })
  }
  while ((m = colorRe.exec(text)) !== null) {
    if (m.index > last) pushBold(text.slice(last, m.index), null)
    pushBold(m[2], m[1]); last = m.index + m[0].length
  }
  if (last < text.length) pushBold(text.slice(last), null)
  return nodes
}
const gmailUrl = (email) => `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(email)}`

// Compact eligibility: green matched-program chips
// LOGISTIS only puts basically-eligible programs in matchedPrograms; null status = show.
// Hide only when explicitly marked ineligible.
const _INELIGIBLE_KW = ['ineligible', 'not_eligible', 'not eligible', 'μη επιλεξιμ', 'rejected', 'αποκλει', 'false']
function _isEligibleStatus(s) {
  if (s == null) return true
  const sl = String(s).toLowerCase().trim()
  return !_INELIGIBLE_KW.some(kw => sl.includes(kw))
}
function eligibilityCell(lead) {
  const allMp = lead.matched_programs || []
  const mp = allMp.filter(p => _isEligibleStatus(p.status))
  if (mp.length > 0) {
    const visible = mp.slice(0, 3)
    const rest = mp.length - visible.length
    const allTitles = mp.map(p => p.title + (p.status ? ` · ${p.status}` : '')).join('\n')
    return (
      <div className="flex flex-col gap-0.5" title={allTitles}>
        {visible.map((p, i) => (
          <span key={i} className="text-[9px] font-semibold bg-green-100 text-green-700 rounded px-1.5 py-px truncate max-w-[160px]">
            {p.title}
          </span>
        ))}
        {rest > 0 && <span className="text-[9px] text-green-600 font-bold pl-0.5">+{rest} ακόμα</span>}
      </div>
    )
  }
  if (lead.ermis_status === 'ineligible') {
    return <span className="text-xs font-semibold text-red-700 bg-red-100 rounded-full px-2 py-0.5">Μη επιλέξιμος</span>
  }
  if (lead.ermis_status === 'starting' || lead.ermis_status === 'in_progress') {
    return <span className="text-xs text-gray-400">σε εξέλιξη…</span>
  }
  if (lead.ermis_status === 'reminded') {
    return <span className="text-xs text-orange-600">υπενθύμιση εστάλη</span>
  }
  return <span className="text-gray-300 text-xs">—</span>
}

function EditableCell({ value, onSave, type = 'text', className = '', placeholder = '—' }) {
  const [editing, setEditing] = useState(false)
  const [val, setVal] = useState(value ?? '')
  useEffect(() => { setVal(value ?? '') }, [value])
  const commit = () => { setEditing(false); if ((val ?? '') !== (value ?? '')) onSave(val) }
  if (editing) return (
    <input autoFocus type={type} value={val} onChange={e => setVal(e.target.value)} onBlur={commit}
      onKeyDown={e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { setVal(value ?? ''); setEditing(false) } }}
      className={`w-full px-1 py-0.5 border border-blue-300 rounded text-sm ${className}`} />
  )
  return (
    <span onClick={() => setEditing(true)} className={`cursor-text hover:bg-blue-50 rounded px-1 py-0.5 block min-h-[1.4rem] ${className}`}>
      {value || <span className="text-gray-300">{placeholder}</span>}
    </span>
  )
}

function CommentComposer({ onSubmit }) {
  const [text, setText] = useState('')
  const ref = useRef(null)
  const wrap = (before, after) => {
    const el = ref.current
    if (!el) { setText(t => t + before + after); return }
    const s = el.selectionStart, e = el.selectionEnd, sel = text.slice(s, e)
    const nt = text.slice(0, s) + before + sel + after + text.slice(e)
    setText(nt)
    requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = s + before.length + sel.length + after.length })
  }
  const submit = () => { if (!text.trim()) return; onSubmit(text); setText('') }
  return (
    <div>
      <div className="flex items-center gap-1 mb-1">
        <button onClick={() => wrap('**', '**')} className="w-6 h-6 text-xs font-bold border rounded hover:bg-gray-100">B</button>
        {COLORS.map(c => <button key={c} onClick={() => wrap(`[c=${c}]`, '[/c]')} className="w-4 h-4 rounded-full border" style={{ background: c }} />)}
      </div>
      <div className="flex gap-2">
        <textarea ref={ref} value={text} onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit() }}
          rows={2} placeholder="Νέο σχόλιο… (Ctrl+Enter)" className="flex-1 text-sm border rounded-lg px-3 py-2" />
        <button onClick={submit} className="btn-primary text-sm self-end">OK</button>
      </div>
    </div>
  )
}

// One-click copy of a value (phone / email / ΑΦΜ) to the clipboard.
function CopyBtn({ value, label = 'Αντιγραφή' }) {
  if (!value) return null
  const copy = async (e) => {
    e.stopPropagation(); e.preventDefault()
    const text = String(value).trim()
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'
      document.body.appendChild(ta); ta.select()
      try { document.execCommand('copy') } catch { /* ignore */ }
      document.body.removeChild(ta)
    }
    toast.success(`Αντιγράφηκε: ${text}`, { duration: 1500 })
  }
  return (
    <button type="button" onClick={copy} title={label} aria-label={label}
      className="inline-flex shrink-0 items-center p-0.5 rounded text-gray-300 hover:text-blue-600 hover:bg-blue-50">
      <DocumentDuplicateIcon className="w-3.5 h-3.5" />
    </button>
  )
}

const PROGRAMS_LIST = ['ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ', 'ΕΣΠΑ', 'ΔΥΠΑ', 'ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ', 'ΑΝΑΚΑΙΝΙΖΩ', 'LEADER']

function TemplateManagerModal({ onClose }) {
  const [templates, setTemplates] = useState([])
  const [editing, setEditing] = useState(null) // null | 'new' | template object
  const [form, setForm] = useState({ label: '', text: '', programs: [], sort_order: 0 })
  const [saving, setSaving] = useState(false)
  const auth = getAuth()
  const isAdmin = auth?.user?.role === 'admin'

  useEffect(() => {
    getAllMessageTemplates().then(setTemplates).catch(() => toast.error('Σφάλμα φόρτωσης'))
  }, [])

  const startEdit = (t) => { setEditing(t); setForm({ label: t.label, text: t.text, programs: t.programs || [], sort_order: t.sort_order ?? 0 }) }
  const startNew = () => { setEditing('new'); setForm({ label: '', text: '', programs: [], sort_order: templates.length }) }

  const save = async () => {
    if (!form.label.trim() || !form.text.trim()) { toast.error('Συμπλήρωσε τίτλο και κείμενο'); return }
    setSaving(true)
    try {
      const payload = { ...form, programs: form.programs.length > 0 ? form.programs : null, enabled: true }
      const saved = editing === 'new'
        ? await createMessageTemplate(payload)
        : await updateMessageTemplate(editing.id, payload)
      setTemplates(prev => editing === 'new' ? [...prev, saved] : prev.map(t => t.id === saved.id ? saved : t))
      setEditing(null)
      toast.success('Αποθηκεύτηκε')
    } catch { toast.error('Σφάλμα αποθήκευσης') } finally { setSaving(false) }
  }

  const del = async (t) => {
    if (!confirm(`Διαγραφή "${t.label}";`)) return
    await deleteMessageTemplate(t.id)
    setTemplates(prev => prev.filter(x => x.id !== t.id))
    toast.success('Διαγράφηκε')
  }

  const toggleProg = (p) => setForm(f => ({ ...f, programs: f.programs.includes(p) ? f.programs.filter(x => x !== p) : [...f.programs, p] }))

  return (
    <div className="fixed inset-0 bg-black/60 z-[60] flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="p-4 border-b flex items-center justify-between">
          <div className="font-bold">Διαχείριση Προτύπων Μηνυμάτων</div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {/* Edit/New form */}
          {editing && (
            <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 space-y-3">
              <div className="font-semibold text-sm text-blue-800">{editing === 'new' ? 'Νέο Πρότυπο' : `Επεξεργασία: ${editing.label}`}</div>
              <input value={form.label} onChange={e => setForm(f => ({ ...f, label: e.target.value }))}
                placeholder="Τίτλος (π.χ. 👋 Πρώτη επικοινωνία)" className="w-full border rounded-lg px-3 py-2 text-sm" />
              <textarea value={form.text} onChange={e => setForm(f => ({ ...f, text: e.target.value }))}
                rows={5} placeholder="Κείμενο μηνύματος…" className="w-full border rounded-lg px-3 py-2 text-sm" />
              <div>
                <div className="text-xs text-gray-500 mb-1.5">Εμφάνιση μόνο για προγράμματα (άδειο = όλα):</div>
                <div className="flex flex-wrap gap-1.5">
                  {PROGRAMS_LIST.map(p => (
                    <button key={p} type="button" onClick={() => toggleProg(p)}
                      className={`text-xs px-2 py-1 rounded-full border transition-colors ${form.programs.includes(p) ? 'bg-blue-600 text-white border-blue-600' : 'bg-white border-gray-300 hover:bg-gray-50'}`}>
                      {p}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex gap-2">
                <input type="number" value={form.sort_order} onChange={e => setForm(f => ({ ...f, sort_order: Number(e.target.value) }))}
                  className="w-20 border rounded-lg px-2 py-1.5 text-sm" placeholder="Σειρά" />
                <span className="text-xs text-gray-400 self-center">Σειρά εμφάνισης</span>
              </div>
              <div className="flex gap-2">
                <button onClick={save} disabled={saving} className="btn-primary text-sm">{saving ? 'Αποθήκευση…' : 'Αποθήκευση'}</button>
                <button onClick={() => setEditing(null)} className="btn-secondary text-sm">Άκυρο</button>
              </div>
            </div>
          )}

          {/* Template list */}
          {templates.length === 0 && !editing && (
            <div className="text-center py-8 text-gray-400 text-sm">Δεν υπάρχουν πρότυπα ακόμη</div>
          )}
          {templates.map(t => (
            <div key={t.id}
              className={`bg-white border rounded-lg p-3 flex items-start gap-3 transition-colors ${isAdmin ? 'border-gray-200 hover:border-blue-300 hover:bg-blue-50/30 cursor-pointer' : 'border-gray-200'}`}
              onClick={isAdmin ? () => startEdit(t) : undefined}
            >
              <div className="flex-1 min-w-0">
                <div className="font-medium text-sm">{t.label}</div>
                <div className="text-xs text-gray-500 mt-0.5 line-clamp-2 whitespace-pre-wrap">{t.text}</div>
                {t.programs?.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {t.programs.map(p => <span key={p} className="text-[10px] bg-blue-100 text-blue-700 rounded-full px-1.5 py-0.5">{p}</span>)}
                  </div>
                )}
              </div>
              {isAdmin && (
                <div className="flex gap-1.5 shrink-0" onClick={e => e.stopPropagation()}>
                  <button
                    onClick={() => startEdit(t)}
                    title="Επεξεργασία"
                    className="p-1.5 rounded-lg text-blue-600 hover:bg-blue-100 transition-colors"
                  >
                    <PencilIcon className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => del(t)}
                    title="Διαγραφή"
                    className="p-1.5 rounded-lg text-red-500 hover:bg-red-50 transition-colors"
                  >
                    <TrashIcon className="w-4 h-4" />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
        {isAdmin && !editing && (
          <div className="p-4 border-t">
            <button onClick={startNew} className="btn-primary text-sm w-full">+ Νέο Πρότυπο</button>
          </div>
        )}
      </div>
    </div>
  )
}

function useTemplates() {
  const [templates, setTemplates] = useState([])
  useEffect(() => { getMessageTemplates().then(setTemplates).catch(() => {}) }, [])
  return templates
}

function SendModal({ lead, onClose }) {
  const [channel, setChannel] = useState('viber')
  const [message, setMessage] = useState('')
  const [showTemplateManager, setShowTemplateManager] = useState(false)
  const templates = useTemplates()
  const prog = lead.program_title || lead.service_type || lead.program || ''
  const consultant = lead.assigned_name || ''
  const defaultSubject = prog ? `i-Mentor Consulting — ${prog}` : 'i-Mentor Consulting'
  const [subject, setSubject] = useState(defaultSubject)
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    try {
      const payload = channel === 'email' ? { notification_type: 'email', subject, body: message }
        : channel === 'both' ? { notification_type: 'both', message, subject, body: message }
          : { notification_type: 'viber', message }
      const res = await sendLeadMessage(lead.id, payload)
      const ok = (res.results || []).some(r => r.status === 'sent')
      ok ? toast.success('Το μήνυμα στάλθηκε') : toast.error('Δεν στάλθηκε')
      if (ok) onClose()
    } catch { toast.error('Σφάλμα αποστολής') } finally { setBusy(false) }
  }
  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg" onClick={e => e.stopPropagation()}>
        <div className="p-4 border-b">
          <div className="font-bold">Αποστολή σε {lead.name || 'lead'}</div>
          {(prog || consultant) && (
            <div className="text-xs text-gray-400 mt-0.5 flex flex-wrap gap-x-3">
              {prog && <span>📋 {prog}</span>}
              {consultant && <span>👤 {consultant}</span>}
            </div>
          )}
        </div>
        <div className="p-4 space-y-3">
          <div className="flex gap-2">
            {['viber', 'email', 'both'].map(c => (
              <button key={c} onClick={() => setChannel(c)} className={`px-3 py-1.5 rounded-lg text-sm border ${channel === c ? 'bg-blue-500 text-white border-blue-500' : 'bg-white border-gray-300'}`}>
                {c === 'viber' ? 'Viber' : c === 'email' ? 'Email' : 'Και τα δύο'}
              </button>
            ))}
          </div>
          {channel !== 'viber' && <input value={subject} onChange={e => setSubject(e.target.value)} placeholder="Θέμα (email)" className="w-full px-3 py-2 border rounded-lg text-sm" />}
          {/* Template chips */}
          {templates.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[11px] text-gray-400">Πρότυπα μηνυμάτων:</span>
                <button onClick={() => setShowTemplateManager(true)} className="text-[11px] text-blue-500 hover:underline">✏️ Διαχείριση</button>
              </div>
              <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
                {templates
                  .filter(t => !t.programs?.length || t.programs.some(p => [lead.program, lead.program_title, lead.service_type].filter(Boolean).some(v => v.toUpperCase().includes(p))))
                  .map(t => (
                    <button key={t.id} type="button" onClick={() => setMessage(t.text)}
                      className="text-[11px] px-2 py-1 rounded-full border border-gray-200 bg-gray-50 hover:bg-blue-50 hover:border-blue-300 hover:text-blue-700 transition-colors whitespace-nowrap">
                      {t.label}
                    </button>
                  ))}
              </div>
            </div>
          )}
          <textarea value={message} onChange={e => setMessage(e.target.value)} rows={5} placeholder="Γράψτε το μήνυμά σας…" className="w-full px-3 py-2 border rounded-lg text-sm" />
          <p className="text-[11px] text-gray-400">
            {channel !== 'email' && '📱 Στο Viber προστίθεται αυτόματα η υπογραφή i-Mentor (τηλ, site, email). '}
            {channel !== 'viber' && '✉️ Το email αποστέλλεται με branded πρότυπο (λογότυπο, πρόγραμμα, στοιχεία επικοινωνίας).'}
          </p>
        </div>
        <div className="p-4 border-t flex justify-end gap-2">
          <button onClick={onClose} className="btn-secondary text-sm">Άκυρο</button>
          <button onClick={submit} disabled={busy || !message} className="btn-primary text-sm flex items-center gap-1"><PaperAirplaneIcon className="w-4 h-4" />{busy ? '…' : 'Αποστολή'}</button>
        </div>
      </div>
      {showTemplateManager && <TemplateManagerModal onClose={() => setShowTemplateManager(false)} />}
    </div>
  )
}

function BulkSendModal({ leads, onClose, onSend }) {
  const count = leads.length
  const consultant = getAuth()?.user?.full_name || ''
  const uniqueProgs = [...new Set(leads.map(l => l.program_title || l.service_type || l.program).filter(Boolean))]
  const progLabel = uniqueProgs.length <= 2 ? uniqueProgs.join(', ') : `${uniqueProgs[0]} (+${uniqueProgs.length - 1})`
  const defaultSubject = uniqueProgs.length === 1
    ? `i-Mentor Consulting — ${uniqueProgs[0]}`
    : 'i-Mentor Consulting'

  const [channel, setChannel] = useState('viber')
  const [message, setMessage] = useState('')
  const [subject, setSubject] = useState(defaultSubject)
  const [busy, setBusy] = useState(false)
  const [showTemplateManager, setShowTemplateManager] = useState(false)
  const templates = useTemplates()
  const submit = async () => {
    if (!message.trim()) return
    setBusy(true)
    try {
      const res = await onSend({ notification_type: channel, message, subject })
      toast.success(`Αποστολή σε ${res.queued} leads ξεκίνησε στο παρασκήνιο`, { duration: 6000 })
      onClose()
    } catch { toast.error('Σφάλμα μαζικής αποστολής') } finally { setBusy(false) }
  }
  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg" onClick={e => e.stopPropagation()}>
        <div className="p-4 border-b">
          <div className="font-bold">Αποστολή σε {count} leads</div>
          <div className="text-xs text-gray-400 mt-0.5 flex flex-wrap gap-x-3">
            {progLabel && <span>📋 {progLabel}</span>}
            {consultant && <span>👤 {consultant}</span>}
          </div>
        </div>
        <div className="p-4 space-y-3">
          <div className="flex gap-2">
            {['viber', 'email', 'both'].map(c => (
              <button key={c} onClick={() => setChannel(c)} className={`px-3 py-1.5 rounded-lg text-sm border ${channel === c ? 'bg-blue-500 text-white border-blue-500' : 'bg-white border-gray-300'}`}>
                {c === 'viber' ? 'Viber' : c === 'email' ? 'Email' : 'Και τα δύο'}
              </button>
            ))}
          </div>
          {channel !== 'viber' && <input value={subject} onChange={e => setSubject(e.target.value)} placeholder="Θέμα (email)" className="w-full px-3 py-2 border rounded-lg text-sm" />}
          {/* Template chips */}
          {templates.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[11px] text-gray-400">Πρότυπα μηνυμάτων:</span>
                <button onClick={() => setShowTemplateManager(true)} className="text-[11px] text-blue-500 hover:underline">✏️ Διαχείριση</button>
              </div>
              <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
                {templates
                  .filter(t => !t.programs?.length || t.programs.some(p => uniqueProgs.some(u => (u || '').toUpperCase().includes(p))))
                  .map(t => (
                    <button key={t.id} type="button" onClick={() => setMessage(t.text)}
                      className="text-[11px] px-2 py-1 rounded-full border border-gray-200 bg-gray-50 hover:bg-blue-50 hover:border-blue-300 hover:text-blue-700 transition-colors whitespace-nowrap">
                      {t.label}
                    </button>
                  ))}
              </div>
            </div>
          )}
          <textarea value={message} onChange={e => setMessage(e.target.value)} rows={5} placeholder="Γράψτε το μήνυμά σας…" className="w-full px-3 py-2 border rounded-lg text-sm" autoFocus />
          <p className="text-[11px] text-gray-400">
            {channel !== 'email' && '📱 Στο Viber προστίθεται αυτόματα η υπογραφή i-Mentor (τηλ, site, email). '}
            {channel !== 'viber' && '✉️ Το email αποστέλλεται με branded πρότυπο (λογότυπο, πρόγραμμα, στοιχεία επικοινωνίας).'}
          </p>
        </div>
        <div className="p-4 border-t flex justify-end gap-2">
          <button onClick={onClose} className="btn-secondary text-sm">Άκυρο</button>
          <button onClick={submit} disabled={busy || !message.trim()} className="btn-primary text-sm flex items-center gap-1.5">
            <PaperAirplaneIcon className="w-4 h-4" />{busy ? `Αποστολή σε ${count}…` : 'Αποστολή'}
          </button>
        </div>
      </div>
      {showTemplateManager && <TemplateManagerModal onClose={() => setShowTemplateManager(false)} />}
    </div>
  )
}

function NewLeadModal({ options, onClose, onCreated }) {
  const currentUserFullName = getAuth()?.user?.full_name || ''
  const [form, setForm] = useState({ name: '', phone: '', email: '', afm: '', program: '', total_amount: '', assigned_name: currentUserFullName })
  const [sendErmis, setSendErmis] = useState(true)
  const [busy, setBusy] = useState(false)
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))
  const submit = async () => {
    setBusy(true)
    try {
      await createLead({ ...form, total_amount: parseFloat(form.total_amount) || 0, send_ermis: sendErmis })
      toast.success('Το lead δημιουργήθηκε' + (sendErmis && form.afm ? ' — στάλθηκε στον ΕΡΜΗ' : ''))
      onCreated(); onClose()
    }
    catch { toast.error('Σφάλμα δημιουργίας') } finally { setBusy(false) }
  }
  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg" onClick={e => e.stopPropagation()}>
        <div className="p-4 border-b font-bold">Νέο Lead</div>
        <div className="p-4 grid grid-cols-2 gap-3">
          <input placeholder="Επωνυμία / Όνομα" value={form.name} onChange={e => set('name', e.target.value)} className="px-3 py-2 border rounded-lg text-sm col-span-2" />
          <input placeholder="Τηλέφωνο" value={form.phone} onChange={e => set('phone', e.target.value)} className="px-3 py-2 border rounded-lg text-sm" />
          <div className="flex flex-col gap-0.5">
            <input placeholder="Email" value={form.email} onChange={e => set('email', e.target.value)} onBlur={e => { const fix = suggestEmailFix(e.target.value); if (fix) set('email', fix) }} className="px-3 py-2 border rounded-lg text-sm" />
          </div>
          <input placeholder="ΑΦΜ" value={form.afm} onChange={e => set('afm', e.target.value)} className="px-3 py-2 border rounded-lg text-sm" />
          <input placeholder="Ποσό (€)" value={form.total_amount} onChange={e => set('total_amount', e.target.value)} className="px-3 py-2 border rounded-lg text-sm" />
          <select value={form.program} onChange={e => set('program', e.target.value)} className="px-3 py-2 border rounded-lg text-sm">
            <option value="">— Πρόγραμμα —</option>
            {(options.programs || PROGRAMS_LIST).map(p => <option key={p} value={p}>{p}</option>)}
          </select>
          <select value={form.assigned_name} onChange={e => set('assigned_name', e.target.value)} className="px-3 py-2 border rounded-lg text-sm">
            <option value="">— Σύμβουλος —</option>
            {(options.consultants || []).map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <label className="col-span-2 flex items-center gap-2 text-sm text-gray-700 mt-1 cursor-pointer">
            <button type="button" onClick={() => setSendErmis(v => !v)}
              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${sendErmis ? 'bg-indigo-500' : 'bg-gray-300'}`}>
              <span className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${sendErmis ? 'translate-x-5' : 'translate-x-1'}`} />
            </button>
            <span className="flex items-center gap-1"><SparklesIcon className="w-4 h-4 text-indigo-500" />Αποστολή στον ΕΡΜΗ {form.afm ? '' : '(χρειάζεται ΑΦΜ)'}</span>
          </label>
        </div>
        <div className="p-4 border-t flex justify-end gap-2">
          <button onClick={onClose} className="btn-secondary text-sm">Άκυρο</button>
          <button onClick={submit} disabled={busy} className="btn-primary text-sm">{busy ? '…' : 'Δημιουργία'}</button>
        </div>
      </div>
    </div>
  )
}

const _stripAccents = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
const categoryFromTitle = title => {
  const t = _stripAccents(title)
  if (t.includes('ΜΙΚΡΟ')) return 'ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ'
  if (t.includes('ΔΥΠΑ') || t.includes('ΟΑΕΔ') || t.includes('DYPA') || t.includes('ΑΝΕΡΓ') || t.includes('ΠΡΟΣΛΗΨ')) return 'ΔΥΠΑ'
  if (t.includes('ΑΝΑΚΑΙΝ')) return 'ΑΝΑΚΑΙΝΙΖΩ'
  if (t.includes('LEADER')) return 'LEADER'
  if (t.includes('ΕΣΠΑ')) return 'ΕΣΠΑ'
  return null
}

// ── Finance intake modal ─────────────────────────────────────────────────────
const DEFAULT_SERVICE_TYPE_GROUPS = [
  { label: 'ΣΥΜΒΟΥΛΕΥΤΙΚΗ', items: ['ΣΥΜΒΟΥΛΕΥΤΙΚΗ'] },
  { label: 'ΔΑΝΕΙΑ', items: ['BUSINESS PLAN', 'ΔΑΝΕΙΟΔΟΤΗΣΕΙΣ', 'ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ', 'ΤΕΠΙΧ'] },
  {
    label: 'ΕΠΙΧΟΡΗΓΗΣΕΙΣ', items: [
      'ΔΥΠΑ 18-29', 'ΔΥΠΑ ΠΡΟΣΛΗΨΗΣ ΠΡΟΣΩΠΙΚΟΥ', 'ΕΠΙΧΕΙΡΩ ΠΡΑΣΙΝΑ ΚΡΗΤΗ',
      'ΕΠΙΧΕΙΡΩ ΣΤΕΡΕΑ', 'ΕΣΠΑ ΚΑΤΑΔΥΤΙΚΟΥ ΤΟΥΡΙΣΜΟΥ', 'ΕΣΠΑ ΜΑΚΕΔΟΝΙΑΣ',
      'ΕΣΠΑ ΝΟΤΙΟΥ ΑΙΓΑΙΟΥ', 'ΕΣΠΑ ΠΤΥΧΙΟΥΧΩΝ', 'ΕΣΠΑ ΤΟΥΡΙΣΜΟΣ 2024', 'ΞΕΚΙΝΩ ΕΠΙΧΕΙΡΗΜΑΤΙΚΑ',
      'ΟΑΕΔ 30-59', 'ΠΑΡΑΓΟΥΜΕ ΣΤΗΝ ΕΛΛΑΔΑ', 'ΠΑΡΑΣΤΑΤΙΚΕΣ ΤΕΧΝΕΣ',
      'ΠΡΑΣΙΝΗ ΠΑΡΑΓΩΓΙΚΗ ΕΠΕΝΔΥΣΗ',
    ],
  },
]
const DEFAULT_WORK_STATUSES = [
  'ΥΠΟΒΟΛΗ ΑΙΤΗΣΗΣ',
  'ΕΓΚΡΙΣΗ - ΠΡΙΝ ΤΟ 1ο ΑΙΤΗΜΑ',
  'ΣΕ 1ο ΑΙΤΗΜΑ ΕΛΕΓΧΟΥ',
  'ΣΕ 2ο ΑΙΤΗΜΑ ΕΛΕΓΧΟΥ',
  'ΣΕ ΤΕΛΙΚΟ ΑΙΤΗΜΑ ΕΛΕΓΧΟΥ',
]
const DEFAULT_DESCRIPTIONS = [
  'Αίτηση & Συμβ. υποστήριξη για το πρόγραμμα ΔΥΠΑ 18-29',
  'Αίτηση & Συμβ. Υποστήριξη για το πρόγραμμα ΔΥΠΑ 30-59',
  'Αίτηση & Συμβ. υποστήριξη για το πρόγραμμα ΔΥΠΑ Πρόσληψης Προσωπικού',
  'Αίτηση & Συμβ. Υποστήριξη για το Ταμείο Μικροπιστώσεων',
  'Αίτηση & Συμβ. Υποστήριξη για Τραπεζική Χρηματοδότηση',
  'Αρχικός Έλεγχος Φακέλου - Πρόγραμμα Ανακαίνισης Παλαιών Κατοικιών',
  'ΜΕΤΡΗΤΑ',
  'Παρακολούθηση επενδυτικού σχεδίου Επιχειρώ Στερεά',
  'Παρακολούθηση επενδυτικού σχεδίου Πράσινη Παραγωγική Επένδυση ΜμΕ',
  'ΣΥΜΒΟΥΛΕΥΤΙΚΕΣ ΥΠΗΡΕΣΙΕΣ',
  'Συμβουλευτική υποστήριξη για την παρακολούθηση της υλοποίησης του επενδυτικού σχεδίου',
  'Συμβουλευτική Υποστήριξη για την Υποβολή Αίτησης Επενδυτικού Σχεδίου',
]
const DEFAULT_SOURCE_REFERRALS = [
  'FACEBOOK', 'GOOGLE', 'LOGISTIS.I-MENTOR.GR', 'NEWSLETTER',
  'TIKTOK', 'WEBSITE', 'ΣΥΣΤΑΣΗ', 'ΤΗΛΕΦΩΝΟ', 'ΥΦΙΣΤΑΜΕΝΟΣ ΠΕΛΑΤΗΣ',
]

// Best guess of the "Πηγή σύστασης" for the finance form, from where the lead came in.
// Returns one of the available options (or '' when we can't tell).
function guessReferral(lead, options) {
  const find = (name) => (options || []).find(o => (o || '').toUpperCase() === name) || ''
  const src = (lead?.source || '').toLowerCase()
  const notes = (lead?.notes || '').toLowerCase()
  const exact = (options || []).find(o => (o || '').toLowerCase() === src.trim())
  if (exact) return exact
  if (/(^|\W)(fb|facebook|meta|instagram|ig)(\W|$)/.test(src) || notes.includes('[campaign_name]') || notes.includes('[ad_name]')) return find('FACEBOOK')
  if (src.includes('google')) return find('GOOGLE')
  if (src.includes('tiktok')) return find('TIKTOK')
  if (src.includes('newsletter') || src.includes('moosend')) return find('NEWSLETTER')
  if (src.includes('logistis')) return find('LOGISTIS.I-MENTOR.GR')
  if (src.includes('website') || src.includes('site')) return find('WEBSITE')
  return ''
}

function FinanceModal({ lead, onClose, onSuccess }) {
  const today = new Date().toISOString().slice(0, 10)
  const [serviceTypeGroups, setServiceTypeGroups] = useState(DEFAULT_SERVICE_TYPE_GROUPS)
  const [workStatuses, setWorkStatuses] = useState(DEFAULT_WORK_STATUSES)
  const [descriptions, setDescriptions] = useState(DEFAULT_DESCRIPTIONS)
  const [sourceReferrals, setSourceReferrals] = useState(DEFAULT_SOURCE_REFERRALS)
  useEffect(() => {
    getServiceTypeGroups().then(setServiceTypeGroups).catch(() => {})
    getSettingList('work_statuses').then(setWorkStatuses).catch(() => {})
    getSettingList('descriptions').then(setDescriptions).catch(() => {})
    getSettingList('source_referrals').then(list => {
      setSourceReferrals(list)
      // the saved option list may differ from the defaults — re-guess if nothing is chosen yet
      setF(prev => prev.source_referral ? prev : { ...prev, source_referral: guessReferral(lead, list) })
    }).catch(() => {})
  }, [])
  const [f, setF] = useState({
    invoice_type: 'ΤΙΜΟΛΟΓΙΟ',
    amount_collected: '',
    organization: 'I-MENTOR',
    service_type: 'ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ',
    targeting_category: 'ΠΩΛΗΣΗ ΑΙΤΗΣΗΣ',
    work_status: 'ΥΠΟΒΟΛΗ ΑΙΤΗΣΗΣ',
    description: 'Αίτηση & Συμβ. Υποστήριξη για το Ταμείο Μικροπιστώσεων',
    sale_date: today,
    source_referral: guessReferral(lead, DEFAULT_SOURCE_REFERRALS),
    address: '',
    city: '',
    amount_application: '150',
    amount_implementation: '250',
  })
  const [busy, setBusy] = useState(false)

  const vatAmount = f.invoice_type === 'ΑΝΕΥ' ? 0 : (parseFloat(f.amount_collected) || 0) * 0.24
  const set = (k, v) => setF(prev => ({ ...prev, [k]: v }))

  const submit = async () => {
    if (!f.amount_collected || isNaN(parseFloat(f.amount_collected))) {
      toast.error('Εισάγετε ποσό'); return
    }
    if (!f.service_type) { toast.error('Επιλέξτε τύπο υπηρεσίας'); return }
    if (!f.description) { toast.error('Επιλέξτε περιγραφή'); return }
    if (f.invoice_type === 'ΑΝΕΥ' && !f.address) { toast.error('Απαιτείται διεύθυνση για ΑΝΕΥ'); return }
    setBusy(true)
    try {
      const payload = {
        invoice_type: f.invoice_type,
        amount_collected: parseFloat(f.amount_collected),
        vat_amount: parseFloat(vatAmount.toFixed(2)),
        organization: f.organization,
        service_type: f.service_type,
        targeting_category: f.targeting_category,
        work_status: f.work_status,
        description: f.description,
        sale_date: f.sale_date || today,
        source_referral: f.source_referral || undefined,
      }
      if (f.invoice_type === 'ΑΝΕΥ') { payload.address = f.address; payload.city = f.city }
      if (f.amount_application) payload.amount_application = parseFloat(f.amount_application)
      if (f.amount_implementation) payload.amount_implementation = parseFloat(f.amount_implementation)
      await sendLeadToFinance(lead.id, payload)
      toast.success('Εστάλη στα Οικονομικά!')
      onSuccess?.()
      onClose()
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Σφάλμα αποστολής στα Οικονομικά')
    } finally { setBusy(false) }
  }

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="p-4 border-b font-bold flex items-center gap-2">
          💰 Αποστολή στα Οικονομικά
          <span className="ml-auto text-sm font-normal text-gray-500">{lead.name}</span>
        </div>
        <div className="p-4 space-y-3">
          {/* Pre-filled read-only info */}
          <div className="grid grid-cols-2 gap-2 bg-gray-50 rounded-lg p-3 text-sm">
            <div><span className="text-gray-500">Πελάτης:</span> <b>{lead.name || '—'}</b></div>
            <div><span className="text-gray-500">ΑΦΜ:</span> <b>{lead.afm || '—'}</b></div>
            <div><span className="text-gray-500">Τηλ:</span> <b>{lead.phone || '—'}</b></div>
            <div><span className="text-gray-500">Email:</span> <b>{lead.email || '—'}</b></div>
          </div>

          {/* Invoice type */}
          <div>
            <label className="block text-xs text-gray-500 mb-1">Τύπος παραστατικού *</label>
            <div className="flex gap-2">
              {['ΤΙΜΟΛΟΓΙΟ', 'ΑΠΟΔΕΙΞΗ', 'ΑΝΕΥ'].map(t => (
                <button key={t} type="button"
                  className={`px-3 py-1.5 rounded-lg text-sm border font-medium transition-colors ${f.invoice_type === t ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-gray-700 hover:bg-gray-50'}`}
                  onClick={() => set('invoice_type', t)}>
                  {t}
                </button>
              ))}
            </div>
          </div>

          {/* Amount + VAT */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-xs text-gray-500 mb-1">Ποσό εισπραχθέν (€) *</label>
              <input type="number" min="0" step="0.01" value={f.amount_collected}
                onChange={e => set('amount_collected', e.target.value)}
                className="w-full px-3 py-2 border rounded-lg text-sm" placeholder="π.χ. 500.00" />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">ΦΠΑ 24% (αυτόματο)</label>
              <input readOnly value={f.invoice_type === 'ΑΝΕΥ' ? '0.00' : vatAmount.toFixed(2)}
                className="w-full px-3 py-2 border rounded-lg text-sm bg-gray-50 text-gray-500" />
            </div>
          </div>

          {/* Address — only for ΑΝΕΥ */}
          {f.invoice_type === 'ΑΝΕΥ' && (
            <div className="grid grid-cols-2 gap-2 border-l-4 border-amber-400 pl-3">
              <div>
                <label className="block text-xs text-gray-500 mb-1">Διεύθυνση *</label>
                <input value={f.address} onChange={e => set('address', e.target.value)}
                  className="w-full px-3 py-2 border rounded-lg text-sm" placeholder="Οδός & Αριθμός" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Πόλη</label>
                <input value={f.city} onChange={e => set('city', e.target.value)}
                  className="w-full px-3 py-2 border rounded-lg text-sm" placeholder="Πόλη" />
              </div>
            </div>
          )}

          {/* Organization */}
          <div>
            <label className="block text-xs text-gray-500 mb-1">Εταιρεία *</label>
            <div className="flex gap-2">
              {['I-MENTOR', 'ΑΠΟΣΤΟΛΑΚΗΣ'].map(o => (
                <button key={o} type="button"
                  className={`px-3 py-1.5 rounded-lg text-sm border font-medium transition-colors ${f.organization === o ? 'bg-green-600 text-white border-green-600' : 'bg-white text-gray-700 hover:bg-gray-50'}`}
                  onClick={() => set('organization', o)}>
                  {o}
                </button>
              ))}
            </div>
          </div>

          {/* Service type */}
          <div>
            <label className="block text-xs text-gray-500 mb-1">Τύπος υπηρεσίας *</label>
            <select value={f.service_type} onChange={e => set('service_type', e.target.value)}
              className="w-full px-3 py-2 border rounded-lg text-sm">
              <option value="">— Επιλέξτε —</option>
              {serviceTypeGroups.map(g => (
                <optgroup key={g.label} label={g.label}>
                  {g.items.map(s => <option key={s} value={s}>{s}</option>)}
                </optgroup>
              ))}
            </select>
          </div>

          {/* Targeting category */}
          <div>
            <label className="block text-xs text-gray-500 mb-1">Κατηγορία στόχευσης *</label>
            <div className="flex gap-2">
              {['ΠΩΛΗΣΗ ΑΙΤΗΣΗΣ', 'ΠΩΛΗΣΗ ΥΛΟΠΟΙΗΣΗΣ'].map(c => (
                <button key={c} type="button"
                  className={`px-3 py-1.5 rounded-lg text-sm border font-medium transition-colors ${f.targeting_category === c ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-700 hover:bg-gray-50'}`}
                  onClick={() => set('targeting_category', c)}>
                  {c}
                </button>
              ))}
            </div>
          </div>

          {/* Work status */}
          <div>
            <label className="block text-xs text-gray-500 mb-1">Κατάσταση εργασίας *</label>
            <select value={f.work_status} onChange={e => set('work_status', e.target.value)}
              className="w-full px-3 py-2 border rounded-lg text-sm">
              {workStatuses.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>

          {/* Description */}
          <div>
            <label className="block text-xs text-gray-500 mb-1">Περιγραφή *</label>
            <select value={f.description} onChange={e => set('description', e.target.value)}
              className="w-full px-3 py-2 border rounded-lg text-sm">
              <option value="">— Επιλέξτε —</option>
              {descriptions.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>

          {/* Source referral */}
          <div>
            <label className="block text-xs text-gray-500 mb-1">Πηγή σύστασης</label>
            <select value={f.source_referral} onChange={e => set('source_referral', e.target.value)}
              className="w-full px-3 py-2 border rounded-lg text-sm">
              <option value="">— Επιλέξτε —</option>
              {sourceReferrals.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            {f.source_referral && f.source_referral === guessReferral(lead, sourceReferrals) && (
              <p className="text-[11px] text-blue-600 mt-1">💡 Προτείνεται αυτόματα από την πηγή του lead{lead.source ? ` («${lead.source}»)` : ''} — αλλάξτε το αν δεν ισχύει.</p>
            )}
            {!f.source_referral && (
              <p className="text-[11px] text-amber-600 mt-1">Δεν βρέθηκε αυτόματα η πηγή (πηγή lead: «{lead.source || '—'}») — επιλέξτε χειροκίνητα.</p>
            )}
          </div>

          {/* Sale date */}
          <div>
            <label className="block text-xs text-gray-500 mb-1">Ημερομηνία πώλησης</label>
            <input type="date" value={f.sale_date} onChange={e => set('sale_date', e.target.value)}
              className="w-full px-3 py-2 border rounded-lg text-sm" />
          </div>

          {/* Optional breakdown */}
          <details className="text-sm">
            <summary className="cursor-pointer text-gray-500 hover:text-gray-700">Προαιρετικά ποσά (αίτηση / υλοποίηση)</summary>
            <div className="grid grid-cols-2 gap-2 mt-2">
              <div>
                <label className="block text-xs text-gray-500 mb-1">Ποσό αίτησης (€)</label>
                <input type="number" min="0" step="0.01" value={f.amount_application}
                  onChange={e => set('amount_application', e.target.value)}
                  className="w-full px-3 py-2 border rounded-lg text-sm" placeholder="0.00" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Ποσό υλοποίησης (€)</label>
                <input type="number" min="0" step="0.01" value={f.amount_implementation}
                  onChange={e => set('amount_implementation', e.target.value)}
                  className="w-full px-3 py-2 border rounded-lg text-sm" placeholder="0.00" />
              </div>
            </div>
          </details>
        </div>

        <div className="p-4 border-t flex justify-end gap-2">
          <button onClick={onClose} className="btn-secondary text-sm" disabled={busy}>Άκυρο</button>
          <button onClick={submit} disabled={busy} className="btn-primary text-sm flex items-center gap-1">
            {busy ? '…' : '💰 Αποστολή στα Οικονομικά'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Inline expanded detail (no separate page) ───────────────────────────────
function ExpandedRow({ lead, colSpan, onChanged, onConvert, onErmis, onSend, programTitles = [], autoOpenComms = false }) {
  const [full, setFull] = useState(null)
  const [comments, setComments] = useState([])
  const [dups, setDups] = useState([])
  const [editing, setEditing] = useState(false)
  const [form, setForm] = useState({})
  const [resending, setResending] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [showFinance, setShowFinance] = useState(false)

  const reload = useCallback(async () => {
    const l = await getLead(lead.id)
    setFull(l); setComments(l.comments || [])
    setForm({ name: l.name || '', afm: l.afm || '', program: l.program || '', program_title: l.program_title || '', service_type: l.service_type || '', source: l.source || '', total_amount: l.total_amount || '', email: l.email || '', phone: l.phone || '', ermis_status: l.ermis_status || '' })
  }, [lead.id])
  useEffect(() => { reload() }, [reload])
  const loadDups = useCallback(() => { getLeadDuplicates(lead.id).then(d => setDups(d.items || [])).catch(() => {}) }, [lead.id])
  useEffect(() => { loadDups() }, [loadDups])

  const doMerge = async (otherId) => {
    if (!confirm('Συγχώνευση αυτού του διπλότυπου στην τρέχουσα εγγραφή;\nΤα σχόλιά του θα μεταφερθούν και η διπλότυπη εγγραφή θα διαγραφεί.')) return
    try { await mergeLeads(lead.id, otherId); toast.success('Συγχωνεύθηκε'); await reload(); loadDups(); onChanged?.() }
    catch { toast.error('Σφάλμα συγχώνευσης') }
  }

  const addC = async (txt) => { try { await addLeadComment(lead.id, txt); setComments(await getLeadComments(lead.id)); onChanged?.() } catch { toast.error('Σφάλμα σχολίου') } }
  const delC = async (cid) => { if (!confirm('Διαγραφή σχολίου;')) return; try { await deleteLeadComment(lead.id, cid); setComments(cs => cs.filter(c => c.id !== cid)); onChanged?.() } catch { toast.error('Σφάλμα') } }
  const saveEdit = async () => { try { const l = await updateLead(lead.id, { ...form, total_amount: parseFloat(form.total_amount) || 0 }); setFull(l); setEditing(false); onChanged?.() } catch { toast.error('Σφάλμα') } }
  const fmtGrDate = (isoStr) => {
    if (!isoStr) return ''
    const dt = new Date(isoStr.endsWith('Z') || isoStr.includes('+') ? isoStr : isoStr + 'Z')
    const d = dt.getDate(), m = dt.getMonth() + 1, yy = String(dt.getFullYear()).slice(-2)
    const hh = String(dt.getHours()).padStart(2, '0'), mm = String(dt.getMinutes()).padStart(2, '0')
    return `${d}/${m}/${yy} ${hh}:${mm}`
  }
  const handleResend = async () => {
    const isLogistis = (lead.source || '').toUpperCase().startsWith('LOGISTIS')
    if (isLogistis) { toast.error('Το LOGISTIS διαχειρίζεται την αποστολή στον πελάτη — δεν αποστέλλεται από εδώ'); return }
    const log = full?.ermis_send_log || []
    const lastSent = log[0]
    const sendCount = Math.max(
      log.filter(e => !e.contact?.includes('@')).length,
      log.filter(e => e.contact?.includes('@')).length
    ) || log.length
    let warning = ''
    if (lastSent) {
      warning = `\n\nΤελευταία αποστολή: ${fmtGrDate(lastSent.created_at)} (από ${lastSent.sent_by || '—'})\nΣύνολο αποστολών: ${sendCount}`
    }
    if (!confirm(`Αποστολή link ΕΡΜΗΣ ξανά στον ${full?.name || 'πελάτη'};${warning}`)) return
    setResending(true)
    try {
      const res = await resendLeadErmisLink(lead.id, { send_link: true, channel: 'both' })
      const sent = res.sent || []
      if (sent.length === 0) toast.error('Δεν εστάλη τίποτα — ελέγξτε αν υπάρχει τηλ/email')
      else toast.success(`Link ΕΡΜΗΣ εστάλη ξανά: ${sent.join(' & ')}`)
      await reload()
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Σφάλμα αποστολής')
    } finally { setResending(false) }
  }

  return (
    <Fragment>
    {showFinance && <FinanceModal lead={full || lead} onClose={() => setShowFinance(false)} onSuccess={reload} />}
    <tr className={STATUS_ROW[lead.status] || ''}>
      <td colSpan={colSpan} className="px-4 py-3 border-b">
        {/* Action bar */}
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <button onClick={() => onConvert(lead)} className="flex items-center gap-1 text-sm font-semibold bg-green-100 text-green-700 hover:bg-green-200 px-3 py-1.5 rounded-lg">
            <ArrowRightCircleIcon className="w-4 h-4" />Δημιουργία Υπόθεσης
          </button>
          <button onClick={() => setShowFinance(true)} className="flex items-center gap-1 text-sm font-semibold bg-yellow-100 text-yellow-800 hover:bg-yellow-200 px-3 py-1.5 rounded-lg">
            💰 Αποστολή στα Οικονομικά
          </button>
          {full?.finance_sent_at && (
            <span className="flex items-center gap-1 text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 px-2.5 py-1 rounded-lg" title={`Εστάλη: ${new Date(full.finance_sent_at).toLocaleString('el-GR')}`}>
              ✅ Εστάλη στα Οικονομικά
              {full.finance_amount_sent != null && <span className="font-bold">· {Number(full.finance_amount_sent).toLocaleString('el-GR', { minimumFractionDigits: 2 })} €</span>}
              <span className="text-emerald-500 font-normal">· {new Date(full.finance_sent_at).toLocaleDateString('el-GR')}</span>
            </span>
          )}
          <span className="text-sm text-gray-500">ΑΦΜ: <b className={full?.afm ? 'text-gray-700' : 'text-red-500'}>{full?.afm || '— (λείπει)'}</b> <CopyBtn value={full?.afm} label="Αντιγραφή ΑΦΜ" /></span>
          <span className="text-sm text-gray-500">Πρόγραμμα: <b className="text-gray-700">{full?.program || '—'}</b></span>
          {(() => {
            // program_title from DB, or service_type when it looks like a real program title
            const pt = full?.program_title ||
              (full?.service_type && categoryFromTitle(full.service_type) ? full.service_type : null)
            return pt && pt !== full?.program ? (
              <span className="text-sm font-semibold text-indigo-700 bg-indigo-50 border border-indigo-200 rounded-lg px-3 py-1 max-w-xs truncate" title={pt}>
                🎯 {pt}
              </span>
            ) : null
          })()}
          <span className="text-sm text-gray-500">Referrer: <b className="text-gray-700">{full?.source || '—'}</b></span>
          {full?.portal_case_link && <a href={full.portal_case_link} target="_blank" rel="noreferrer" className="text-sm font-semibold text-blue-600 hover:underline">↗ Υπόθεση LOGISTIS #{full.portal_case_number}</a>}
          {full?.portal_case_number && !full?.ermis_transcript && (
            <button onClick={async () => {
              setSyncing(true)
              try {
                await fetchLeadErmisTranscript(lead.id)
                toast.success('Transcript αποθηκεύτηκε')
                await reload()
              } catch (e) { toast.error(e.response?.data?.detail || 'Δεν βρέθηκε transcript από LOGISTIS') }
              finally { setSyncing(false) }
            }} disabled={syncing} className="flex items-center gap-1 text-sm bg-purple-50 text-purple-700 hover:bg-purple-100 border border-purple-200 px-3 py-1.5 rounded-lg disabled:opacity-50">
              <SparklesIcon className="w-4 h-4" />{syncing ? '…' : '↓ Transcript ΕΡΜΗΣ'}
            </button>
          )}
          {/* ΕΡΜΗΣ action: only show when not yet started or on error; never allow re-start when done */}
          {(!full?.ermis_status || full?.ermis_status === 'error') && (
            <button onClick={() => onErmis(lead)} className="flex items-center gap-1 text-sm bg-indigo-100 text-indigo-700 hover:bg-indigo-200 px-3 py-1.5 rounded-lg">
              <SparklesIcon className="w-4 h-4" />Έναρξη ΕΡΜΗΣ
            </button>
          )}
          {['starting', 'in_progress', 'reminded'].includes(full?.ermis_status) && (() => {
            const sendLog = full?.ermis_send_log || []
            const lastSent = sendLog[0]
            const viberEntries = sendLog.filter(e => !e.contact?.includes('@'))
            const emailEntries = sendLog.filter(e => e.contact?.includes('@'))
            const sendCount = Math.max(viberEntries.length, emailEntries.length) || sendLog.length
            const lastViber = viberEntries[0]
            const lastEmail = emailEntries[0]
            const isReminded = full?.ermis_status === 'reminded'
            return (
              <span className={`flex items-center gap-2 text-sm px-3 py-1.5 rounded-lg ${isReminded ? 'bg-amber-50 text-amber-600' : 'bg-indigo-50 text-indigo-500'}`}>
                <SparklesIcon className="w-4 h-4 animate-spin" />
                {isReminded ? 'ΕΡΜΗΣ — υπενθύμιση εστάλη' : 'ΕΡΜΗΣ εστάλη — αναμονή απάντησης'}
                {lastSent && (
                  <span className={`text-xs border-l pl-2 ${isReminded ? 'text-amber-400 border-amber-200' : 'text-indigo-400 border-indigo-200'}`}>
                    {sendCount}x · τελ {fmtGrDate(lastSent.created_at)}
                    {lastViber && <span className={`ml-1 ${lastViber.status === 'sent' ? 'text-green-600' : 'text-red-400'}`} title={`Viber: ${lastViber.status}`}>{lastViber.status === 'sent' ? '📱✓' : '📱✗'}</span>}
                    {lastEmail && <span className={`ml-1 ${lastEmail.status === 'sent' ? 'text-green-600' : 'text-red-400'}`} title={`Email: ${lastEmail.status}`}>{lastEmail.status === 'sent' ? '✉✓' : '✉✗'}</span>}
                  </span>
                )}
                <button onClick={handleResend} disabled={resending} className={`ml-1 text-xs font-semibold px-2 py-0.5 rounded-md disabled:opacity-50 ${isReminded ? 'bg-amber-100 hover:bg-amber-200 text-amber-700' : 'bg-indigo-100 hover:bg-indigo-200 text-indigo-700'}`}>
                  {resending ? '…' : '↺ Αποστολή ξανά'}
                </button>
              </span>
            )
          })()}
          <span className="flex items-center gap-1 text-sm bg-blue-600 text-white px-3 py-1.5 rounded-lg">
            <ChatBubbleLeftRightIcon className="w-4 h-4" />Σχόλια ({comments.length})
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <button onClick={() => onSend(lead)} className="flex items-center gap-1 text-sm border px-2.5 py-1 rounded-lg hover:bg-gray-50"><ChatBubbleLeftRightIcon className="w-4 h-4 text-purple-600" />Viber</button>
          {full?.email && <a href={gmailUrl(full.email)} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-sm border px-2.5 py-1 rounded-lg hover:bg-gray-50"><EnvelopeIcon className="w-4 h-4 text-red-500" />Email</a>}
          <a href="https://www1.aade.gr/taxisnet/mytaxisnet/protected/displayConsts.htm" target="_blank" rel="noreferrer" className="flex items-center gap-1 text-sm border px-2.5 py-1 rounded-lg hover:bg-gray-50">TaxisNet</a>
          <button onClick={() => setEditing(e => !e)} className="flex items-center gap-1 text-sm border px-2.5 py-1 rounded-lg hover:bg-gray-50"><PencilIcon className="w-4 h-4 text-gray-500" />Επεξεργασία</button>
        </div>

        {editing && (
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2 mb-3 bg-white border rounded-lg p-3">
            <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="Επωνυμία" className="px-2 py-1.5 border rounded text-sm" />
            <input value={form.afm} onChange={e => setForm(f => ({ ...f, afm: e.target.value }))} placeholder="ΑΦΜ" className="px-2 py-1.5 border rounded text-sm" />
            <input value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} placeholder="Τηλέφωνο" className="px-2 py-1.5 border rounded text-sm" />
            <div className="flex flex-col gap-0.5">
              <input value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} onBlur={e => { const fix = suggestEmailFix(e.target.value); if (fix) setForm(f => ({ ...f, email: fix })) }} placeholder="Email" className="px-2 py-1.5 border rounded text-sm" />
            </div>
            <select value={form.program} onChange={e => setForm(f => ({ ...f, program: e.target.value }))} className="px-2 py-1.5 border rounded text-sm">
              <option value="">— Πρόγραμμα —</option>
              {PROGRAMS_LIST.map(p => <option key={p} value={p}>{p}</option>)}
            </select>
            <>
              <input
                list="program-titles-list"
                value={form.program_title}
                onChange={e => setForm(f => ({ ...f, program_title: e.target.value }))}
                placeholder="Τίτλος προγράμματος…"
                className="px-2 py-1.5 border rounded text-sm col-span-2 md:col-span-2"
              />
              <datalist id="program-titles-list">
                {programTitles.map(t => <option key={t} value={t} />)}
              </datalist>
            </>
            <input value={form.service_type} onChange={e => setForm(f => ({ ...f, service_type: e.target.value }))} placeholder="Υπηρεσία" className="px-2 py-1.5 border rounded text-sm" />
            <input value={form.source} onChange={e => setForm(f => ({ ...f, source: e.target.value }))} placeholder="Referrer / Πηγή" className="px-2 py-1.5 border rounded text-sm" />
            <input value={form.total_amount} onChange={e => setForm(f => ({ ...f, total_amount: e.target.value }))} placeholder="Ποσό" className="px-2 py-1.5 border rounded text-sm" />
            {full?.ermis_status && (
              <select value={form.ermis_status} onChange={e => setForm(f => ({ ...f, ermis_status: e.target.value }))} className="px-2 py-1.5 border rounded text-sm" title="Διόρθωση αποτελέσματος ΕΡΜΗΣ">
                <option value="">— Καθαρισμός / χωρίς κατάσταση —</option>
                <option value="eligible">eligible (επιλέξιμος)</option>
                <option value="ineligible">ineligible (μη επιλέξιμος)</option>
                <option value="in_progress">in_progress</option>
                <option value="reminded">reminded</option>
                <option value="error">error</option>
              </select>
            )}
            <button onClick={saveEdit} className="btn-primary text-sm flex items-center gap-1"><CheckIcon className="w-4 h-4" />Αποθήκευση</button>
          </div>
        )}

        {/* ΕΡΜΗΣ error (session-create failed) */}
        {full?.ermis_status === 'error' && full?.ermis_error && (
          <div className="mb-3 flex items-start gap-2 text-sm bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            <ExclamationTriangleIcon className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
            <div className="text-red-700"><b>Σφάλμα ΕΡΜΗΣ:</b> {full.ermis_error}</div>
          </div>
        )}

        {/* AADE business profile + program matching (from LOGISTIS/ΕΡΜΗΣ) */}
        {full?.business && (
          <div className="mb-3 bg-white border rounded-lg p-3">
            <div className="text-sm font-semibold text-gray-700 mb-1">Επιχείρηση (ΑΑΔΕ) — ΑΦΜ {full.business.afm}</div>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-x-4 gap-y-1 text-xs text-gray-600">
              {full.business.onomasia && <div><span className="text-gray-400">Επωνυμία:</span> {full.business.onomasia}</div>}
              {full.business.regdate && <div><span className="text-gray-400">Ημ. έναρξης:</span> {full.business.regdate}</div>}
              {full.business.legalStatusDescr && <div><span className="text-gray-400">Μορφή:</span> {full.business.legalStatusDescr}</div>}
              {(full.business.postalAddress || full.business.postalAreaDescription) && (
                <div className="col-span-2 md:col-span-3"><span className="text-gray-400">Έδρα:</span> {[full.business.postalAddress, full.business.postalAddressNo, full.business.postalZipCode, full.business.postalAreaDescription].filter(Boolean).join(' ')}</div>
              )}
            </div>
            {full.business.activities?.length > 0 && (
              <div className="mt-2">
                <div className="text-xs text-gray-400 mb-0.5">ΚΑΔ:</div>
                <div className="flex flex-wrap gap-1">
                  {full.business.activities.map((a, i) => (
                    <span key={i} className="text-xs bg-gray-100 rounded px-2 py-0.5" title={a.firmActDescr}>{a.firmActCode} {a.firmActKind ? `(${a.firmActKind})` : ''}</span>
                  ))}
                </div>
              </div>
            )}
            {full.business.matchedPrograms?.length > 0 && (
              <div className="mt-2">
                <div className="text-xs text-gray-400 mb-0.5">Ταιριάζοντα προγράμματα:</div>
                <div className="flex flex-wrap gap-1">
                  {full.business.matchedPrograms.map((mp, i) => (
                    <span key={i} className="text-xs bg-green-100 text-green-700 rounded-full px-2 py-0.5">{mp.title}{mp.status ? ` · ${mp.status}` : ''}</span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Omni-channel: Viber (Chatwoot) + Gmail timeline */}
        <LeadComms leadId={lead.id} autoOpen={autoOpenComms} />

        {/* Calls (shared by every lead/case of the same client) */}
        <CallsPanel leadId={lead.id} leadStatus={lead.status} compact onLeadChanged={onChanged} />

        {/* ΕΡΜΗΣ transcript — structured (from webhook) or fallback summary from LOGISTIS notes */}
        {(full?.ermis_transcript || (!full?.ermis_status && (full?.source || '').toUpperCase().startsWith('LOGISTIS') && full?.notes)) && (
          <details className="mb-3 bg-indigo-50/40 border border-indigo-100 rounded-lg p-3" open={['eligible','ineligible'].includes(full?.ermis_status) || !full?.ermis_transcript}>
            <summary className="text-sm font-semibold text-indigo-700 cursor-pointer flex items-center gap-2">
              <SparklesIcon className="w-4 h-4" />
              {full?.ermis_transcript ? `Συνομιλία ΕΡΜΗΣ${full.ermis_status ? ` (${full.ermis_status})` : ''}` : 'Σύνοψη ΕΡΜΗΣ (από LOGISTIS)'}
              {/* Manual status buttons when no structured transcript and no status set */}
            </summary>
            <div className="mt-2 space-y-1 max-h-72 overflow-y-auto">
              {full?.ermis_transcript
                ? (typeof full.ermis_transcript === 'string'
                    ? <div className="text-sm whitespace-pre-wrap text-gray-700">{full.ermis_transcript}</div>
                    : full.ermis_transcript.map((msg, i) => (
                        <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                          <div className={`max-w-[80%] rounded-2xl px-3 py-1.5 text-sm ${msg.role === 'user' ? 'bg-blue-500 text-white' : 'bg-white border text-gray-800'}`}>{msg.text || msg.content}</div>
                        </div>
                      )))
                : <div className="text-sm whitespace-pre-wrap text-gray-700">{full.notes}</div>
              }
            </div>
          </details>
        )}

        {/* Program-specific questions (always shown for the program; answer or —) */}
        {full?.program_questions?.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-3">
            {full.program_questions.map((q, i) => (
              <span key={q.key || i} className="text-xs bg-gray-100 rounded-full px-2.5 py-1">
                <b className="text-gray-600">{q.label}:</b> {q.answer != null && q.answer !== '' ? q.answer : <span className="text-gray-400">—</span>}
              </span>
            ))}
          </div>
        )}

        {/* Duplicate entries (same phone/email) */}
        {dups.length > 0 && (
          <div className="mb-3">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-amber-700 mb-1">
              <ExclamationTriangleIcon className="w-4 h-4" />{dups.length} άλλες εγγραφές με ίδιο τηλ/email
            </div>
            <div className="border border-amber-200 rounded-lg divide-y bg-amber-50/40">
              {dups.map(d => (
                <div key={d.id} className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-sm">
                  <span className={`text-xs font-semibold rounded-full px-2 py-0.5 ${STATUS_BADGE[d.status] || 'bg-gray-100'}`}>{d.status}</span>
                  <span className="font-medium text-gray-800">{d.name || '—'}</span>
                  {d.consultant && <span className="text-xs text-gray-400">({d.consultant})</span>}
                  {d.same_phone && <span className="flex items-center gap-0.5 text-xs text-gray-600"><PhoneIcon className="w-3 h-3 text-red-500" />ίδιο τηλ</span>}
                  {d.same_email && <span className="flex items-center gap-0.5 text-xs text-gray-600"><EnvelopeIcon className="w-3 h-3 text-gray-400" />ίδιο email</span>}
                  <span className="ml-auto text-xs text-gray-400">{fmtDate(d.created_at)}</span>
                  <button onClick={() => doMerge(d.id)} className="text-xs font-semibold text-orange-700 bg-orange-100 hover:bg-orange-200 px-2 py-0.5 rounded">Συγχώνευση</button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Sheet comment — hidden when already shown as ΕΡΜΗΣ fallback summary */}
        {full?.notes && !(!full?.ermis_status && (full?.source || '').toUpperCase().startsWith('LOGISTIS') && !full?.ermis_transcript) && (
          <div className="flex items-start gap-2 text-sm bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-2">
            <DocumentTextIcon className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
            <div className="whitespace-pre-wrap break-words text-gray-700">{renderMarkup(full.notes)}</div>
          </div>
        )}

        {/* Comment thread */}
        <div className="space-y-2 max-h-60 overflow-y-auto mb-2">
          {comments.map(c => (
            <div key={c.id} className="border rounded-lg p-2 bg-white">
              <div className="flex items-center justify-between text-xs text-gray-400 mb-1">
                <span>{c.author_name || '—'} · {c.created_at ? new Date(c.created_at).toLocaleString('el-GR') : ''}{c.edited ? ' (επεξ.)' : ''}</span>
                <button onClick={() => delC(c.id)} className="hover:text-red-500"><TrashIcon className="w-3.5 h-3.5" /></button>
              </div>
              <div className="text-sm text-gray-800 whitespace-pre-wrap break-words">{renderMarkup(c.content)}</div>
            </div>
          ))}
        </div>
        <CommentComposer onSubmit={addC} />
      </td>
    </tr>
    </Fragment>
  )
}

function MultiSelect({ value = [], onChange, options = [], placeholder, className = '' }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  useEffect(() => {
    const handler = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])
  const toggle = (opt) => {
    if (value.includes(opt)) onChange(value.filter(v => v !== opt))
    else onChange([...value, opt])
  }
  const label = value.length === 0 ? placeholder : value.length === 1 ? value[0] : `${value[0]} +${value.length - 1}`
  return (
    <div ref={ref} className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className={`flex items-center gap-1 px-3 py-2 border rounded-lg text-sm bg-white hover:border-blue-400 transition-colors min-w-[160px] max-w-xs ${value.length > 0 ? 'border-blue-400 text-blue-700 font-medium' : 'border-gray-300 text-gray-700'}`}
      >
        <span className="truncate flex-1 text-left">{label}</span>
        {value.length > 0 && (
          <span
            className="ml-1 text-blue-400 hover:text-red-500 transition-colors"
            onMouseDown={e => { e.stopPropagation(); onChange([]) }}
            title="Καθαρισμός"
          >×</span>
        )}
        <ChevronDownIcon className={`w-3.5 h-3.5 text-gray-400 flex-shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute z-50 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg min-w-[220px] max-w-xs max-h-72 overflow-y-auto">
          {options.map(opt => (
            <label key={opt} className="flex items-center gap-2 px-3 py-1.5 hover:bg-blue-50 cursor-pointer text-sm">
              <input
                type="checkbox"
                checked={value.includes(opt)}
                onChange={() => toggle(opt)}
                className="accent-blue-600 w-3.5 h-3.5 flex-shrink-0"
              />
              <span className="truncate">{opt}</span>
            </label>
          ))}
          {options.length === 0 && <div className="px-3 py-2 text-xs text-gray-400">Δεν υπάρχουν επιλογές</div>}
        </div>
      )}
    </div>
  )
}

export default function Leads() {
  const [data, setData] = useState({ items: [], total: 0, page: 1, page_size: 50 })
  const [options, setOptions] = useState({ statuses: LEAD_STATUSES, agents: [], programs: [], program_titles: [], consultants: [], status_counts: {}, total: 0 })
  const [loading, setLoading] = useState(true)
  const [filters, setFilters] = useState(() => ({ status: '', consultant: [], program: [], program_title: [], q: '', reminder: '', min_score: '', client_of: Number(new URLSearchParams(window.location.search).get('open')) || '', ermis_filter: '', date_from: '', date_to: '' }))
  const [sort, setSort] = useState({ sort: 'created_at', direction: 'desc' })
  const [page, setPage] = useState(1)
  const [showNew, setShowNew] = useState(false)
  const [sendLead, setSendLead] = useState(null)
  const [showBulkSend, setShowBulkSend] = useState(false)
  const [onboardBusy, setOnboardBusy] = useState(false)
  const [expandedId, setExpandedId] = useState(() => Number(new URLSearchParams(window.location.search).get('open')) || null)
  const loadSeq = useRef(0)
  const [searchParams, setSearchParams] = useSearchParams()
  const openParam = searchParams.get('open')
  const [hideCancel, setHideCancel] = useState(true)   // CANCEL hidden by default
  const [selectedIds, setSelectedIds] = useState(new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkStatusTarget, setBulkStatusTarget] = useState('')
  const [bulkAgentTarget, setBulkAgentTarget] = useState('')
  const [retryBusy, setRetryBusy] = useState(false)
  const isAdmin = getAuth()?.user?.role === 'admin'
  const inbox = useInbox()

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const params = { ...sort, page }
      Object.entries(filters).forEach(([k, v]) => {
        if (Array.isArray(v)) { if (v.length) params[k] = v.join(',') }
        else if (v) params[k] = v
      })
      // Hide CANCEL by default, unless the user explicitly filtered to CANCEL
      if (hideCancel && filters.status !== 'CANCEL' && !filters.client_of) params.exclude_status = 'CANCEL'
      const res = await getLeads(params)
      if (seq === loadSeq.current) setData(res)      // ignore answers of superseded requests
    } catch { if (seq === loadSeq.current) toast.error('Σφάλμα φόρτωσης leads') } finally { if (seq === loadSeq.current) setLoading(false) }
  }, [filters, sort, page, hideCancel])
  const loadOptions = useCallback(() => { getLeadFilterOptions().then(setOptions).catch(() => {}) }, [])

  useEffect(() => { load() }, [load])
  // Deep link from a notification / the Inbox: show every lead of that client and open the card
  useEffect(() => {
    if (openParam) {
      setPage(1)
      setFilters(f => ({ ...f, client_of: Number(openParam), status: '' }))
      setExpandedId(Number(openParam))
    }
  }, [openParam, searchParams.get('_')]) // eslint-disable-line
  useEffect(() => { loadOptions() }, [loadOptions])
  // Silently fix assigned_name/agent_id mismatches on page load (admin only)
  useEffect(() => { if (getAuth()?.user?.role === 'admin') normalizeConsultants().catch(() => {}) }, [])

  const patch = async (lead, field, value) => {
    try {
      await updateLead(lead.id, { [field]: value })
      setData(d => ({
        ...d,
        items: d.items.map(l => {
          if (l.id !== lead.id) return l
          const updated = { ...l, [field]: value }
          // Keep consultant display in sync when agent is reassigned
          if (field === 'assigned_agent_id') {
            const agent = (options.agents || []).find(a => a.id === value)
            updated.consultant = agent?.name || l.consultant
            updated.assigned_agent_id = value
          }
          return updated
        }),
      }))
      if (field === 'status') loadOptions()
    } catch { toast.error('Σφάλμα αποθήκευσης') }
  }
  const toggleSort = (col) => setSort(s => s.sort === col ? { sort: col, direction: s.direction === 'asc' ? 'desc' : 'asc' } : { sort: col, direction: 'asc' })
  const setFilter = (patchObj) => { setPage(1); setFilters(f => ({ ...f, ...patchObj })) }

  // Mirrors backend is_valid_program_title: uppercase start, no sentence boundary
  const isValidProgramTitle = title => {
    if (!title) return false
    if (title[0] !== title[0].toUpperCase() || title[0] === title[0].toLowerCase()) return false
    if (/\.\s+[Α-ΩA-Z]/.test(title)) return false
    return true
  }
  const visibleTitles = filters.program.length > 0
    ? (options.program_titles || []).filter(t => {
        const cat = categoryFromTitle(t)
        return filters.program.some(p => cat === p || (p === 'ΕΣΠΑ' && cat === null))
      })
    : (options.program_titles || [])

  const handleErmis = async (lead) => {
    if (['eligible', 'ineligible', 'in_progress', 'starting', 'reminded'].includes(lead.ermis_status)) return
    const isLogistis = (lead.source || '').toUpperCase().startsWith('LOGISTIS')
    if (!confirm(`Έναρξη προαξιολόγησης ΕΡΜΗΣ${isLogistis ? '' : ' και αποστολή link στον ' + (lead.name || 'lead')};`)) return
    const tid = toast.loading('Έναρξη ΕΡΜΗΣ…')
    try {
      await startLeadErmis(lead.id, { send_link: !isLogistis, channel: 'both' })
      const successMsg = isLogistis
        ? 'Η έναρξη ΕΡΜΗΣ ξεκίνησε — το LOGISTIS διαχειρίζεται την αποστολή στον πελάτη'
        : 'Η έναρξη ΕΡΜΗΣ ξεκίνησε — το link θα σταλεί σε λίγο (Viber & Email)'
      toast.success(successMsg, { id: tid })
      // Give the background worker a moment, then refresh to show updated status
      setTimeout(load, 4000)
    } catch (e) {
      const msg = e.code === 'ECONNABORTED' ? 'Λήξη χρόνου — δοκιμάστε ξανά' : (e.response?.data?.detail || 'Σφάλμα ΕΡΜΗΣ')
      toast.error(msg, { id: tid })
    }
  }
  const handleConvert = async (lead) => {
    if (!confirm(`Δημιουργία υπόθεσης από το lead «${lead.name || ''}»;`)) return
    try { const res = await convertLeadToCase(lead.id); toast.success('Δημιουργήθηκε υπόθεση'); if (res.id) window.location.href = `/cases/${res.id}` }
    catch { toast.error('Σφάλμα μετατροπής') }
  }
  const handleDelete = async (lead) => {
    if (!confirm('Διαγραφή lead;')) return
    try { await deleteLead(lead.id); toast.success('Διαγράφηκε'); load(); loadOptions() } catch { toast.error('Σφάλμα διαγραφής') }
  }

  const toggleSelect = (id) => setSelectedIds(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  const allPageIds = data.items.map(l => l.id)
  const allSelected = allPageIds.length > 0 && allPageIds.every(id => selectedIds.has(id))
  const toggleSelectAll = () => setSelectedIds(s => allSelected ? new Set() : new Set(allPageIds))



  const handleRetryErmisErrors = async () => {
    if (!confirm('Επανεκκίνηση ΕΡΜΗΣ για όλα τα leads με σφάλμα 15–17/8/2026; Κάθε πελάτης θα λάβει νέο Viber + Email.')) return
    setRetryBusy(true)
    const tid = toast.loading('Επανεκκίνηση ΕΡΜΗΣ για leads με σφάλμα…')
    try {
      const res = await retryErmisErrors()
      toast.success(`Queued ${res.queued} leads για ΕΡΜΗΣ${res.skipped?.length ? ` (${res.skipped.length} παραλείφθηκαν)` : ''}`, { id: tid })
      setTimeout(load, 3000)
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Σφάλμα επανεκκίνησης ΕΡΜΗΣ', { id: tid })
    } finally { setRetryBusy(false) }
  }

  const handleBulkErmis = async () => {
    const ids = [...selectedIds]
    if (!confirm(`Έναρξη ΕΡΜΗΣ σε ${ids.length} leads; Κάθε πελάτης θα λάβει Viber + Email με το link για το δικό του πρόγραμμα.`)) return
    setBulkBusy(true)
    const tid = toast.loading(`Εκκίνηση ΕΡΜΗΣ για ${ids.length} leads…`)
    try {
      const res = await bulkStartErmis(ids)
      const sk = res.skipped?.length || 0
      toast.success(
        `ΕΡΜΗΣ ξεκίνησε για ${res.queued} leads${sk ? ` · ${sk} παραλείφθηκαν` : ''}`,
        { id: tid, duration: 6000 }
      )
      if (sk) console.info('Bulk ΕΡΜΗΣ skipped:', res.skipped)
      setSelectedIds(new Set())
      setTimeout(load, 3000)
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Σφάλμα μαζικής αποστολής ΕΡΜΗΣ', { id: tid })
    } finally { setBulkBusy(false) }
  }

  const handleBulkResend = async () => {
    const ids = [...selectedIds]
    if (!confirm(`Επαναποστολή link ΕΡΜΗΣ σε ${ids.length} leads; Θα σταλεί ξανά το υπάρχον link (χωρίς νέα συνεδρία).`)) return
    setBulkBusy(true)
    const tid = toast.loading(`Επαναποστολή ΕΡΜΗΣ για ${ids.length} leads…`)
    try {
      const res = await bulkResendErmis(ids)
      const sk = res.skipped?.length || 0
      toast.success(
        `Εστάλη ξανά σε ${res.sent} leads${sk ? ` · ${sk} παραλείφθηκαν` : ''}`,
        { id: tid, duration: 6000 }
      )
      setSelectedIds(new Set())
      setTimeout(load, 2000)
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Σφάλμα επαναποστολής ΕΡΜΗΣ', { id: tid })
    } finally { setBulkBusy(false) }
  }

  const handleBulkOnboard = async (channel = 'viber') => {
    const ids = [...selectedIds]
    const channelLabel = channel === 'viber' ? 'Viber' : channel === 'email' ? 'Email' : 'Viber & Email'
    const customMsg = prompt(`Προαιρετικό επιπλέον μήνυμα προς τους ${ids.length} leads (αφήστε κενό για παράλειψη):`, '')
    if (customMsg === null) return // cancelled
    if (!confirm(`Αποστολή μέσω ${channelLabel} σε ${ids.length} leads;`)) return
    setOnboardBusy(true)
    const tid = toast.loading(`Αποστολή σε ${ids.length} leads…`)
    try {
      const res = await bulkOnboardLeads({ lead_ids: ids, notification_type: channel, custom_message: customMsg.trim() })
      toast.success(`Link ΑΦΜ εστάλη σε ${res.queued} leads`, { id: tid, duration: 6000 })
      setSelectedIds(new Set())
      setTimeout(load, 2000)
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Σφάλμα αποστολής link', { id: tid })
    } finally { setOnboardBusy(false) }
  }

  const handleBulkStatusChange = async (newStatus) => {
    if (!newStatus) return
    const ids = [...selectedIds]
    if (!confirm(`Αλλαγή status σε "${newStatus}" για ${ids.length} leads;`)) { setBulkStatusTarget(''); return }
    setBulkBusy(true)
    const tid = toast.loading(`Ενημέρωση ${ids.length} leads…`)
    try {
      await Promise.all(ids.map(id => updateLead(id, { status: newStatus })))
      toast.success(`${ids.length} leads → ${newStatus}`, { id: tid })
      setSelectedIds(new Set())
      setBulkStatusTarget('')
      load()
    } catch (e) {
      toast.error('Σφάλμα ενημέρωσης status', { id: tid })
    } finally { setBulkBusy(false) }
  }

  const handleBulkAssign = async (value) => {
    if (!value) return
    const ids = [...selectedIds]
    const agentId = value === 'none' ? null : Number(value)
    const agentName = agentId === null ? 'χωρίς σύμβουλο' : ((options.agents || []).find(a => a.id === agentId)?.name || '')
    if (!confirm(`Ανάθεση ${ids.length} leads σε: ${agentName};`)) { setBulkAgentTarget(''); return }
    setBulkBusy(true)
    const tid = toast.loading(`Ανάθεση ${ids.length} leads…`)
    try {
      const res = await bulkAssignLeads(ids, agentId)
      toast.success(`${res.updated} leads → ${agentName}`, { id: tid })
      setSelectedIds(new Set())
      setBulkAgentTarget('')
      load()
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Σφάλμα ανάθεσης', { id: tid })
    } finally { setBulkBusy(false) }
  }

  const SortTh = ({ col, children, className = '' }) => (
    <th onClick={() => toggleSort(col)} className={`px-2 py-2 text-left font-semibold text-gray-600 cursor-pointer select-none whitespace-nowrap ${className}`}>
      <span className="inline-flex items-center gap-1">{children}{sort.sort === col && (sort.direction === 'asc' ? <ChevronUpIcon className="w-3 h-3" /> : <ChevronDownIcon className="w-3 h-3" />)}</span>
    </th>
  )

  const totalPages = Math.max(1, Math.ceil(data.total / (data.page_size || 50)))
  const counts = options.status_counts || {}
  const COLS = 14

  return (
    <div className="p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Leads</h1>
          <div className="text-sm text-gray-500">{data.total} εγγραφές {options.total ? `(από ${options.total})` : ''}</div>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setShowNew(true)} className="btn-primary text-sm flex items-center gap-1"><PlusIcon className="w-4 h-4" />Νέο Lead</button>
        </div>
      </div>

      {/* Status chips */}
      <div className="flex flex-wrap gap-2 mb-2">
        <button onClick={() => { setPage(1); setHideCancel(h => !h) }}
          className={`flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold border ${hideCancel ? 'bg-gray-800 text-white border-gray-800' : 'bg-white text-gray-500 border-gray-300'}`}
          title="Εναλλαγή εμφάνισης ακυρωμένων">
          {hideCancel ? <EyeSlashIcon className="w-3.5 h-3.5" /> : <EyeIcon className="w-3.5 h-3.5" />}
          Cancelled {hideCancel ? 'κρυφά' : 'ορατά'}
        </button>
        <button onClick={() => setFilter({ status: '' })} className={`px-3 py-1 rounded-full text-xs font-semibold border ${!filters.status ? 'bg-gray-800 text-white border-gray-800' : 'bg-white text-gray-600 border-gray-300'}`}>Όλα ({hideCancel ? Math.max(0, (options.total || 0) - (counts.CANCEL || 0)) : (options.total || 0)})</button>
        {LEAD_STATUSES.map(s => (
          <button key={s} onClick={() => setFilter({ status: filters.status === s ? '' : s })} className={`px-3 py-1 rounded-full text-xs font-semibold border ${filters.status === s ? 'ring-2 ring-offset-1 ring-blue-400 ' : ''}${STATUS_BADGE[s]} border-transparent`}>{s} ({counts[s] || 0})</button>
        ))}
      </div>
      {filters.client_of ? (
        <div className="flex flex-wrap items-center gap-2 mb-3 px-3 py-2 rounded-lg bg-violet-50 border border-violet-200 text-sm text-violet-800">
          <span>👤 Τα leads του πελάτη ({data.total ?? data.items?.length ?? 0}) — ανοιχτή η καρτέλα που αφορά το μήνυμα.</span>
          <Link to={`/inbox?lead=${filters.client_of}`} className="underline text-violet-700">💬 Άνοιγμα συνομιλίας</Link>
          <button onClick={() => { setFilters(f => ({ ...f, client_of: '' })); setSearchParams({}) }} className="ml-auto text-xs border border-violet-300 rounded px-2 py-0.5 hover:bg-violet-100">✕ Όλα τα leads</button>
        </div>
      ) : null}
      {/* Reminder chips */}
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <span className="text-xs text-gray-400">Reminder:</span>
        {REMINDERS.map(r => (
          <button key={r.key} onClick={() => setFilter({ reminder: filters.reminder === r.key ? '' : r.key })} className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border ${filters.reminder === r.key ? 'bg-blue-50 border-blue-400 text-blue-700' : 'bg-white border-gray-300 text-gray-600'}`}>
            <span className={`w-2 h-2 rounded-full ${r.dot}`} />{r.label}
          </button>
        ))}
      </div>
      {/* Priority (score) chips */}
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <span className="text-xs text-gray-400">Προτεραιότητα:</span>
        <button onClick={() => { const on = filters.min_score === 60; setFilter({ min_score: on ? '' : 60 }); if (!on) setSort({ sort: 'score', direction: 'desc' }) }}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border ${filters.min_score === 60 ? 'bg-red-50 border-red-400 text-red-700' : 'bg-white border-gray-300 text-gray-600'}`}>
          🔥 Ζεστά (σκορ ≥ 60)
        </button>
        <button onClick={() => setSort({ sort: 'score', direction: 'desc' })}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border ${sort.sort === 'score' && sort.direction === 'desc' ? 'bg-indigo-50 border-indigo-400 text-indigo-700' : 'bg-white border-gray-300 text-gray-600'}`}>
          Ταξινόμηση κατά σκορ
        </button>
      </div>
      {/* ΕΡΜΗΣ filter chips — admin only */}
      {isAdmin && <div className="flex flex-wrap items-center gap-2 mb-3">
        <span className="text-xs text-gray-400 flex items-center gap-1"><SparklesIcon className="w-3.5 h-3.5" />ΕΡΜΗΣ:</span>
        {(() => {
          const ec = options.ermis_status_counts || {}
          const notSentCount = (ec[''] || 0) + (ec['error'] || 0) + (ec[null] || 0)
          const pendingCount = (ec['starting'] || 0) + (ec['in_progress'] || 0)
          const remindedCount = ec['reminded'] || 0
          const completedCount = (ec['eligible'] || 0) + (ec['ineligible'] || 0)
          return [
            { key: 'not_sent',  label: 'Δεν έχουν σταλεί',       dot: 'bg-gray-400',   count: pendingCount + completedCount > 0 ? null : null },
            { key: 'pending',   label: 'Σε αναμονή',              dot: 'bg-amber-400',  count: pendingCount },
            { key: 'reminded',  label: 'Υπενθύμιση εστάλη',      dot: 'bg-orange-400', count: remindedCount },
            { key: 'completed', label: 'Ολοκληρωμένο',            dot: 'bg-green-500',  count: completedCount },
          ].map(r => (
            <button key={r.key} onClick={() => setFilter({ ermis_filter: filters.ermis_filter === r.key ? '' : r.key })} className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border ${filters.ermis_filter === r.key ? 'bg-indigo-50 border-indigo-400 text-indigo-700' : 'bg-white border-gray-300 text-gray-600'}`}>
              <span className={`w-2 h-2 rounded-full ${r.dot}`} />{r.label}
              {r.count > 0 && <span className="bg-gray-200 text-gray-700 rounded-full px-1.5 py-0 text-[10px] font-semibold ml-0.5">{r.count}</span>}
            </button>
          ))
        })()}
      </div>}
      {/* Filters */}
      <div className="flex flex-wrap gap-2 mb-3">
        <div className="relative">
          <MagnifyingGlassIcon className="w-4 h-4 text-gray-400 absolute left-2.5 top-2.5" />
          <input value={filters.q} onChange={e => setFilter({ q: e.target.value })} placeholder="Αναζήτηση…" className="pl-8 pr-3 py-2 border rounded-lg text-sm" />
        </div>
        <MultiSelect
          value={filters.program}
          onChange={v => setFilter({ program: v, program_title: [] })}
          options={options.programs || []}
          placeholder="Όλα τα προγράμματα"
        />
        <MultiSelect
          value={filters.program_title}
          onChange={v => setFilter({ program_title: v })}
          options={visibleTitles}
          placeholder="Τίτλος προγράμματος (όλα)"
          className="max-w-xs"
        />
        <MultiSelect
          value={filters.consultant}
          onChange={v => setFilter({ consultant: v })}
          options={options.consultants || []}
          placeholder="Σύμβουλος (όλοι)"
        />
        <input type="date" value={filters.date_from} onChange={e => setFilter({ date_from: e.target.value })} className="px-2 py-2 border rounded-lg text-sm" />
        <input type="date" value={filters.date_to} onChange={e => setFilter({ date_to: e.target.value })} className="px-2 py-2 border rounded-lg text-sm" />
      </div>

      {/* Table */}
      <div className="bg-white rounded-xl shadow-sm border overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b">
            <tr>
              <th className="w-8 pl-2">
                <input type="checkbox" checked={allSelected} onChange={toggleSelectAll} className="w-3.5 h-3.5 accent-indigo-600 cursor-pointer" title="Επιλογή όλων" />
              </th>
              <th className="w-8"></th>
              <SortTh col="status">STATUS</SortTh>
              <SortTh col="consultant">ΣΥΜΒΟΥΛΟΣ</SortTh>
              <th className="px-2 py-2 text-left font-semibold text-gray-600">ΤΙΤΛΟΣ ΠΡΟΓΡΑΜΜΑΤΟΣ</th>
              <SortTh col="score">ΣΚΟΡ</SortTh>
              <SortTh col="name">ΕΠΩΝΥΜΙΑ</SortTh>
              <th className="px-2 py-2 text-left font-semibold text-gray-600">ΤΗΛ / EMAIL</th>
              <SortTh col="next_call_date">REMINDER</SortTh>
              <SortTh col="created_at">ΗΜ/ΝΙΑ</SortTh>
              <th className="px-2 py-2 text-left font-semibold text-gray-600">ΤΕΛΕΥΤΑΙΟ ΣΧΟΛΙΟ</th>
              <th className="px-2 py-2 text-left font-semibold text-gray-600">ΕΡΜΗΣ</th>
              <th className="px-2 py-2 text-left font-semibold text-gray-600">ΕΠΙΛΕΞΙΜΟΤΗΤΑ</th>
              <th className="px-2 py-2 text-right font-semibold text-gray-600">Ενέργειες</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={COLS} className="text-center py-10 text-gray-400">Φόρτωση…</td></tr>
            ) : data.items.length === 0 ? (
              <tr><td colSpan={COLS} className="text-center py-10 text-gray-400">Δεν βρέθηκαν leads</td></tr>
            ) : data.items.map(lead => {
              const isOpen = expandedId === lead.id
              const act = lead.last_activity
              const commentPreview = act?.text || lead.last_comment?.content || lead.notes
              return (
                <Fragment key={lead.id}>
                  <tr className={`border-b hover:bg-blue-50/30 align-top ${STATUS_ROW[lead.status] || ''} ${selectedIds.has(lead.id) ? 'ring-1 ring-inset ring-indigo-300 bg-indigo-50/30' : ''}`}>
                    <td className="pl-2 py-1.5">
                      <input type="checkbox" checked={selectedIds.has(lead.id)} onChange={() => toggleSelect(lead.id)} className="w-3.5 h-3.5 accent-indigo-600 cursor-pointer" />
                    </td>
                    <td className="pl-1 py-1.5">
                      <button onClick={() => setExpandedId(isOpen ? null : lead.id)} className="p-1 text-gray-400 hover:text-gray-700">
                        {isOpen ? <ChevronDownIcon className="w-4 h-4" /> : <ChevronRightIcon className="w-4 h-4" />}
                      </button>
                    </td>
                    <td className="px-2 py-1.5">
                      <select value={lead.status} onChange={e => patch(lead, 'status', e.target.value)} className={`text-xs font-semibold rounded-full px-2 py-1 border-0 cursor-pointer ${STATUS_BADGE[lead.status] || 'bg-gray-100'}`}>
                        {LEAD_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
                      </select>
                      {(lead.source || '').toUpperCase().startsWith('LOGISTIS') && lead.accountant_office && (
                        <div className="mt-0.5 max-w-[110px]">
                          <span className="inline-block text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200 rounded px-1.5 py-0.5 leading-tight truncate max-w-full" title={lead.accountant_office}>
                            📋 {lead.accountant_office}
                          </span>
                        </div>
                      )}
                    </td>
                    <td className="px-2 py-1.5 w-32">
                      <select
                        value={lead.assigned_agent_id || ''}
                        onChange={e => patch(lead, 'assigned_agent_id', e.target.value ? Number(e.target.value) : null)}
                        className="w-full text-xs text-gray-700 bg-transparent border border-transparent hover:border-gray-300 focus:border-blue-400 rounded px-1 py-0.5 cursor-pointer focus:bg-white focus:outline-none"
                      >
                        <option value="">{lead.consultant || '— Σύμβουλος —'}</option>
                        {(options.agents || []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </select>
                    </td>
                    <td className="px-2 py-1.5 text-xs text-gray-600">
                      {(() => {
                        // Only show program_title if it passes the same validity check as
                        // the backend: starts with uppercase, no sentence boundary.
                        const pt = lead.program_title && isValidProgramTitle(lead.program_title) ? lead.program_title : null
                        const st = !pt && lead.service_type && categoryFromTitle(lead.service_type) ? lead.service_type : null
                        const display = pt || st
                        return display
                          ? <span className="block">{display}</span>
                          : lead.program
                            ? <span className="font-semibold text-gray-500">{lead.program}</span>
                            : <span className="text-gray-300">—</span>
                      })()}
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      {lead.score != null
                        ? <span title={`Σκορ ${lead.score}/100${lead.score_info ? '\n' + lead.score_info.split(' · ').join('\n') : ''}`} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${lead.score >= 60 ? 'bg-red-100 text-red-700' : lead.score >= 30 ? 'bg-amber-100 text-amber-700' : 'bg-sky-100 text-sky-700'}`}>{lead.score >= 60 ? '🔥' : lead.score >= 30 ? '🙂' : '❄️'} {lead.score}</span>
                        : <span className="text-gray-300">—</span>}
                    </td>
                    <td className="px-2 py-1.5 min-w-[150px]">
                      <div className="flex items-center gap-1.5 flex-wrap"><div className="text-blue-600 hover:underline cursor-pointer font-medium" onClick={() => setExpandedId(isOpen ? null : lead.id)}>{lead.name || '—'}</div>{inbox.unread_by_lead?.[String(lead.id)] > 0 && <Link to={`/inbox?lead=${lead.id}`} title="Νέα μηνύματα — άνοιγμα" className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-violet-600 text-white text-[10px] font-bold animate-pulse">💬 {inbox.unread_by_lead[String(lead.id)]}</Link>}</div>
                      {lead.afm && <div className="flex items-center gap-1 text-[11px] text-gray-400">ΑΦΜ {lead.afm}<CopyBtn value={lead.afm} label="Αντιγραφή ΑΦΜ" /></div>}
                    </td>
                    <td className="px-2 py-1.5 min-w-[160px]">
                      {lead.phone && <div className="flex items-center gap-1"><a href={`tel:${lead.phone}`} className="flex items-center gap-1 text-gray-700 hover:text-blue-600"><PhoneIcon className="w-3.5 h-3.5 text-gray-400" />{lead.phone}</a><CopyBtn value={lead.phone} label="Αντιγραφή τηλεφώνου" /></div>}
                      {lead.email && <div className="flex items-center gap-1"><a href={gmailUrl(lead.email)} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-gray-500 text-xs hover:text-blue-600 truncate max-w-[160px]"><EnvelopeIcon className="w-3.5 h-3.5 text-gray-400" />{lead.email}</a><CopyBtn value={lead.email} label="Αντιγραφή email" /></div>}
                      {!lead.phone && !lead.email && <span className="text-gray-300">—</span>}
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      <input type="date" value={lead.next_call_date || ''} onChange={e => patch(lead, 'next_call_date', e.target.value || null)} className={`text-xs rounded px-1.5 py-1 border ${nextCallClass(lead.next_call_date)}`} />
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap text-gray-500 text-xs">{fmtDate(lead.created_at)}</td>
                    <td className="px-2 py-1.5 min-w-[200px] max-w-[320px]">
                      {commentPreview ? (
                        <div className={`text-xs break-words leading-relaxed line-clamp-4 ${act?.unread ? 'text-gray-900 font-semibold' : 'text-gray-600'}`}>
                          {act && (
                            <span className="mr-1 select-none" title={act.kind === 'comment' ? 'Σχόλιο' : `${act.kind === 'viber' ? 'Viber' : 'Email'} ${act.direction === 'in' ? 'εισερχόμενο' : 'εξερχόμενο'}`}>
                              {act.kind === 'comment' ? '📝' : act.kind === 'viber' ? '💜' : '✉️'}{act.kind !== 'comment' ? (act.direction === 'in' ? '←' : '→') : ''}
                            </span>
                          )}
                          {stripMarkup(commentPreview)}
                        </div>
                      ) : <span className="text-gray-300 text-xs">—</span>}
                    </td>
                    <td className="px-2 py-1.5">
                      {lead.ermis_status ? <span className={`text-xs font-semibold rounded-full px-2 py-0.5 ${ERMIS_BADGE[lead.ermis_status] || 'bg-gray-100'}`} title={lead.ermis_status === 'error' ? (lead.ermis_error || 'Σφάλμα') : ''}>{lead.ermis_status}</span> : <span className="text-gray-300 text-xs">—</span>}
                    </td>
                    <td className="px-2 py-1.5 max-w-[220px]">{eligibilityCell(lead)}</td>
                    <td className="px-2 py-1.5">
                      <div className="flex items-center justify-end gap-1">
                        <button title="Μήνυμα" onClick={() => setSendLead(lead)} className="p-1.5 rounded hover:bg-blue-100 text-blue-600"><ChatBubbleLeftRightIcon className="w-4 h-4" /></button>
                        <button title="Διαγραφή" onClick={() => handleDelete(lead)} className="p-1.5 rounded hover:bg-red-100 text-red-500"><TrashIcon className="w-4 h-4" /></button>
                      </div>
                    </td>
                  </tr>
                  {isOpen && <ExpandedRow lead={lead} colSpan={COLS} onChanged={load} onConvert={handleConvert} onErmis={handleErmis} onSend={setSendLead} programTitles={options.program_titles || []} autoOpenComms={!!openParam && Number(openParam) === lead.id} />}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      <div className="flex items-center justify-between mt-3 text-sm text-gray-600">
        <div>Σελίδα {data.page} / {totalPages}</div>
        <div className="flex items-center gap-2">
          <button disabled={page <= 1} onClick={() => setPage(p => p - 1)} className="btn-secondary text-sm disabled:opacity-40">Προηγ.</button>
          <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)} className="btn-secondary text-sm disabled:opacity-40">Επόμ.</button>
        </div>
      </div>

      {showNew && <NewLeadModal options={options} onClose={() => setShowNew(false)} onCreated={() => { load(); loadOptions() }} />}
      {sendLead && <SendModal lead={sendLead} onClose={() => setSendLead(null)} />}
      {showBulkSend && (
        <BulkSendModal
          leads={data.items.filter(l => selectedIds.has(l.id))}
          onClose={() => setShowBulkSend(false)}
          onSend={async (payload) => {
            const res = await bulkSendLeadMessage({ lead_ids: [...selectedIds], ...payload })
            setSelectedIds(new Set())
            setShowBulkSend(false)
            return res
          }}
        />
      )}

      {/* Floating bulk action bar */}
      {selectedIds.size > 0 && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 flex flex-wrap justify-center max-w-[96vw] items-center gap-3 bg-gray-900 text-white px-5 py-3 rounded-2xl shadow-2xl border border-gray-700">
          <span className="text-sm font-semibold">{selectedIds.size} επιλεγμένα leads</span>
          <button
            onClick={() => setShowBulkSend(true)}
            className="flex items-center gap-2 bg-blue-500 hover:bg-blue-400 text-white text-sm font-semibold px-4 py-1.5 rounded-xl transition-colors"
          >
            <ChatBubbleLeftRightIcon className="w-4 h-4" />
            Μαζικό Μήνυμα ({selectedIds.size})
          </button>
          <button
            onClick={handleBulkErmis}
            disabled={bulkBusy}
            className="flex items-center gap-2 bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white text-sm font-semibold px-4 py-1.5 rounded-xl transition-colors"
          >
            <SparklesIcon className="w-4 h-4" />
            {bulkBusy ? 'Αποστολή…' : `Έναρξη ΕΡΜΗΣ (${selectedIds.size})`}
          </button>
          <button
            onClick={handleBulkResend}
            disabled={bulkBusy}
            className="flex items-center gap-2 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-white text-sm font-semibold px-4 py-1.5 rounded-xl transition-colors"
          >
            ↺ {bulkBusy ? 'Αποστολή…' : `Επαναποστολή ΕΡΜΗΣ (${selectedIds.size})`}
          </button>
          <button
            onClick={() => handleBulkOnboard('both')}
            disabled={onboardBusy || bulkBusy}
            className="flex items-center gap-2 bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-white text-sm font-semibold px-4 py-1.5 rounded-xl transition-colors"
          >
            🔗 {onboardBusy ? 'Αποστολή…' : `Link ΑΦΜ (${selectedIds.size})`}
          </button>
          <div className="flex items-center gap-1.5">
            <select
              value={bulkStatusTarget}
              onChange={e => { setBulkStatusTarget(e.target.value); handleBulkStatusChange(e.target.value) }}
              disabled={bulkBusy}
              className="text-sm bg-gray-700 text-white border border-gray-500 rounded-xl px-3 py-1.5 cursor-pointer disabled:opacity-50 focus:outline-none"
            >
              <option value="">Αλλαγή Status…</option>
              {LEAD_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div className="flex items-center gap-1.5">
            <select
              value={bulkAgentTarget}
              onChange={e => { setBulkAgentTarget(e.target.value); handleBulkAssign(e.target.value) }}
              disabled={bulkBusy}
              className="text-sm bg-gray-700 text-white border border-gray-500 rounded-xl px-3 py-1.5 cursor-pointer disabled:opacity-50 focus:outline-none"
            >
              <option value="">Αλλαγή Συμβούλου…</option>
              {(options.agents || []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
              <option value="none">— Χωρίς σύμβουλο —</option>
            </select>
          </div>
          <button onClick={() => setSelectedIds(new Set())} className="text-gray-400 hover:text-white text-sm px-2 py-1 rounded-lg">
            ✕ Αποεπιλογή
          </button>
        </div>
      )}
    </div>
  )
}
