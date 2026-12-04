import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

export const dynamic = 'force-dynamic'

// LEADER evaluation PDFs received from the Sheet for this business's ΑΦΜ.
export async function GET(_req: NextRequest, { params }: { params: { id: string } }) {
  const session = await auth()
  if (!session || (session.user.role !== 'ADMIN' && session.user.role !== 'CONSULTANT')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  const business = await prisma.business.findUnique({ where: { id: params.id }, select: { afm: true } })
  if (!business) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const docs = await prisma.leaderEvaluationDocument.findMany({
    where: { afm: business.afm },
    orderBy: { receivedAt: 'desc' },
    select: { id: true, service: true, programId: true, programSelection: true, fileName: true, sizeBytes: true, receivedAt: true, lastSentAt: true, lastSentTo: true, webhookStatus: true },
  })
  return NextResponse.json({ documents: docs })
}
