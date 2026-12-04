import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { getInboxSummary } from '../api'
import { setInboxSummary } from '../inboxStore'

const POLL_MS = 12000
const BASE_TITLE = typeof document !== 'undefined' ? document.title : 'Case Management'

function beep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext
    const ctx = new Ctx()
    const o = ctx.createOscillator(); const g = ctx.createGain()
    o.type = 'sine'; o.frequency.value = 880
    g.gain.setValueAtTime(0.0001, ctx.currentTime)
    g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02)
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35)
    o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.4)
  } catch { /* sound is optional */ }
}

export default function InboxNotifier() {
  const navigate = useNavigate()
  const seen = useRef(new Set())
  const first = useRef(true)

  useEffect(() => {
    let stop = false
    const tick = async () => {
      try {
        const s = await getInboxSummary()
        if (stop) return
        setInboxSummary(s)
        document.title = s.unread_total > 0 ? `(${s.unread_total}) ${BASE_TITLE}` : BASE_TITLE
        const fresh = (s.latest || []).filter(m => !seen.current.has(m.id))
        fresh.forEach(m => seen.current.add(m.id))
        if (!first.current && fresh.length) {
          beep()
          fresh.slice(0, 3).forEach(m => {
            toast.custom((t) => (
              <div onClick={() => { toast.dismiss(t.id); navigate(m.lead_id ? `/leads?open=${m.lead_id}&_=${Date.now()}` : '/inbox') }}
                className="cursor-pointer max-w-sm bg-white shadow-lg rounded-xl border-l-4 border-violet-500 p-3">
                <div className="text-sm font-semibold text-gray-900">{m.channel === 'viber' ? '💜 Νέο Viber' : '✉️ Νέο email'} — {m.name}</div>
                {m.program && <div className="text-[11px] text-violet-700 font-medium">{m.program}{m.lead_count > 1 ? ` · +${m.lead_count - 1} ακόμα lead` : ''}</div>}
                <div className="text-xs text-gray-600 mt-0.5 line-clamp-2">{m.snippet}</div>
                <div className="flex gap-3 mt-1.5 text-[11px]">
                  <span className="text-violet-700 font-semibold">Άνοιγμα καρτέλας →</span>
                  {m.lead_id && <span onClick={(e) => { e.stopPropagation(); toast.dismiss(t.id); navigate(`/inbox?lead=${m.lead_id}`) }} className="text-gray-500 hover:underline">Απάντηση</span>}
                </div>
              </div>
            ), { duration: 10000 })
          })
          if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
            const m = fresh[0]
            try { new Notification(`${m.channel === 'viber' ? 'Viber' : 'Email'} — ${m.name}`, { body: m.snippet }) } catch { /* ignore */ }
          }
        }
        first.current = false
      } catch { /* silent */ }
    }
    tick()
    const id = setInterval(tick, POLL_MS)
    return () => { stop = true; clearInterval(id) }
  }, [navigate])

  return null
}
