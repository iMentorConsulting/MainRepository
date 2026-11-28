'use client'
import { useEffect, useState } from 'react'
import { X, MessageSquare, Flag } from 'lucide-react'
import { estimateCostEur } from '@/lib/ermis-cost'

interface ErmisTranscriptModalProps {
  businessId: string
  programId: string
  onClose: () => void
}

// Splits "**bold**" segments out of Ερμής's replies into <strong> elements —
// the model is instructed to use this markup for emphasis (numbers, ΚΑΔ, verdicts).
function renderWithBold(text: string) {
  const parts = text.split(/\*\*(.+?)\*\*/g)
  return parts.map((part, i) => (i % 2 === 1 ? <strong key={i}>{part}</strong> : part))
}

export function ErmisTranscriptModal({ businessId, programId, onClose }: ErmisTranscriptModalProps) {
  const [chatLog, setChatLog] = useState<{ role: string; text: string; flagged?: { note?: string } }[]>([])
  const [tokenUsage, setTokenUsage] = useState(0)
  const [tokenUsageInput, setTokenUsageInput] = useState(0)
  const [tokenUsageOutput, setTokenUsageOutput] = useState(0)
  const [contextSummary, setContextSummary] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [showContext, setShowContext] = useState(false)

  useEffect(() => {
    fetch(`/api/ermis-chat?businessId=${businessId}&programId=${programId}`)
      .then(r => r.json())
      .then(d => {
        setChatLog(d.chatLog || [])
        setTokenUsage(d.tokenUsage || 0)
        setTokenUsageInput(d.tokenUsageInput || 0)
        setTokenUsageOutput(d.tokenUsageOutput || 0)
        setContextSummary(d.contextSummary || null)
      })
      .finally(() => setLoading(false))
  }, [businessId, programId])

  async function toggleFlag(i: number) {
    const m = chatLog[i]
    const wasFlagged = Boolean(m.flagged)
    let note = ''
    if (!wasFlagged) {
      const input = window.prompt('Τι ήταν λάθος / ποια είναι η σωστή απάντηση; (προαιρετικό)', '')
      if (input === null) return
      note = input
    }
    const res = await fetch('/api/ermis-chat', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ businessId, programId, index: i, flagged: !wasFlagged, note }),
    })
    if (res.ok) {
      setChatLog(prev => prev.map((x, j) => (j === i ? { ...x, flagged: wasFlagged ? undefined : { note } } : x)))
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[85vh] flex flex-col">
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-100 flex-shrink-0">
          <div className="flex items-center gap-2">
            <MessageSquare size={18} className="text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">Συζήτηση με τον Ερμή</h2>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 transition-colors">
            <X size={20} />
          </button>
        </div>

        <div className="px-6 py-5 overflow-y-auto flex-1 space-y-2">
          {loading ? (
            <p className="text-sm text-slate-400">Φόρτωση...</p>
          ) : chatLog.length === 0 ? (
            <p className="text-sm text-slate-400">Δεν υπάρχει ακόμη συζήτηση για αυτό το match.</p>
          ) : (
            chatLog.map((m, i) => (
              <div
                key={i}
                className={
                  m.role === 'user'
                    ? 'self-end bg-indigo-600 text-white rounded-2xl rounded-br-sm px-4 py-2 text-sm max-w-[85%] ml-auto'
                    : 'self-start bg-slate-100 text-slate-700 rounded-2xl rounded-bl-sm px-4 py-2 text-sm max-w-[85%] whitespace-pre-wrap'
                }
              >
                {m.role === 'assistant' ? renderWithBold(m.text) : m.text}
                {m.role === 'assistant' && (
                  <button
                    onClick={() => toggleFlag(i)}
                    title={m.flagged ? 'Αφαίρεση σήμανσης' : 'Λάθος απάντηση'}
                    className={`ml-2 inline-flex align-middle ${m.flagged ? 'text-red-500' : 'text-slate-300 hover:text-red-400'}`}
                  >
                    <Flag size={12} />
                  </button>
                )}
                {m.flagged?.note && <div className="mt-1 text-xs text-red-500">Σημείωση: {m.flagged.note}</div>}
              </div>
            ))
          )}
        </div>

        {(contextSummary || tokenUsage > 0) && (
          <div className="px-6 pb-4 pt-2 border-t border-slate-100 flex-shrink-0 space-y-2">
            {contextSummary && (
              <div>
                <button
                  onClick={() => setShowContext(v => !v)}
                  className="text-xs text-indigo-500 hover:text-indigo-700 font-medium"
                >
                  {showContext ? '▲ Κρύψε' : '▼ Δες'} στοιχεία CM που στάλθηκαν στον Ερμή
                </button>
                {showContext && (
                  <pre className="mt-1.5 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 whitespace-pre-wrap font-mono leading-relaxed">
                    {contextSummary}
                  </pre>
                )}
              </div>
            )}
            {tokenUsage > 0 && (
              <p className="text-xs text-slate-400">
                Tokens χρησιμοποιημένα σε αυτή τη συζήτηση: {tokenUsage.toLocaleString('el-GR')} · Κόστος (περίπου): {estimateCostEur(tokenUsage, tokenUsageInput, tokenUsageOutput)}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
