import { useRef, useEffect, useState } from 'react'

const PLACEHOLDERS = [
  ['{{name}}', 'Όνομα πελάτη'], ['{{first_name}}', 'Μικρό όνομα'], ['{{program}}', 'Πρόγραμμα'],
  ['{{consultant}}', 'Σύμβουλος'], ['{{phone}}', 'Τηλέφωνο εταιρείας'], ['{{afm}}', 'ΑΦΜ'],
]

// Small WYSIWYG editor (no external library): bold/italic/underline, headings, lists, links, colours,
// placeholder insertion and a raw-HTML mode. Value is an HTML string.
export default function RichTextEditor({ value, onChange, minHeight = 220 }) {
  const ref = useRef(null)
  const [htmlMode, setHtmlMode] = useState(false)

  useEffect(() => {
    if (!htmlMode && ref.current && ref.current.innerHTML !== (value || '') && document.activeElement !== ref.current) {
      ref.current.innerHTML = value || ''
    }
  }, [value, htmlMode])

  const exec = (cmd, arg = null) => {
    ref.current?.focus()
    document.execCommand(cmd, false, arg)
    onChange(ref.current.innerHTML)
  }
  const btn = (label, title, onClick, extra = '') => (
    <button type="button" title={title} onMouseDown={e => { e.preventDefault(); onClick() }}
      className={`px-2 py-1 text-xs rounded border bg-white hover:bg-gray-100 ${extra}`}>{label}</button>
  )

  return (
    <div className="border rounded-lg overflow-hidden bg-white">
      <div className="flex flex-wrap items-center gap-1 p-1.5 border-b bg-gray-50">
        {!htmlMode && <>
          {btn('B', 'Έντονα', () => exec('bold'), 'font-bold')}
          {btn('I', 'Πλάγια', () => exec('italic'), 'italic')}
          {btn('U', 'Υπογράμμιση', () => exec('underline'), 'underline')}
          {btn('H', 'Επικεφαλίδα', () => exec('formatBlock', 'h2'))}
          {btn('¶', 'Παράγραφος', () => exec('formatBlock', 'p'))}
          {btn('• Λίστα', 'Λίστα', () => exec('insertUnorderedList'))}
          {btn('1. Λίστα', 'Αριθμημένη λίστα', () => exec('insertOrderedList'))}
          {btn('🔗', 'Σύνδεσμος', () => { const u = window.prompt('Διεύθυνση συνδέσμου (https://…)'); if (u) exec('createLink', u) })}
          {btn('🎨 Μπλε', 'Χρώμα κειμένου', () => exec('foreColor', '#1e3a5f'))}
          {btn('🎨 Κόκκινο', 'Χρώμα κειμένου', () => exec('foreColor', '#b91c1c'))}
          {btn('✕ Μορφή', 'Καθαρισμός μορφοποίησης', () => exec('removeFormat'))}
          <select onChange={e => { if (e.target.value) { exec('insertText', e.target.value); e.target.value = '' } }}
            className="text-xs border rounded px-1 py-1 bg-white" defaultValue="">
            <option value="">＋ Μεταβλητή…</option>
            {PLACEHOLDERS.map(([v, l]) => <option key={v} value={v}>{l} {v}</option>)}
          </select>
        </>}
        <button type="button" onClick={() => setHtmlMode(m => !m)}
          className={`ml-auto px-2 py-1 text-xs rounded border ${htmlMode ? 'bg-violet-100 border-violet-400 text-violet-700' : 'bg-white'}`}>{htmlMode ? '← Οπτική επεξεργασία' : '</> HTML'}</button>
      </div>
      {htmlMode ? (
        <textarea value={value || ''} onChange={e => onChange(e.target.value)} spellCheck={false}
          className="w-full p-3 font-mono text-xs outline-none" style={{ minHeight }} />
      ) : (
        <div ref={ref} contentEditable suppressContentEditableWarning
          onInput={() => onChange(ref.current.innerHTML)}
          className="p-3 text-sm outline-none prose-sm max-w-none [&_h2]:text-lg [&_h2]:font-bold [&_ul]:list-disc [&_ul]:ml-5 [&_ol]:list-decimal [&_ol]:ml-5 [&_a]:text-blue-600 [&_a]:underline"
          style={{ minHeight }} />
      )}
    </div>
  )
}
