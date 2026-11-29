import { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { getInboxSummary } from '../api'

const POLL_MS = 12_000
const EMPTY = { unread_total: 0, unread_no_lead: 0, unread_by_lead: {}, unread_by_client: {}, latest: [], max_id: 0 }

const InboxContext = createContext({ summary: EMPTY, refresh: () => {} })
export const useInbox = () => useContext(InboxContext)

// Link that opens the client's lead card with the Communication section visible
export const leadCardLink = (leadId) => `/leads?client=${leadId}&open=${leadId}&section=communication`
export const inboxLink = (m) => `/inbox?lead=${m.lead_id}`

function playDing() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)()
    const o = ctx.createOscillator()
    const g = ctx.createGain()
    o.type = 'sine'
    o.frequency.value = 660
    g.gain.setValueAtTime(0.0001, ctx.currentTime)
    g.gain.exponentialRampToValueAtTime(0.35, ctx.currentTime + 0.02)
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.6)
    o.connect(g); g.connect(ctx.destination)
    o.start(); o.stop(ctx.currentTime + 0.6)
  } catch {}
}

// Polls the light summary endpoint, shows toasts (+sound), keeps the tab title "(N)".
export function InboxProvider({ enabled, children }) {
  const navigate = useNavigate()
  const navRef = useRef(navigate)
  navRef.current = navigate
  const [summary, setSummary] = useState(EMPTY)
  const lastSeenId = useRef(null)           // null until the first poll (no toast flood at login)
  const baseTitle = useRef(typeof document !== 'undefined' ? document.title.replace(/^\(\d+\)\s*/, '') : '')

  const poll = useCallback(async () => {
    try {
      const res = await getInboxSummary(lastSeenId.current)
      const d = res.data
      setSummary(d)
      if (lastSeenId.current !== null) {
        for (const m of d.latest) {
          playDing()
          toast.custom(t => (
            <div className={`bg-white shadow-lg rounded-lg border border-gray-200 px-4 py-3 max-w-sm transition-opacity ${t.visible ? 'opacity-100' : 'opacity-0'}`}>
              <div className="cursor-pointer" onClick={() => {
                toast.dismiss(t.id)
                navRef.current(leadCardLink(m.lead_id))
              }}>
                <p className="font-semibold text-sm text-gray-800">
                  {m.channel === 'viber' ? '📱' : '✉️'} {m.name}
                  {m.program && <span className="ml-1 text-xs font-normal text-gray-500">· {m.program}</span>}
                </p>
                <p className="text-sm text-gray-600 mt-0.5 line-clamp-2">{m.snippet}</p>
              </div>
              <div className="flex gap-2 mt-2">
                <button className="text-xs font-semibold bg-blue-600 text-white rounded px-2.5 py-1 hover:bg-blue-700"
                  onClick={() => { toast.dismiss(t.id); navRef.current(leadCardLink(m.lead_id)) }}>
                  📂 Lead · Επικοινωνία
                </button>
                <button className="text-xs font-semibold bg-gray-100 text-gray-700 rounded px-2.5 py-1 hover:bg-gray-200"
                  onClick={() => { toast.dismiss(t.id); navRef.current(inboxLink(m)) }}>
                  📥 Inbox
                </button>
              </div>
            </div>
          ), { position: 'top-right', duration: 9000 })
        }
      }
      lastSeenId.current = d.max_id
    } catch {}
  }, [])

  useEffect(() => {
    if (!enabled) { lastSeenId.current = null; setSummary(EMPTY); return }
    poll()
    const id = setInterval(poll, POLL_MS)
    return () => clearInterval(id)
  }, [enabled, poll])

  useEffect(() => {
    const n = summary.unread_total
    document.title = n > 0 ? `(${n}) ${baseTitle.current}` : baseTitle.current
  }, [summary.unread_total])

  return <InboxContext.Provider value={{ summary, refresh: poll }}>{children}</InboxContext.Provider>
}
