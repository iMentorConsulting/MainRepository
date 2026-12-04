import { useCallback, useEffect, useState } from 'react'
import { toast } from 'react-hot-toast'
import * as api from '../api'

const MATCH_LABEL = { case: 'Υπόθεση', lead: 'Lead', none: 'Άγνωστος' }
const fmt = (ts) => { try { return new Date(ts).toLocaleString('el-GR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) } catch { return '' } }

// Setup of the softphone pop-up script: personal key, download, test box, recent calls.
export default function Calls({ currentEmployee }) {
  const [info, setInfo] = useState(null)
  const [show, setShow] = useState(false)
  const [number, setNumber] = useState('')
  const [result, setResult] = useState(null)
  const [recent, setRecent] = useState([])

  const loadRecent = useCallback(() => api.getRecentCalls().then(r => setRecent(r.data)).catch(() => {}), [])
  useEffect(() => {
    api.getCallKey().then(r => setInfo(r.data)).catch(() => toast.error('Αποτυχία φόρτωσης κλειδιού'))
    loadRecent()
    const id = setInterval(loadRecent, 15_000)
    return () => clearInterval(id)
  }, [loadRecent])

  const copy = async (text, label) => {
    try { await navigator.clipboard.writeText(text); toast.success(`${label} αντιγράφηκε`) }
    catch { toast.error('Αδυναμία αντιγραφής') }
  }
  const regenerate = async () => {
    if (!window.confirm('Το παλιό κλειδί θα σταματήσει να δουλεύει. Θα χρειαστεί να βάλεις το νέο στο script. Συνέχεια;')) return
    const r = await api.regenerateCallKey()
    setInfo(r.data); setShow(true)
    toast.success('Νέο κλειδί')
  }
  const test = async (e) => {
    e.preventDefault()
    try { setResult((await api.lookupCallNumber(number)).data) } catch { toast.error('Σφάλμα αναζήτησης') }
  }

  return (
    <div className="p-6 max-w-4xl space-y-6">
      <div>
        <h1 className="text-xl font-bold text-gray-800">📞 Αναγνώριση εισερχόμενης κλήσης</h1>
        <p className="text-sm text-gray-500 mt-1">
          Όταν χτυπά το PhonerLite, εμφανίζεται άμεσα παράθυρο με το ποιος καλεί και κουμπιά που ανοίγουν την υπόθεση ή το lead.
        </p>
      </div>

      <section className="bg-white rounded-xl border border-gray-100 shadow-sm p-5 space-y-3">
        <h2 className="font-semibold text-gray-800">1. Ρύθμιση στον υπολογιστή σου</h2>
        <ol className="text-sm text-gray-600 list-decimal pl-5 space-y-1">
          <li>Εγκατάστησε το <b>AutoHotkey v1.1</b> (όχι v2).</li>
          <li><a className="text-blue-600 underline" href="/incoming_call_monitor.ahk" download>Κατέβασε το script</a> και άνοιξέ το με Notepad.</li>
          <li>Στις πρώτες γραμμές βάλε τις τιμές από κάτω (το <code>CM_KEY</code> είναι το προσωπικό σου κλειδί).</li>
          <li>Διπλό κλικ στο script. Για αυτόματη εκκίνηση βάλε συντόμευση στο <code>shell:startup</code>.</li>
          <li>Δοκίμασε καλώντας το PhonerLite από άλλο τηλέφωνο.</li>
        </ol>
        {info && (
          <div className="bg-gray-50 rounded-lg p-3 font-mono text-xs space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="flex-1 break-all">CM_BASE := "{info.base}"</span>
              <button onClick={() => copy(info.base, 'Η διεύθυνση')} className="text-blue-600 hover:underline shrink-0">αντιγραφή</button>
            </div>
            <div>CM_API  := "{info.path}"</div>
            <div className="flex items-center gap-2">
              <span className="flex-1 break-all">CM_KEY  := "{show ? info.key : '•'.repeat(24)}"</span>
              <button onClick={() => setShow(s => !s)} className="text-blue-600 hover:underline shrink-0">{show ? 'απόκρυψη' : 'εμφάνιση'}</button>
              <button onClick={() => copy(info.key, 'Το κλειδί')} className="text-blue-600 hover:underline shrink-0">αντιγραφή</button>
            </div>
          </div>
        )}
        <div className="flex items-center gap-3 text-xs text-gray-400">
          <span>Το κλειδί είναι προσωπικό — μην το μοιράζεσαι. Είσαι συνδεδεμένος ως {currentEmployee}.</span>
          <button onClick={regenerate} className="ml-auto text-red-600 hover:underline">Δημιουργία νέου κλειδιού</button>
        </div>
      </section>

      <section className="bg-white rounded-xl border border-gray-100 shadow-sm p-5">
        <h2 className="font-semibold text-gray-800 mb-2">2. Δοκιμή αριθμού</h2>
        <form onSubmit={test} className="flex gap-2">
          <input value={number} onChange={e => setNumber(e.target.value)} placeholder="π.χ. 6952101541"
            className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <button className="px-4 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700">Αναζήτηση</button>
        </form>
        {result && (
          <div className="mt-3 space-y-1.5">
            {[...result.cases, ...result.leads].length === 0 && <div className="text-sm text-gray-500">Δεν βρέθηκε υπόθεση ή lead.</div>}
            {[...result.cases, ...result.leads].map(it => (
              <a key={`${it.type}${it.id}`} href={it.url} className="flex items-center gap-2 text-sm border border-gray-100 rounded-lg px-3 py-1.5 hover:bg-blue-50">
                <span className={`text-[10px] font-bold uppercase rounded px-1.5 py-0.5 ${it.type === 'case' ? 'bg-green-100 text-green-700' : 'bg-purple-100 text-purple-700'}`}>{MATCH_LABEL[it.type]}</span>
                <b className="text-gray-800">{it.name || '—'}</b>
                <span className="text-gray-500">{[it.program, it.status, it.agent].filter(Boolean).join(' · ')}</span>
              </a>
            ))}
          </div>
        )}
      </section>

      <section className="bg-white rounded-xl border border-gray-100 shadow-sm p-5">
        <h2 className="font-semibold text-gray-800 mb-2">Πρόσφατες κλήσεις {currentEmployee === 'HARIS' ? '(όλων)' : ''}</h2>
        {recent.length === 0
          ? <div className="text-sm text-gray-400">Καμία ακόμα.</div>
          : (
            <table className="w-full text-sm">
              <tbody>
                {recent.map(r => (
                  <tr key={r.id} className="border-t border-gray-50">
                    <td className="py-1.5 text-gray-400 w-40">{fmt(r.at)}</td>
                    <td className="py-1.5 font-mono">{r.number}</td>
                    <td className="py-1.5 text-gray-500">{r.employee}</td>
                    <td className="py-1.5">{MATCH_LABEL[r.matched] || r.matched}</td>
                    <td className="py-1.5 text-right">
                      {r.lead_id && <a className="text-blue-600 hover:underline" href={`/leads?client=${r.lead_id}&open=${r.lead_id}&section=communication`}>Lead</a>}
                      {r.case_id && <a className="text-green-700 hover:underline ml-3" href={`/cases/${r.case_id}`}>Υπόθεση</a>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </section>
    </div>
  )
}
