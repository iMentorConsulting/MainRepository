import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

export const dynamic = 'force-dynamic'

// Staff-only download of a stored LEADER evaluation PDF (private storage in DB).
export async function GET(_req: NextRequest, { params }: { params: { id: string } }) {
  const session = await auth()
  if (!session || (session.user.role !== 'ADMIN' && session.user.role !== 'CONSULTANT')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  const doc = await prisma.leaderEvaluationDocument.findUnique({ where: { id: params.id }, select: { data: true, fileName: true } })
  if (!doc) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return new NextResponse(new Uint8Array(doc.data), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(doc.fileName)}`,
      'Cache-Control': 'private, no-store',
    },
  })
}
