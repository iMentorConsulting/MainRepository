import { NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

export const dynamic = 'force-dynamic'

// Admin-only, idempotent, ADDITIVE-only schema sync for recent features
// (equivalent to the relevant parts of `prisma db push`, no data is dropped).
const STATEMENTS: string[] = [
  `ALTER TABLE "Program" ADD COLUMN IF NOT EXISTS "acceptsNewBusiness" BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE "Program" ADD COLUMN IF NOT EXISTS "newBusinessNote" TEXT`,
  `ALTER TABLE "CommissionPolicy" ADD COLUMN IF NOT EXISTS "implementationPercentage" DOUBLE PRECISION`,
  `CREATE TABLE IF NOT EXISTS "LeaderEvaluationDocument" (
    "id" TEXT NOT NULL,
    "afm" TEXT NOT NULL,
    "service" TEXT NOT NULL,
    "programId" TEXT,
    "programSelection" TEXT,
    "fileName" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastOfferId" TEXT,
    "lastSentAt" TIMESTAMP(3),
    "lastSentTo" TEXT,
    "lastSentBy" TEXT,
    "webhookStatus" TEXT,
    CONSTRAINT "LeaderEvaluationDocument_pkey" PRIMARY KEY ("id")
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "LeaderEvaluationDocument_idempotencyKey_key" ON "LeaderEvaluationDocument"("idempotencyKey")`,
  `CREATE INDEX IF NOT EXISTS "LeaderEvaluationDocument_afm_idx" ON "LeaderEvaluationDocument"("afm")`,
  `CREATE TABLE IF NOT EXISTS "LeaderAssessment" (
    "id" TEXT NOT NULL,
    "afm" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "businessId" TEXT,
    "subintervention" TEXT,
    "priority" TEXT,
    "summary" TEXT,
    "result" JSONB NOT NULL,
    "source" TEXT,
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LeaderAssessment_pkey" PRIMARY KEY ("id")
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "LeaderAssessment_idempotencyKey_key" ON "LeaderAssessment"("idempotencyKey")`,
  `CREATE INDEX IF NOT EXISTS "LeaderAssessment_afm_programId_idx" ON "LeaderAssessment"("afm", "programId")`,
]

export async function POST() {
  const session = await auth()
  if (!session || session.user.role !== 'ADMIN') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const results: string[] = []
  for (const sql of STATEMENTS) {
    const label = sql.replace(/\s+/g, ' ').slice(0, 90)
    try {
      await prisma.$executeRawUnsafe(sql)
      results.push(`✔ ${label}`)
    } catch (e: any) {
      results.push(`✘ ${label} — ${e?.message || e}`)
    }
  }
  return NextResponse.json({ ok: results.every(r => r.startsWith('✔')), results })
}
