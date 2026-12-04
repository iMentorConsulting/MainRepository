'use client'
import { useEffect, useState } from 'react'
import { FileText, Send } from 'lucide-react'

export interface LeaderDoc {
  id: string; service: string; programId: string | null; programSelection: string | null
  fileName: string; sizeBytes: number; receivedAt: string
  lastSentAt: string | null; lastSentTo: string | null; webhookStatus: string | null
}

// LEADER preliminary-evaluation PDFs pushed from the Google Sheet for this ΑΦΜ.
export function LeaderEvaluationsCard({ businessId, reloadKey, highlightId, onSend }: {
  businessId: string
  reloadKey?: number
  highlightId?: string | null
  onSend: (doc: LeaderDoc) => void
}) {
  const [docs, setDocs] = useState<LeaderDoc[]>([])
  useEffect(() => {
    fetch(`/api/businesses/${businessId}/leader-evaluations`)
      .then(r => r.json())
      .then(d => setDocs(Array.isArray(d.documents) ? d.documents : []))
      .catch(() => {})
  }, [businessId, reloadKey])

  if (docs.length === 0) return null
  return (
    <div className="bg-white rounded-xl border border-indigo-200 p-4 mb-6">
      <h3 className="text-sm font-semibold text-gray-900 mb-3 flex items-center gap-2"><FileText size={16} className="text-indigo-500" /> Αναλύσεις LEADER (από Google Sheet)</h3>
      <div className="space-y-2">
        {docs.map(d => (
          <div key={d.id} className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${d.id === highlightId ? 'border-indigo-400 bg-indigo-50' : 'border-gray-200'}`}>
            <div className="min-w-0">
              <p className="text-sm font-medium text-gray-900">{d.service}</p>
              {d.programSelection && <p className="text-xs text-gray-600">{d.programSelection}</p>}
              <p className="text-xs text-gray-500">
                <a href={`/api/leader-evaluations/${d.id}/pdf`} target="_blank" rel="noreferrer" className="text-indigo-600 hover:underline">{d.fileName}</a>
                {' · '}{new Date(d.receivedAt).toLocaleString('el-GR')}
                {d.lastSentAt && <> · ✉️ εστάλη {new Date(d.lastSentAt).toLocaleString('el-GR')} ({d.lastSentTo})</>}
                {d.webhookStatus && d.webhookStatus !== 'ok' && <span className="text-amber-600"> · Sheet: {d.webhookStatus}</span>}
              </p>
            </div>
            <button onClick={() => onSend(d)} className="flex items-center gap-1.5 text-sm bg-indigo-600 text-white rounded-lg px-3 py-1.5 hover:bg-indigo-700">
              <Send size={14} /> {d.lastSentAt ? 'Νέα αποστολή' : 'Ενημέρωση & Επόμενα Βήματα'}
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
