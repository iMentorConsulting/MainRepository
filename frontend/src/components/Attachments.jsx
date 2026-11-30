import { useState } from 'react'

// Renders message attachments: images inline (click = full size), everything else as a link.
export default function Attachments({ items, tone = 'dark' }) {
  const [open, setOpen] = useState(null)
  const [broken, setBroken] = useState({})
  if (!items?.length) return null
  const linkCls = tone === 'light' ? 'text-white' : 'text-blue-600'
  return (
    <div className="mt-1 space-y-1">
      {items.map((a, i) => {
        const url = a.url
        const isImg = (a.type || '').toLowerCase() === 'image' || /\.(png|jpe?g|gif|webp|heic)(\?|$)/i.test(url || '')
        if (!url) return a.name ? <div key={i} className="text-[11px] opacity-80">📎 {a.name}</div> : null
        if (isImg && !broken[i]) {
          return (
            <img key={i} src={url} alt="εικόνα" loading="lazy" onError={() => setBroken(b => ({ ...b, [i]: true }))}
              onClick={() => setOpen(url)} className="max-h-56 max-w-full rounded-lg cursor-zoom-in border border-black/10" />
          )
        }
        const label = { audio: '🎧 ηχητικό', video: '🎬 βίντεο', file: '📎 αρχείο', image: '🖼️ εικόνα' }[(a.type || '').toLowerCase()] || '📎 συνημμένο'
        return <a key={i} href={url} target="_blank" rel="noreferrer" className={`block text-[11px] underline ${linkCls}`}>{label}</a>
      })}
      {open && (
        <div onClick={() => setOpen(null)} className="fixed inset-0 z-[60] bg-black/80 flex items-center justify-center p-4 cursor-zoom-out">
          <img src={open} alt="" className="max-h-full max-w-full rounded-lg" />
          <a href={open} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}
            className="absolute top-4 right-4 text-xs bg-white/90 rounded px-3 py-1">Άνοιγμα / λήψη</a>
        </div>
      )}
    </div>
  )
}

const EMOJIS = ['👍', '❤️', '😊', '🙏', '✅', '👋', '😀', '🤝', '👏', '📞', '⏰', '🙂']

// Small emoji palette (Viber has no reaction API — emoji are sent as text).
export function EmojiPalette({ onPick }) {
  const [on, setOn] = useState(false)
  return (
    <span className="relative inline-block">
      <button type="button" onClick={() => setOn(o => !o)} title="Emoji" className="px-2 py-1 rounded-full text-xs border bg-white hover:bg-gray-50">😊</button>
      {on && (
        <div className="absolute bottom-8 left-0 z-20 bg-white border rounded-lg shadow-lg p-2 flex flex-wrap gap-1 w-48">
          {EMOJIS.map(e => <button key={e} type="button" onClick={() => { onPick(e); setOn(false) }} className="text-lg hover:bg-gray-100 rounded px-1">{e}</button>)}
        </div>
      )}
    </span>
  )
}
