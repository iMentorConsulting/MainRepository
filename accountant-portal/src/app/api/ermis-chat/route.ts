import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

export const dynamic = 'force-dynamic'

// Lets admins/accountants read the full Ερμής transcript for a business+program —
// the conversation is already persisted on BusinessMatchToken.chatLog for QA and
// "what exactly did Ερμής tell this customer" purposes.
export async function GET(request: NextRequest) {
  const session = await auth()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const businessId = request.nextUrl.searchParams.get('businessId')
  const programId = request.nextUrl.searchParams.get('programId')
  if (!businessId || !programId) return NextResponse.json({ error: 'Λείπει businessId ή programId' }, { status: 400 })

  if (session.user.role === 'ACCOUNTANT' && (session.user as any).accountantId) {
    const business = await prisma.business.findUnique({ where: { id: businessId }, select: { accountantId: true } })
    if (!business || business.accountantId !== (session.user as any).accountantId) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
  }

  const matchToken = await prisma.businessMatchToken.findUnique({
    where: { businessId_programId: { businessId, programId } },
    select: { chatLog: true, tokenUsage: true, tokenUsageInput: true, tokenUsageOutput: true, caseCreatedId: true, createdAt: true, contextSummary: true },
  })

  if (matchToken) {
    return NextResponse.json({
      chatLog: matchToken.chatLog || [],
      tokenUsage: matchToken.tokenUsage || 0,
      tokenUsageInput: matchToken.tokenUsageInput || 0,
      tokenUsageOutput: matchToken.tokenUsageOutput || 0,
      caseCreatedId: matchToken.caseCreatedId || null,
      startedAt: matchToken.createdAt || null,
      contextSummary: matchToken.contextSummary || null,
    })
  }

  // Fall back to GemiMatchToken — GEMI-originated cases store the transcript there
  const gemiRecord = await prisma.gemiLookup.findFirst({
    where: { claimedBusinessId: businessId },
    select: { id: true },
  })
  if (gemiRecord) {
    const gemiToken = await prisma.gemiMatchToken.findUnique({
      where: { gemiId_programId: { gemiId: gemiRecord.id, programId } },
      select: { chatLog: true, tokenUsage: true, caseCreatedAt: true, createdAt: true },
    })
    if (gemiToken) {
      return NextResponse.json({
        chatLog: gemiToken.chatLog || [],
        tokenUsage: gemiToken.tokenUsage || 0,
        tokenUsageInput: 0,
        tokenUsageOutput: 0,
        caseCreatedId: gemiToken.caseCreatedAt ? 'gemi' : null,
        startedAt: gemiToken.createdAt || null,
      })
    }
  }

  return NextResponse.json({
    chatLog: [],
    tokenUsage: 0,
    tokenUsageInput: 0,
    tokenUsageOutput: 0,
    caseCreatedId: null,
    startedAt: null,
  })
}

// "Λάθος απάντηση": a consultant marks one Ερμής message as wrong (optionally with a note
// on what the right answer is). Stored on the chatLog entry itself, so no schema change —
// flagged entries are the raw material for the golden test conversations
// (scripts/ermis-golden.ts).
export async function PATCH(request: NextRequest) {
  const session = await auth()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await request.json().catch(() => ({}))
  const { businessId, programId, index, flagged, note } = body as {
    businessId?: string; programId?: string; index?: number; flagged?: boolean; note?: string
  }
  if (!businessId || !programId || typeof index !== 'number') {
    return NextResponse.json({ error: 'Λείπουν στοιχεία' }, { status: 400 })
  }

  if (session.user.role === 'ACCOUNTANT' && (session.user as any).accountantId) {
    const business = await prisma.business.findUnique({ where: { id: businessId }, select: { accountantId: true } })
    if (!business || business.accountantId !== (session.user as any).accountantId) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
  }

  const token = await prisma.businessMatchToken.findUnique({
    where: { businessId_programId: { businessId, programId } },
    select: { id: true, chatLog: true },
  })
  const log = (Array.isArray(token?.chatLog) ? token!.chatLog : []) as any[]
  if (!token || !log[index] || log[index].role !== 'assistant') {
    return NextResponse.json({ error: 'Δεν βρέθηκε το μήνυμα' }, { status: 404 })
  }

  if (flagged === false) {
    delete log[index].flagged
  } else {
    log[index].flagged = {
      note: (note || '').slice(0, 1000),
      by: session.user.email || session.user.name || 'user',
      at: new Date().toISOString(),
    }
  }
  await prisma.businessMatchToken.update({ where: { id: token.id }, data: { chatLog: log as any } })
  return NextResponse.json({ ok: true })
}
