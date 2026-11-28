// Picks the passages of a long document (e.g. a 58-page program invitation) that are
// relevant to the current conversation, instead of sending the whole text on every
// turn: cheaper, faster, and the model sees the right table next to the question.
// Matching is on 5-letter word prefixes of accent-stripped text, so "Ροδακινό" (a
// settlement) finds "Ροδακίνου" (the community in the table).

function norm(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
}

function stems(text: string): string[] {
  return norm(text)
    .split(/[^a-zα-ω0-9]+/)
    .filter(w => w.length >= 4)
    .map(w => w.slice(0, 5))
}

export function retrieveRelevantText(fullText: string, query: string, maxChars: number): string {
  if (fullText.length <= maxChars) return fullText

  // Chunk on line boundaries, ~1.400 chars each with a little overlap.
  const lines = fullText.split('\n')
  const chunks: string[] = []
  let cur = ''
  for (const line of lines) {
    if (cur.length + line.length > 1400 && cur) {
      chunks.push(cur)
      cur = cur.split('\n').slice(-2).join('\n') + '\n'
    }
    cur += line + '\n'
  }
  if (cur.trim()) chunks.push(cur)

  const chunkStems = chunks.map(c => {
    const m = new Map<string, number>()
    for (const st of stems(c)) m.set(st, (m.get(st) ?? 0) + 1)
    return m
  })
  const df = new Map<string, number>()
  for (const m of chunkStems) for (const k of Array.from(m.keys())) df.set(k, (df.get(k) ?? 0) + 1)

  const q = Array.from(new Set(stems(query)))
  const scores = chunkStems.map(m => {
    let s = 0
    for (const st of q) {
      const tf = m.get(st)
      if (!tf) continue
      s += (1 + Math.log(tf)) * Math.log(1 + chunks.length / (df.get(st) ?? 1))
    }
    return s
  })

  const order = scores.map((s, i) => i).sort((a, b) => scores[b] - scores[a])
  const picked = new Set<number>([0]) // always the opening chunk (title, scope)
  let total = chunks[0].length
  for (const i of order) {
    if (picked.has(i) || scores[i] <= 0) continue
    if (total + chunks[i].length > maxChars) continue
    picked.add(i)
    total += chunks[i].length
  }
  // No query overlap at all → fall back to the start of the document.
  if (picked.size === 1) return fullText.slice(0, maxChars)

  return Array.from(picked).sort((a, b) => a - b).map(i => chunks[i].trim()).join('\n[...]\n')
}
