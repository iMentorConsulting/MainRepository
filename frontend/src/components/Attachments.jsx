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

const OK_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']

// Image picker for the Viber composer: 📎 button + paste support + preview. Returns helpers.
export function useImagePick() {
  const [image, setImage] = useState(null)
  const [preview, setPreview] = useState(null)
  const set = (f) => {
    if (!f) { setImage(null); setPreview(null); return }
    if (!OK_TYPES.includes(f.type)) { alert('Επιτρέπονται μόνο εικόνες JPG, PNG, GIF ή WEBP'); return }
    if (f.size > 10 * 1024 * 1024) { alert('Η εικόνα ξεπερνά τα 10 MB'); return }
    setImage(f); setPreview(URL.createObjectURL(f))
  }
  const onPaste = (e) => {
    const f = [...(e.clipboardData?.files || [])].find(x => x.type.startsWith('image/'))
    if (f) { e.preventDefault(); set(f) }
  }
  return { image, preview, set, clear: () => set(null), onPaste }
}

export function ImagePickButton({ pick }) {
  return (
    <label title="Επισύναψη εικόνας (JPG, PNG, GIF, WEBP · έως 10 MB)" className="px-2 py-1 rounded-full text-xs border bg-white hover:bg-gray-50 cursor-pointer">
      📎
      <input type="file" accept="image/jpeg,image/png,image/gif,image/webp" className="hidden" onChange={e => { pick.set(e.target.files?.[0]); e.target.value = '' }} />
    </label>
  )
}

export function ImagePreview({ pick }) {
  if (!pick.preview) return null
  return (
    <div className="mb-2 inline-flex items-center gap-2 border rounded-lg p-1.5 bg-white">
      <img src={pick.preview} alt="" className="h-16 rounded" />
      <button type="button" onClick={pick.clear} className="text-xs text-gray-500 hover:text-red-600">✕ Αφαίρεση</button>
    </div>
  )
}
