// Default subject for an email reply: "Re: <subject of the latest email in the thread>"
// so the reply stays inside the same Gmail thread.
export function defaultReplySubject(messages) {
  const emails = (messages || []).filter(m => m.channel === 'email' && m.subject)
  if (!emails.length) return 'i-Mentor Consulting'
  const last = emails[emails.length - 1]
  const base = last.subject.replace(/^\s*((re|fw|fwd|απ|σχετ)\s*:\s*)+/i, '').trim()
  return `Re: ${base || last.subject}`
}
