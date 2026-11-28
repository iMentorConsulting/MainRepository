import { prisma } from '@/lib/prisma'
import { CAP_REPLY_TEXT, MAX_CONVERSATION_TOKENS } from '@/lib/ermis-agent'
import { clientDisplayName } from '@/lib/ermis-program-payload'

// Conversations that were cut off by the per-conversation token cap and could now be
// resumed (the cap was raised). Deliberately strict — a message goes out only to a
// conversation that matches ALL of these:
//   • its LAST chat entry is the canned cap notice (so it was not answered/continued since)
//   • activity within the last 2 days
//   • no case created yet, client not NOT_INTERESTED / NOT_ELIGIBLE, last client message not a refusal
//   • it would not hit the cap again (tokenUsage < current cap)
//   • a resume notice was not already sent for that cap entry
export const RESUME_WINDOW_HOURS = 48

const DECLINE_RE = /δεν\s+(με\s+)?ενδιαφέρει|ακύρωσ|ακυρώσ|μην\s+(με\s+)?(στείλ|ενοχλ)|διαγραφ|τέλος|σταματ/i

type LogEntry = { role?: string; text?: string; resumeSentAt?: string }

export interface CapResumeCandidate {
  tokenId: string
  token: string
  businessName: string
  afm: string | null
  programTitle: string
  email: string | null
  phone: string | null
  lastActivityAt: Date
  tokenUsage: number
  lastClientMessage: string
}

export async function findCapCutConversations(): Promise<CapResumeCandidate[]> {
  const since = new Date(Date.now() - RESUME_WINDOW_HOURS * 3600 * 1000)
  const tokens = await prisma.businessMatchToken.findMany({
    where: {
      lastActivityAt: { gte: since },
      caseCreatedId: null,
      tokenUsage: { lt: MAX_CONVERSATION_TOKENS },
      OR: [{ intentStatus: null }, { intentStatus: { not: 'NOT_INTERESTED' } }],
      AND: [{ OR: [{ eligibilityStatus: null }, { eligibilityStatus: { not: 'NOT_ELIGIBLE' } }] }],
    },
    orderBy: { lastActivityAt: 'desc' },
  })

  const out: CapResumeCandidate[] = []
  const hits = tokens.filter(t => {
    const log = Array.isArray(t.chatLog) ? (t.chatLog as LogEntry[]) : []
    const last = log[log.length - 1]
    if (!last || last.role !== 'assistant' || last.text !== CAP_REPLY_TEXT || last.resumeSentAt) return false
    const lastUser = [...log].reverse().find(m => m?.role === 'user' && typeof m.text === 'string')
    return !!lastUser && !DECLINE_RE.test(lastUser.text!)
  })
  if (hits.length === 0) return out

  const [businesses, programs] = await Promise.all([
    prisma.business.findMany({
      where: { id: { in: hits.map(t => t.businessId) } },
      select: { id: true, onomasia: true, afm: true, email: true, viberPhone: true, phone: true },
    }),
    prisma.program.findMany({ where: { id: { in: hits.map(t => t.programId) } }, select: { id: true, title: true } }),
  ])
  const bizById = new Map(businesses.map(b => [b.id, b]))
  const progById = new Map(programs.map(p => [p.id, p]))

  for (const t of hits) {
    const biz = bizById.get(t.businessId)
    const log = t.chatLog as LogEntry[]
    const lastUser = [...log].reverse().find(m => m?.role === 'user')
    out.push({
      tokenId: t.id,
      token: t.token,
      businessName: clientDisplayName(biz?.onomasia) || biz?.afm || '—',
      afm: biz?.afm ?? null,
      programTitle: progById.get(t.programId)?.title || '',
      email: t.contactEmail || biz?.email || null,
      phone: t.contactPhone || biz?.viberPhone || biz?.phone || null,
      lastActivityAt: t.lastActivityAt!,
      tokenUsage: t.tokenUsage,
      lastClientMessage: (lastUser?.text || '').slice(0, 200),
    })
  }
  return out
}
