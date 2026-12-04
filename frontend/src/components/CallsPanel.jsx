import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import { getCallsForLead, getCallsForCase, updateCallEvent, addManualCall, updateLead } from '../api'

const OUTCOMES = [
  ['interested', 'Ενδιαφέρεται', 'bg-green-100 text-green-800 border-green-300'],
  ['docs', 'Θα στείλει έγγραφα', 'bg-blue-100 text-blue-800 border-blue-300'],
  ['meeting', 'Ραντεβού', 'bg-violet-100 text-violet-800 border-violet-300'],
  ['thinking', 'Θα το σκεφτεί', 'bg-yellow-100 text-yellow-800 border-yellow-300'],
  ['no_answer', 'Δεν απάντησε', 'bg-gray-100 text-gray-700 border-gray-300'],
  ['not_interested', 'Δεν ενδιαφέρεται', 'bg-red-100 text-red-700 border-red-300'],
]
const LEAD_STATUSES = ['NEW LEAD', 'WORKED', 'CALL', 'HOT', 'ACTIVE', 'DEAL', 'CANCEL']
const fmt = (iso) => { try { return new Date(iso).toLocaleString('el-GR', { weekday: 'short', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return '' } }
const dur = (s) => (s || s === 0) ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : null

function CallCard({ c, leadMode, leadId, leadStatus, onSaved, onStatus }) {
  const [note, setNote] = useState(c.note || '')
  const [open, setOpen] = useState(!c.note)
  useEffect(() => { setNote(c.note || '') }, [c.note])

  const save = async (patch) => {
    try { await updateCallEvent(c.id, patch); onSaved() } catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα αποθήκευσης') }
  }
  const out = OUTCOMES.find(o => o[0] === c.outcome)
  return (
    <div className="border rounded-lg p-3 bg-white">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-base">{c.direction === 'out' ? '📤' : '📥'}</span>
        <b>{c.direction === 'out' ? 'Εξερχόμενη' : 'Εισερχόμενη'}</b>
        <span className="text-gray-500">{fmt(c.at)}</span>
        <span className="text-gray-400">{c.number}</span>
        {c.ring_users?.length > 1
          ? <span className="text-gray-500" title={c.ring_users.join(', ')}>· χτύπησε σε {c.ring_users.length} συμβούλους ({c.ring_users.join(', ')})</span>
          : c.handled_by && <span className="text-gray-500">· {c.handled_by}</span>}
        {dur(c.duration_sec) && <span className="text-gray-500">· {dur(c.duration_sec)}</span>}
        {c.answered === false && <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700">Αναπάντητη</span>}
        {c.source === 'manual' && <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">χειροκίνητη</span>}
        {out && <span className={`ml-auto px-2 py-0.5 rounded border ${out[2]}`}>{out[1]}</span>}
      </div>

      {!open && c.note && (
        <div className="mt-2 text-sm text-gray-800 whitespace-pre-wrap cursor-pointer" onClick={() => setOpen(true)} title="Επεξεργασία">
          {c.note}
          <div className="text-[10px] text-gray-400 mt-1">✎ {c.noted_by}{c.noted_at ? ` · ${fmt(c.noted_at)}` : ''}</div>
        </div>
      )}

      {open && (
        <div className="mt-2 space-y-2">
          <textarea rows={2} className="w-full border rounded-lg px-3 py-2 text-sm" placeholder="Σημείωση κλήσης…"
            value={note} onChange={e => setNote(e.target.value)}
            onBlur={() => { if (note !== (c.note || '')) save({ note }) }} />
          <div className="flex flex-wrap gap-1">
            {OUTCOMES.map(([k, label, cls]) => (
              <button key={k} type="button" onClick={() => save({ outcome: c.outcome === k ? '' : k })}
                className={`text-[11px] px-2 py-0.5 rounded-full border ${c.outcome === k ? cls + ' font-semibold' : 'bg-white text-gray-500 border-gray-200 hover:bg-gray-50'}`}>{label}</button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-gray-600">
            {leadMode && (
              <label>Επόμενη κλήση: <input type="date" className="border rounded px-2 py-1" value={c.next_action_date || ''}
                onChange={e => save({ next_action_date: e.target.value })} /></label>
            )}
            {leadMode && leadId && (
              <label>Αλλαγή status lead: <select className="border rounded px-2 py-1" value="" onChange={e => e.target.value && onStatus(e.target.value)}>
                <option value="">— καμία —</option>
                {LEAD_STATUSES.filter(s => s !== leadStatus).map(s => <option key={s} value={s}>{s}</option>)}
              </select></label>
            )}
            {c.note && <button type="button" onClick={() => setOpen(false)} className="ml-auto text-blue-600">Κλείσιμο</button>}
          </div>
        </div>
      )}
    </div>
  )
}

export default function CallsPanel({ leadId, caseId, leadStatus, onLeadChanged, compact = false }) {
  const [calls, setCalls] = useState(null)
  const [expanded, setExpanded] = useState(!compact)
  const leadMode = !!leadId

  const load = useCallback(async () => {
    try { const d = leadId ? await getCallsForLead(leadId) : await getCallsForCase(caseId); setCalls(d.calls) }
    catch { setCalls([]) }
  }, [leadId, caseId])
  useEffect(() => { load() }, [load])

  const addManual = async (direction) => {
    try { await addManualCall({ lead_id: leadId || null, case_id: caseId || null, direction }); load(); setExpanded(true) }
    catch (e) { toast.error(e.response?.data?.detail || 'Σφάλμα') }
  }
  const changeStatus = async (s) => {
    try { await updateLead(leadId, { status: s }); toast.success(`Status → ${s}`); onLeadChanged?.() } catch { toast.error('Σφάλμα') }
  }

  const n = calls?.length || 0
  const noNote = (calls || []).filter(c => !(c.note || '').trim()).length
  const last = calls?.[0]

  return (
    <div className="mb-3 border border-emerald-100 rounded-lg bg-emerald-50/30 p-3">
      <div className="flex items-center gap-2 flex-wrap">
        <button type="button" onClick={() => setExpanded(e => !e)} className="text-sm font-semibold text-emerald-800">
          {expanded ? '▾' : '▸'} 📞 Κλήσεις {calls ? `(${n})` : ''}
        </button>
        {calls && n > 0 && <span className="text-[11px] text-gray-500">τελευταία {fmt(last.at)}{noNote ? ` · ${noNote} χωρίς σημείωση` : ''}</span>}
        <div className="ml-auto flex gap-2 text-xs">
          <button type="button" onClick={() => addManual('in')} className="px-2 py-1 rounded border bg-white hover:bg-gray-50">+ Εισερχόμενη</button>
          <button type="button" onClick={() => addManual('out')} className="px-2 py-1 rounded border bg-white hover:bg-gray-50">+ Εξερχόμενη</button>
        </div>
      </div>
      {expanded && (
        <div className="mt-3 space-y-2">
          {calls === null && <div className="text-xs text-gray-400">Φόρτωση…</div>}
          {calls && n === 0 && <div className="text-xs text-gray-400">Δεν υπάρχουν καταγεγραμμένες κλήσεις. Οι κλήσεις που σας παίρνουν καταγράφονται αυτόματα· για άλλες (π.χ. από κινητό) πατήστε «+ Εισερχόμενη/Εξερχόμενη».</div>}
          {(calls || []).map(c => (
            <CallCard key={c.id} c={c} leadMode={leadMode} leadId={leadId} leadStatus={leadStatus}
              onSaved={load} onStatus={changeStatus} />
          ))}
        </div>
      )}
    </div>
  )
}
