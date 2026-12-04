import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { checkLeaderSheetToken } from '@/lib/leader-sheet'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MAX_PDF_BYTES = 15 * 1024 * 1024

function norm(s: string) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[–—-]/g, '-').replace(/\s+/g, ' ').trim()
}

// Receives the preliminary-evaluation PDF from the LEADER Google Sheet.
// Auth: Authorization: Bearer <LEADER_SHEET_API_TOKEN>. Idempotent per X-Idempotency-Key.
export async function POST(request: NextRequest) {
  if (!checkLeaderSheetToken(request)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  }

  const idemKey = (request.headers.get('x-idempotency-key') || '').trim()
  if (!idemKey || idemKey.length > 200) {
    return NextResponse.json({ ok: false, error: 'Λείπει ή είναι μη έγκυρο το X-Idempotency-Key' }, { status: 400 })
  }

  let form: FormData
  try { form = await request.formData() } catch {
    return NextResponse.json({ ok: false, error: 'Αναμένεται multipart/form-data' }, { status: 400 })
  }
  const afm = String(form.get('afm') ?? '').trim()
  const service = String(form.get('service') ?? '').trim()
  const programSelection = String(form.get('program_selection') ?? '').trim()
  const file = form.get('file')

  if (!/^\d{9}$/.test(afm)) return NextResponse.json({ ok: false, error: 'Το afm πρέπει να είναι string ακριβώς 9 ψηφίων' }, { status: 400 })
  if (!service) return NextResponse.json({ ok: false, error: 'Λείπει το service' }, { status: 400 })
  if (!(file instanceof File)) return NextResponse.json({ ok: false, error: 'Λείπει το αρχείο file' }, { status: 400 })

  // Idempotent replay: same key → return the stored document_id (no duplicate)
  const existing = await prisma.leaderEvaluationDocument.findUnique({ where: { idempotencyKey: idemKey }, select: { id: true, afm: true, service: true } })
  if (existing) {
    if (existing.afm !== afm || existing.service !== service) {
      return NextResponse.json({ ok: false, error: 'Το X-Idempotency-Key έχει ήδη χρησιμοποιηθεί για άλλο ΑΦΜ/service' }, { status: 409 })
    }
    return NextResponse.json({ ok: true, document_id: existing.id })
  }

  const buf = Buffer.from(await file.arrayBuffer())
  if (buf.length === 0) return NextResponse.json({ ok: false, error: 'Κενό αρχείο' }, { status: 400 })
  if (buf.length > MAX_PDF_BYTES) return NextResponse.json({ ok: false, error: 'Το PDF υπερβαίνει τα 15MB' }, { status: 413 })
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return NextResponse.json({ ok: false, error: 'Το αρχείο δεν είναι έγκυρο PDF' }, { status: 415 })
  }

  // service must be the exact full title of a Logistis program (not just "LEADER")
  let program = await prisma.program.findFirst({ where: { title: service }, select: { id: true, title: true } })
  if (!program) {
    const all = await prisma.program.findMany({ select: { id: true, title: true } })
    const hits = all.filter(p => norm(p.title) === norm(service))
    if (hits.length === 1) program = hits[0]
  }
  if (!program) {
    return NextResponse.json({ ok: false, error: `Δεν βρέθηκε πρόγραμμα με τίτλο «${service}» στο Logistis` }, { status: 422 })
  }

  const fileName = (file.name || `leader-evaluation-${afm}.pdf`).replace(/[\r\n"\\/]/g, '_').slice(0, 200)
  try {
    const doc = await prisma.leaderEvaluationDocument.create({
      data: { afm, service: program.title, programId: program.id, programSelection: programSelection || null, fileName, sizeBytes: buf.length, data: buf, idempotencyKey: idemKey },
      select: { id: true },
    })
    return NextResponse.json({ ok: true, document_id: doc.id })
  } catch (e: any) {
    if (e?.code === 'P2002') { // concurrent retry with the same key
      const again = await prisma.leaderEvaluationDocument.findUnique({ where: { idempotencyKey: idemKey }, select: { id: true } })
      if (again) return NextResponse.json({ ok: true, document_id: again.id })
    }
    console.error('[leader-evaluation] store error:', e?.message || e)
    return NextResponse.json({ ok: false, error: 'Σφάλμα αποθήκευσης' }, { status: 500 })
  }
}
