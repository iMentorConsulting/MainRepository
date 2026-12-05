import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { checkLeaderSheetToken, checkLeaderAiToken } from '@/lib/leader-sheet'

export const dynamic = 'force-dynamic'

// Lists the exact Logistis program titles (category LEADER) so the Sheet's
// «Logistis • Προγράμματα» tab can be filled from the real catalogue.
export async function GET(request: NextRequest) {
  if (!checkLeaderSheetToken(request) && !checkLeaderAiToken(request)) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  const programs = await prisma.program.findMany({ where: { category: 'LEADER' }, select: { id: true, title: true, active: true }, orderBy: { title: 'asc' } })
  return NextResponse.json({ ok: true, programs })
}
