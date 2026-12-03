import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import { getCallKey, regenerateCallKey, lookupCallNumber, getRecentCalls } from '../api'

const fmt = (iso) => { try { return new Date(iso).toLocaleString('el-GR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return '' } }

export default function CallsPage() {
  const [key, setKey] = useState(null)
  const [show, setShow] = useState(false)
  const [num, setNum] = useState('')
  const [res, setRes] = useState(null)
  const [recent, setRecent] = useState([])

  const load = useCallback(async () => {
    try { setKey(await getCallKey()) } catch { /* ignore */ }
    try { setRecent(await getRecentCalls()) } catch { /* ignore */ }
  }, [])
  useEffect(() => { load() }, [load])

  const copy = (t) => { navigator.clipboard?.writeText(t); toast.success('Αντιγράφηκε') }
  const regen = async () => {
    if (!confirm('Νέο κλειδί; Το παλιό θα σταματήσει να δουλεύει και θα πρέπει να ενημερωθεί το script στον υπολογιστή σας.')) return
    setKey(await regenerateCallKey()); setShow(true)
  }
  const test = async () => {
    try { setRes(await lookupCallNumber(num)) } catch { toast.error('Σφάλμα') }
  }
  const Row = ({ it }) => (
    <div className="flex items-center gap-2 border rounded-lg px-3 py-2 text-sm">
      <span>{it.type === 'case' ? '📁 Υπόθεση' : '👤 Lead'}</span>
      <b>{it.name}</b>
      <span className="text-gray-500 text-xs">{it.program} · {it.status}{it.agent ? ` · ${it.agent}` : ''}</span>
      <Link to={it.type === 'case' ? `/cases/${it.id}` : `/leads?open=${it.id}`} className="ml-auto px-3 py-1 rounded bg-blue-600 text-white text-xs font-semibold">Άνοιγμα</Link>
    </div>
  )

  return (
    <div className="max-w-3xl mx-auto p-4 md:p-6 space-y-5">
      <h1 className="text-xl font-bold text-gray-900">Κλήσεις</h1>

      <div className="bg-white border rounded-xl p-4">
        <div className="font-semibold mb-1">Το προσωπικό σας κλειδί</div>
        <p className="text-xs text-gray-500 mb-2">Χρησιμοποιείται από το script στον υπολογιστή σας (PhonerLite) για να αναγνωρίζει τους πελάτες που σας καλούν. Μην το μοιράζεστε.</p>
        {key && (
          <div className="space-y-2 text-xs">
            <div className="flex items-center gap-2"><span className="w-20 text-gray-500">Διεύθυνση</span><code className="bg-gray-100 px-2 py-1 rounded break-all">{key.endpoint}</code><button onClick={() => copy(key.endpoint)} className="text-blue-600">Αντιγραφή</button></div>
            <div className="flex items-center gap-2"><span className="w-20 text-gray-500">Κλειδί</span><code className="bg-gray-100 px-2 py-1 rounded break-all">{show ? key.key : '••••••••••••••••••••••••'}</code>
              <button onClick={() => setShow(s => !s)} className="text-blue-600">{show ? 'Απόκρυψη' : 'Εμφάνιση'}</button>
              <button onClick={() => copy(key.key)} className="text-blue-600">Αντιγραφή</button>
              <button onClick={regen} className="text-red-600 ml-auto">Νέο κλειδί</button></div>
          </div>
        )}
      </div>

      <div className="bg-white border rounded-xl p-4">
        <div className="font-semibold mb-1">Δοκιμή αναγνώρισης</div>
        <p className="text-xs text-gray-500 mb-2">Γράψτε έναν αριθμό για να δείτε τι θα έβλεπε το παράθυρο κλήσης. Υπόθεση (πληρωμένος πελάτης) έχει πάντα προτεραιότητα· lead σε DEAL δεν εμφανίζεται όταν υπάρχει υπόθεση.</p>
        <div className="flex gap-2 mb-3">
          <input className="border rounded-lg px-3 py-1.5 text-sm w-56" placeholder="π.χ. 6944123456" value={num} onChange={e => setNum(e.target.value)} onKeyDown={e => e.key === 'Enter' && test()} />
          <button onClick={test} className="px-4 py-1.5 rounded-lg bg-violet-600 text-white text-sm font-semibold">Αναζήτηση</button>
        </div>
        {res && (
          <div className="space-y-2">
            {res.cases.map(c => <Row key={'c' + c.id} it={c} />)}
            {res.leads.map(l => <Row key={'l' + l.id} it={l} />)}
            {!res.cases.length && !res.leads.length && <div className="text-sm text-gray-500">Άγνωστος αριθμός — δεν βρέθηκε υπόθεση ή lead.</div>}
          </div>
        )}
      </div>

      <div className="bg-white border rounded-xl p-4">
        <div className="font-semibold mb-2">Πρόσφατες κλήσεις</div>
        {recent.length === 0 ? <div className="text-sm text-gray-400">Δεν έχουν καταγραφεί κλήσεις ακόμα.</div> : (
          <table className="w-full text-xs"><tbody>
            {recent.map(r => (
              <tr key={r.id} className="border-t">
                <td className="py-1">{fmt(r.at)}</td><td>{r.number}</td>
                <td>{r.matched === 'case' ? '📁 υπόθεση' : r.matched === 'lead' ? '👤 lead' : '❔ άγνωστος'}</td>
                <td className="text-right">{r.case_id ? <Link className="text-blue-600" to={`/cases/${r.case_id}`}>Άνοιγμα</Link> : r.lead_id ? <Link className="text-blue-600" to={`/leads?open=${r.lead_id}`}>Άνοιγμα</Link> : ''}</td>
              </tr>))}
          </tbody></table>
        )}
      </div>
    </div>
  )
}
