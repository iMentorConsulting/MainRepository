import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { checkLeaderAiToken, rateLimit, tooManyRequests } from '@/lib/leader-sheet'

export const dynamic = 'force-dynamic'

const PRIORITIES = ['A', 'B', 'C', 'PENDING', 'INELIGIBLE']
const MAX_RESULT_BYTES = 500_000

// POST — stores one assessment produced by the external LEADER AI service.
// Header X-Idempotency-Key (optional but recommended) makes retries safe.
export async function POST(request: NextRequest) {
  if (!checkLeaderAiToken(request)) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  const rl = rateLimit('ai:assessment:post', 60)
  if (!rl.ok) return tooManyRequests(rl.retryAfter) as any
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ ok: false, error: 'Αναμένεται JSON σώμα' }, { status: 400 })

  const afm = String(body.afm ?? '').trim()
  const programId = String(body.program_id ?? '').trim()
  if (!/^\d{9}$/.test(afm)) return NextResponse.json({ ok: false, error: 'Το afm πρέπει να είναι 9 ψηφία' }, { status: 400 })
  if (!programId) return NextResponse.json({ ok: false, error: 'Λείπει το program_id' }, { status: 400 })
  if (body.result === undefined || body.result === null || typeof body.result !== 'object') {
    return NextResponse.json({ ok: false, error: 'Το result πρέπει να είναι JSON αντικείμενο' }, { status: 400 })
  }
  if (JSON.stringify(body.result).length > MAX_RESULT_BYTES) return NextResponse.json({ ok: false, error: 'Το result είναι πολύ μεγάλο' }, { status: 413 })
  const priority = body.priority == null ? null : String(body.priority).toUpperCase()
  if (priority && !PRIORITIES.includes(priority)) {
    return NextResponse.json({ ok: false, error: `Το priority πρέπει να είναι ένα από: ${PRIORITIES.join(', ')}` }, { status: 400 })
  }
  const idem = (request.headers.get('x-idempotency-key') || '').trim() || null
  if (idem && idem.length > 200) return NextResponse.json({ ok: false, error: 'Πολύ μεγάλο X-Idempotency-Key' }, { status: 400 })

  const [program, business] = await Promise.all([
    prisma.program.findUnique({ where: { id: programId }, select: { id: true } }),
    prisma.business.findUnique({ where: { afm }, select: { id: true } }),
  ])
  if (!program) return NextResponse.json({ ok: false, error: 'Δεν βρέθηκε πρόγραμμα με αυτό το program_id' }, { status: 422 })

  if (idem) {
    const ex = await prisma.leaderAssessment.findUnique({ where: { idempotencyKey: idem }, select: { id: true, afm: true, programId: true } })
    if (ex) {
      if (ex.afm !== afm || ex.programId !== programId) return NextResponse.json({ ok: false, error: 'Το X-Idempotency-Key έχει χρησιμοποιηθεί για άλλο ΑΦΜ/πρόγραμμα' }, { status: 409 })
      return NextResponse.json({ ok: true, assessment_id: ex.id, duplicate: true })
    }
  }
  try {
    const a = await prisma.leaderAssessment.create({
      data: {
        afm, programId, businessId: business?.id ?? null,
        subintervention: body.subintervention ? String(body.subintervention).slice(0, 500) : null,
        priority,
        summary: body.summary ? String(body.summary).slice(0, 20000) : null,
        result: body.result,
        source: body.source ? String(body.source).slice(0, 100) : null,
        idempotencyKey: idem,
      },
      select: { id: true },
    })
    return NextResponse.json({ ok: true, assessment_id: a.id }, { status: 201 })
  } catch (e: any) {
    if (e?.code === 'P2002' && idem) {
      const again = await prisma.leaderAssessment.findUnique({ where: { idempotencyKey: idem }, select: { id: true } })
      if (again) return NextResponse.json({ ok: true, assessment_id: again.id, duplicate: true })
    }
    console.error('[leader-ai assessment] store error:', e?.message || e)
    return NextResponse.json({ ok: false, error: 'Σφάλμα αποθήκευσης' }, { status: 500 })
  }
}

// GET ?afm=…&program_id=… — assessments stored for that ΑΦΜ (+ optional program), newest first.
export async function GET(request: NextRequest) {
  if (!checkLeaderAiToken(request)) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  const rl = rateLimit('ai:assessment:get', 120)
  if (!rl.ok) return tooManyRequests(rl.retryAfter) as any
  const afm = (request.nextUrl.searchParams.get('afm') || '').trim()
  const programId = (request.nextUrl.searchParams.get('program_id') || '').trim()
  if (!/^\d{9}$/.test(afm)) return NextResponse.json({ ok: false, error: 'Το afm πρέπει να είναι 9 ψηφία' }, { status: 400 })
  const rows = await prisma.leaderAssessment.findMany({
    where: { afm, ...(programId ? { programId } : {}) },
    orderBy: { createdAt: 'desc' }, take: 50,
    select: { id: true, afm: true, programId: true, subintervention: true, priority: true, summary: true, result: true, source: true, createdAt: true },
  })
  return NextResponse.json({ ok: true, assessments: rows.map(r => ({ assessment_id: r.id, afm: r.afm, program_id: r.programId, subintervention: r.subintervention, priority: r.priority, summary: r.summary, result: r.result, source: r.source, created_at: r.createdAt })) })
}
