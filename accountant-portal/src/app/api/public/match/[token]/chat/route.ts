import { resolveRegionFromZip } from '@/lib/greek-regions'
import { isNewBusinessLead } from '@/lib/ermis-program-payload'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { sendErmisCancelToCm } from '@/lib/ermis-cm-cancel'
import { runErmisTurn, classifyConversation, type ChatMessage } from '@/lib/ermis-agent'
import { buildEligibilityQuestions, parseEligibilityStorage } from '@/lib/eligibility-questions'
import { sendErmisWebhook } from '@/lib/ermis-webhook'
import { buildBusinessProfilePayload, BUSINESS_PROFILE_SELECT } from '@/lib/business-profile'

export const dynamic = 'force-dynamic'

// Registered seat (έδρα) from the AADE data we already hold — so Ερμής never
// has to ask where the business is located.
function locationLine(b: { postalAddress?: string | null; postalAddressNo?: string | null; postalZipCode?: string | null; postalAreaDescription?: string | null }): string | null {
  const street = [b.postalAddress, b.postalAddressNo].filter(Boolean).join(' ').trim()
  const place = [street, b.postalAreaDescription, b.postalZipCode ? `ΤΚ ${b.postalZipCode}` : null].filter(Boolean).join(', ')
  if (!place) return null
  const region = resolveRegionFromZip(b.postalZipCode)
  return `Έδρα επιχείρησης (από ΑΑΔΕ): ${place}${region ? ` — Περιφέρεια: ${region}` : ''}`
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const { message, kickoff } = await request.json()
  if (!kickoff && (!message || typeof message !== 'string' || !message.trim())) {
    return NextResponse.json({ error: 'Το μήνυμα είναι κενό' }, { status: 400 })
  }

  const matchToken = await prisma.businessMatchToken.findUnique({ where: { token } })
  if (!matchToken) return NextResponse.json({ error: 'Ο σύνδεσμος δεν βρέθηκε' }, { status: 404 })
  if (matchToken.expiresAt < new Date()) return NextResponse.json({ error: 'Ο σύνδεσμος έχει λήξει' }, { status: 410 })
  if (kickoff && Array.isArray(matchToken.chatLog) && matchToken.chatLog.length > 0) {
    return NextResponse.json({ error: 'Η συζήτηση έχει ήδη ξεκινήσει' }, { status: 400 })
  }

  const [business, program, match] = await Promise.all([
    prisma.business.findUnique({
      where: { id: matchToken.businessId },
      select: {
        onomasia: true, afm: true, regdate: true, legalStatusDescr: true,
        postalAddress: true, postalAddressNo: true, postalZipCode: true, postalAreaDescription: true,
        activities: { select: { firmActCode: true, firmActDescr: true } },
      },
    }),
    prisma.program.findUnique({
      where: { id: matchToken.programId },
      select: {
        title: true, description: true, category: true,
        minInvestment: true, maxInvestment: true,
        minSubsidyPct: true, maxSubsidyPct: true, subsidyNote: true,
        minInterestRate: true, maxInterestRate: true,
        otherRequirements: true, pricingNote: true, internalNotes: true, ermisInstructions: true, acceptsNewBusiness: true, newBusinessNote: true, attachmentUrls: true, attachmentNames: true,
        investmentPricingBrackets: true,
        extraCriteriaIds: true, eligibilityQuestions: true,
        minRegdate: true, maxRegdate: true,
        requiredDocuments: { select: { name: true, category: true, instructions: true }, orderBy: [{ order: 'asc' }, { createdAt: 'asc' }] },
      },
    }),
    prisma.programMatch.findUnique({
      where: { programId_businessId: { programId: matchToken.programId, businessId: matchToken.businessId } },
      select: { matchReason: true },
    }),
  ])
  if (!business || !program) return NextResponse.json({ error: 'Δεν βρέθηκαν στοιχεία' }, { status: 404 })

  const extraCriteriaLabels = program.extraCriteriaIds.length
    ? await prisma.eligibilityCriterion.findMany({ where: { id: { in: program.extraCriteriaIds } }, select: { id: true, label: true } })
    : []
  const { overrides: questionOverrides, custom: customQuestions } = parseEligibilityStorage(program.eligibilityQuestions)
  const qualitativeQuestions = buildEligibilityQuestions(
    {
      otherRequirements: program.otherRequirements,
      extraCriteriaLabels,
      minInvestment: program.minInvestment,
      maxInvestment: program.maxInvestment,
      isLoan: program.category === 'MICROCREDITS',
    },
    questionOverrides,
    customQuestions,
  )

  const history = (Array.isArray(matchToken.chatLog) ? matchToken.chatLog : []) as unknown as ChatMessage[]
  const newHistory: ChatMessage[] = kickoff ? history : [...history, { role: 'user', text: message.trim() }]

  let result
  try {
    result = await runErmisTurn({
      businessId: matchToken.businessId,
      programId: matchToken.programId,
      businessName: business.onomasia || business.afm,
      program,
      autoConfirmedReasons: match?.matchReason || [],
      qualitativeQuestions,
      history: newHistory,
      alreadyAssigned: Boolean(matchToken.caseCreatedId),
      isKickoff: Boolean(kickoff),
      tokensUsedSoFar: matchToken.tokenUsage,
      contextSummary: [
        matchToken.contextSummary,
        business.regdate ? `Ημερομηνία έναρξης επιχείρησης: ${business.regdate}` : null,
        locationLine(business),
      ].filter(Boolean).join('\n') || null,
      consultant: matchToken.consultant ?? null,
      legalStatusDescr: business.legalStatusDescr ?? null,
      businessActivities: business.activities,
      businessRegdate: business.regdate ?? null,
      newBusinessClient: isNewBusinessLead({
        acceptsNewBusiness: program.acceptsNewBusiness,
        hasActivities: business.activities.length > 0,
        hasRegdate: !!business.regdate,
        contextText: matchToken.contextSummary,
      }),
    })
  } catch (err: any) {
    console.error('[ErmisChat] failed:', err?.message, err?.status, err?.error)
    return NextResponse.json({ error: 'Ο Ερμής δεν είναι διαθέσιμος αυτή τη στιγμή. Δοκιμάστε ξανά σε λίγο.' }, { status: 502 })
  }

  // Office-referral outcome: tell CM once (as CANCEL + transcript) so the history exists there.
  const sendCancel = Boolean(result.referredToOffice) && !history.some(m => m.cmCancelSentAt)
  const finalHistory: ChatMessage[] = [...newHistory, {
    role: 'assistant',
    text: result.reply,
    ...(result.quickReplies ? { quick: true } : {}),
    ...(sendCancel ? { cmCancelSentAt: new Date().toISOString() } : {}),
  }]

  const classification = await classifyConversation(finalHistory, program.title).catch(err => {
    console.error('[ErmisChat] classification failed:', err?.message)
    return null
  })

  const now = new Date()
  const hadClientReply = Boolean(matchToken.clientRepliedAt)
  const isUserTurn = !kickoff && Boolean(message?.trim())

  const updatedToken = await prisma.businessMatchToken.update({
    where: { token },
    data: {
      chatLog: finalHistory as any,
      tokenUsage: { increment: result.tokensUsed },
      tokenUsageInput: { increment: result.tokensUsedInput },
      tokenUsageOutput: { increment: result.tokensUsedOutput },
      lastActivityAt: now,
      ...(!hadClientReply && isUserTurn ? { clientRepliedAt: now } : {}),
      ...(result.caseId ? { caseCreatedId: result.caseId } : {}),
      ...(classification ? { eligibilityStatus: classification.eligibility, intentStatus: classification.intent } : {}),
    },
    select: { id: true, callbackUrl: true, leadRef: true, businessId: true },
  })

  if (sendCancel) {
    sendErmisCancelToCm({
      tokenId: updatedToken.id,
      programTitle: program.title,
      transcript: finalHistory.map(m => ({ role: m.role, text: m.text })),
    }).catch(err => console.error('[ErmisCancel] CM notify failed:', err?.message))
  }

  // Fire ermis.completed webhook to CM when a case is assigned (fire-and-forget)
  if (result.caseId && updatedToken.callbackUrl) {
    ;(async () => {
      const biz = await prisma.business.findUnique({
        where: { id: updatedToken.businessId },
        select: { ...BUSINESS_PROFILE_SELECT, afm: true, id: true },
      })
      if (!biz) return
      const profile = await buildBusinessProfilePayload(biz)
      await sendErmisWebhook({
        callbackUrl: updatedToken.callbackUrl!,
        event: 'ermis.completed',
        token,
        leadRef: updatedToken.leadRef,
        afm: biz.afm,
        businessProfile: profile,
        program: program.title,
        eligibility: classification?.eligibility === 'ELIGIBLE' ? 'eligible' : 'ineligible',
        transcript: finalHistory.map(m => ({ role: m.role, text: m.text, ts: new Date().toISOString() })),
        completedAt: new Date().toISOString(),
      })
    })().catch(err => console.error('[ErmisWebhook] ermis.completed failed:', err?.message))
  }

  // Portal-initiated Ermis (no callbackUrl): fire ermis.completed to the fixed CM endpoint
  if (result.caseId && !updatedToken.callbackUrl) {
    ;(async () => {
      const portalApiKey = process.env.CASES_API_KEY
      const portalWebhookUrl = 'https://consult.i-mentor.gr/api/cm/leads/ermis/webhook'
      if (!portalApiKey) {
        console.warn('[ErmisWebhook] portal ermis.completed NOT sent — CASES_API_KEY is missing')
        return
      }
      const [biz, caseRecord] = await Promise.all([
        prisma.business.findUnique({ where: { id: updatedToken.businessId }, select: { afm: true } }),
        prisma.clientCase.findUnique({ where: { id: result.caseId! }, select: { externalRef: true } }),
      ])
      const payload = {
        event: 'ermis.completed',
        token,
        leadRef: caseRecord?.externalRef ?? null,
        eligibility: classification?.eligibility === 'ELIGIBLE' ? 'eligible' : 'ineligible',
        transcript: finalHistory.map(m => ({ role: m.role, text: m.text, ts: new Date().toISOString() })),
        completedAt: new Date().toISOString(),
      }
      try {
        const res = await fetch(portalWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': portalApiKey },
          body: JSON.stringify(payload),
        })
        const bodyText = await res.text().catch(() => '')
        console.log(`[ErmisWebhook] portal ermis.completed for ΑΦΜ ${biz?.afm} → HTTP ${res.status} leadRef=${caseRecord?.externalRef ?? 'null'} — ${bodyText.slice(0, 200)}`)
      } catch (err: any) {
        console.error(`[ErmisWebhook] portal ermis.completed failed for ΑΦΜ ${biz?.afm}:`, err?.message)
      }
    })().catch(err => console.error('[ErmisWebhook] portal ermis.completed unexpected error:', err?.message))
  }

  return NextResponse.json({ reply: result.reply, quick: Boolean(result.quickReplies), caseAssigned: Boolean(result.caseId) })
}
