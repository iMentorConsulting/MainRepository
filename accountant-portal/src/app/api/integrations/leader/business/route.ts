import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { lookupAfm } from '@/lib/gsis'
import { checkLeaderAiToken, rateLimit, tooManyRequests } from '@/lib/leader-sheet'

export const dynamic = 'force-dynamic'

const SELECT = {
  id: true, afm: true, onomasia: true, commercialTitle: true, legalStatusDescr: true, regdate: true,
  stopDate: true, deactivationFlag: true, deactivationFlagDescr: true,
  postalAddress: true, postalAddressNo: true, postalZipCode: true, postalAreaDescription: true,
  doyDescr: true,
  activities: { select: { firmActCode: true, firmActDescr: true, firmActKind: true, firmActKindDescr: true }, orderBy: { firmActKind: 'asc' as const } },
} as const

function toPayload(b: any) {
  const acts = (b.activities || []).map((a: any) => ({
    code: a.firmActCode, description: a.firmActDescr, kind: a.firmActKind, kind_description: a.firmActKindDescr,
  }))
  const active = !b.stopDate && !(b.deactivationFlag && String(b.deactivationFlag) !== '1')
  return {
    business_id: b.id,
    afm: b.afm,
    name: b.onomasia,
    commercial_title: b.commercialTitle,
    legal_form: b.legalStatusDescr,
    start_date: b.regdate,
    status: { active, stop_date: b.stopDate, deactivation_flag: b.deactivationFlag, description: b.deactivationFlagDescr },
    address: { street: b.postalAddress, number: b.postalAddressNo, postal_code: b.postalZipCode, area: b.postalAreaDescription },
    tax_office: b.doyDescr,
    main_kad: acts.find((a: any) => a.kind === 1) || null,
    secondary_kads: acts.filter((a: any) => a.kind !== 1),
  }
}

function validAfm(v: unknown): string | null {
  const s = String(v ?? '').trim()
  return /^\d{9}$/.test(s) ? s : null
}

// GET ?afm=… — existing business only (404 if unknown; never calls ΑΑΔΕ).
export async function GET(request: NextRequest) {
  if (!checkLeaderAiToken(request)) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  const rl = rateLimit('ai:business:get', 120)
  if (!rl.ok) return tooManyRequests(rl.retryAfter) as any
  const afm = validAfm(request.nextUrl.searchParams.get('afm'))
  if (!afm) return NextResponse.json({ ok: false, error: 'Το afm πρέπει να είναι 9 ψηφία' }, { status: 400 })
  const b = await prisma.business.findUnique({ where: { afm }, select: SELECT })
  if (!b) return NextResponse.json({ ok: false, error: 'Δεν υπάρχει επιχείρηση με αυτό το ΑΦΜ' }, { status: 404 })
  return NextResponse.json({ ok: true, created: false, business: toPayload(b) })
}

// POST {afm} — returns the existing business, otherwise looks it up in ΑΑΔΕ
// (one lookup) and creates it.
export async function POST(request: NextRequest) {
  if (!checkLeaderAiToken(request)) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  const rl = rateLimit('ai:business:post', 30)
  if (!rl.ok) return tooManyRequests(rl.retryAfter) as any
  const body = await request.json().catch(() => ({}))
  const afm = validAfm(body?.afm)
  if (!afm) return NextResponse.json({ ok: false, error: 'Το afm πρέπει να είναι 9 ψηφία' }, { status: 400 })

  const existing = await prisma.business.findUnique({ where: { afm }, select: SELECT })
  if (existing) return NextResponse.json({ ok: true, created: false, business: toPayload(existing) })

  let g: any = null
  try { g = await lookupAfm(afm) } catch { g = null }
  if (!g) return NextResponse.json({ ok: false, error: 'Δεν ήταν δυνατή η ανάκτηση στοιχείων από ΑΑΔΕ' }, { status: 502 })

  // Sole proprietors come back as "ΕΠΩΝΥΜΟ ΟΝΟΜΑ ΠΑΤΡΩΝΥΜΟ" without legal status
  let onomasia: string = g.onomasia || ''
  let legal: string = g.legalStatusDescr || ''
  if (!legal) {
    const parts = onomasia.trim().split(/\s+/)
    if (parts.length >= 3) onomasia = parts.slice(0, 2).join(' ')
    legal = 'ΑΤΟΜΙΚΗ'
  }
  try {
    const created = await prisma.business.create({
      data: {
        afm, source: 'leader-ai', tags: ['Εγγραφή από LEADER AI'],
        onomasia: onomasia || null, legalStatusDescr: legal, commercialTitle: g.commercialTitle || null,
        regdate: g.regdate || null, stopDate: g.stopDate || null,
        deactivationFlag: g.deactivationFlag || null, deactivationFlagDescr: g.deactivationFlagDescr || null,
        postalAddress: g.postalAddress || null, postalAddressNo: g.postalAddressNo || null,
        postalZipCode: g.postalZipCode || null, postalAreaDescription: g.postalAreaDescription || null,
        doy: g.doy || null, doyDescr: g.doyDescr || null,
        notes: 'Εγγραφή μέσω LEADER AI API',
        activities: g.activities?.length ? { create: g.activities.map((a: any) => ({
          firmActCode: a.firmActCode, firmActDescr: a.firmActDescr,
          firmActKind: a.firmActKind ? parseInt(String(a.firmActKind)) : null, firmActKindDescr: a.firmActKindDescr,
        })) } : undefined,
      },
      select: SELECT,
    })
    return NextResponse.json({ ok: true, created: true, business: toPayload(created) }, { status: 201 })
  } catch (e: any) {
    if (e?.code === 'P2002') { // created concurrently
      const again = await prisma.business.findUnique({ where: { afm }, select: SELECT })
      if (again) return NextResponse.json({ ok: true, created: false, business: toPayload(again) })
    }
    console.error('[leader-ai business] create error:', e?.message || e)
    return NextResponse.json({ ok: false, error: 'Σφάλμα δημιουργίας' }, { status: 500 })
  }
}
