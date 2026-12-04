import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { buildEligibilityAdviceSubject, buildEligibilityAdviceEmailHtml, extractDiscussedAmount } from '@/lib/eligibility-advice-email'
import { sendEmail } from '@/lib/email'
import { logMessage } from '@/lib/message-log'
import { sendOfferSentWebhook, logLeaderWebhook } from '@/lib/leader-sheet'
import { notifyCaseManagementCommunication, type CmLeadStatus } from '@/lib/case-management-sync'

export const dynamic = 'force-dynamic'

// Admin/consultant tool: a short "why you're eligible + what the grant is
// worth + what to do next" email, distinct from the full program-info dump
// in program-email/route.ts. Asks the prospect to reply with their own
// investment idea, a rough cost estimate, and any questions. See
// src/lib/eligibility-advice-email.ts.
export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  const session = await auth()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const isStaff = session.user.role === 'ADMIN' || session.user.role === 'CONSULTANT'
  if (!isStaff) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const { programId, send, customMessage, includeErmisAmount, investmentAmount, cmNotify, cmLeadStatus, cmReminderDate, cmCreateIfMissing, questions, leaderDocumentId } = await request.json().catch(() => ({}))
  // LEADER Sheet flow: the stored evaluation PDF (document_id) is attached and
  // its exact service title / program drives the email.
  let leaderDoc: { id: string; afm: string; service: string; programId: string | null; fileName: string; data: Buffer } | null = null
  if (typeof leaderDocumentId === 'string' && leaderDocumentId) {
    const d = await prisma.leaderEvaluationDocument.findUnique({ where: { id: leaderDocumentId }, select: { id: true, afm: true, service: true, programId: true, fileName: true, data: true } })
    if (!d) return NextResponse.json({ error: 'Δεν βρέθηκε το PDF της ανάλυσης LEADER' }, { status: 404 })
    leaderDoc = { ...d, data: Buffer.from(d.data) }
  }
  const effectiveProgramId: string = leaderDoc?.programId || programId
  if (typeof effectiveProgramId !== 'string' || !effectiveProgramId) {
    return NextResponse.json({ error: 'Λείπει το πρόγραμμα' }, { status: 400 })
  }

  const business = await prisma.business.findUnique({
    where: { id: params.id },
    select: { id: true, onomasia: true, afm: true, email: true, phone: true, accountantId: true, accountant: { select: { officeName: true } } },
  })
  if (!business) return NextResponse.json({ error: 'Δεν βρέθηκε η επιχείρηση' }, { status: 404 })
  if (leaderDoc && leaderDoc.afm !== business.afm) {
    return NextResponse.json({ error: 'Το ΑΦΜ του εγγράφου δεν συμφωνεί με το ΑΦΜ της επιχείρησης' }, { status: 400 })
  }

  const programSelect = {
    title: true, category: true,
    minSubsidyPct: true, maxSubsidyPct: true, subsidyNote: true,
    minInvestment: true, maxInvestment: true,
    monthlyAmount: true, subsidyMonths: true, totalBenefit: true,
    expenseCategories: true, investmentPricingBrackets: true, pricingNote: true,
  } as const

  const [match, appSetting, matchToken] = await Promise.all([
    prisma.programMatch.findUnique({
      where: { programId_businessId: { programId: effectiveProgramId, businessId: business.id } },
      include: { program: { select: programSelect } },
    }),
    prisma.appSetting.findUnique({ where: { id: 'main' } }),
    prisma.businessMatchToken.findUnique({ where: { businessId_programId: { businessId: business.id, programId: effectiveProgramId } }, select: { chatLog: true } }),
  ])
  // Normal path: matched. Otherwise only for programs that also accept υπό ίδρυση businesses.
  let program: NonNullable<typeof match>['program']
  let matchReasons: string[] = []
  let newBusiness: { note: string | null } | null = null
  if (match && match.status !== 'REJECTED') {
    program = match.program
    matchReasons = match.matchReason
  } else {
    const p = await prisma.program.findUnique({
      where: { id: effectiveProgramId },
      select: { ...programSelect, active: true, acceptsNewBusiness: true, newBusinessNote: true },
    })
    if (leaderDoc) {
      // Consultant-confirmed LEADER evaluation (done in the Sheet) — no ProgramMatch needed.
      if (!p) return NextResponse.json({ error: 'Δεν βρέθηκε το πρόγραμμα της ανάλυσης' }, { status: 404 })
      program = p
    } else {
      if (!p || !p.active || !p.acceptsNewBusiness) {
        return NextResponse.json({ error: 'Η επιχείρηση δεν είναι επιλέξιμη για αυτό το πρόγραμμα' }, { status: 400 })
      }
      program = p
      newBusiness = { note: p.newBusinessNote }
    }
  }

  const detectedAmount = extractDiscussedAmount(matchToken?.chatLog)
  const ermisDiscussedAmount = includeErmisAmount !== false ? detectedAmount : null
  const ermisChatLog = Array.isArray(matchToken?.chatLog)
    ? (matchToken!.chatLog as any[]).filter(m => m && typeof m.text === 'string' && (m.role === 'user' || m.role === 'assistant')).map(m => ({ role: m.role, text: m.text }))
    : []

  const subject = buildEligibilityAdviceSubject(business.onomasia, program.title)
  const html = buildEligibilityAdviceEmailHtml({
    businessName: business.onomasia,
    program,
    matchReasons,
    newBusiness,
    ermisDiscussedAmount,
    investmentAmount: typeof investmentAmount === 'number' && investmentAmount > 0 ? investmentAmount : null,
    customMessage: typeof customMessage === 'string' && customMessage.trim() ? customMessage.trim() : null,
    questions: Array.isArray(questions) ? questions.filter((q: unknown) => typeof q === 'string' && q.trim()).map((q: string) => q.trim()) : undefined,
    imentorLogoUrl: appSetting?.imentorLogoUrl,
  })

  if (send === true) {
    if (!business.email) {
      return NextResponse.json({ error: 'Η επιχείρηση δεν έχει καταχωρημένο email' }, { status: 400 })
    }
    const ok = await sendEmail({
      to: business.email, subject, html,
      attachments: leaderDoc ? [{ filename: leaderDoc.fileName, content: leaderDoc.data, contentType: 'application/pdf' }] : undefined,
    })
    logMessage({
      kind: 'ADVICE',
      channel: 'EMAIL',
      businessId: business.id,
      businessName: business.onomasia,
      afm: business.afm,
      accountantId: business.accountantId,
      accountantName: business.accountant?.officeName,
      subject,
      recipient: business.email,
      success: ok,
      sentByUserId: session.user.id,
      sentByName: session.user.name,
    })
    let leaderWebhook: { ok: boolean; error?: string } | null = null
    if (ok && leaderDoc) {
      const sentAt = new Date()
      const offerId = `offer_${sentAt.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      leaderWebhook = await sendOfferSentWebhook({
        eventId: `evt_${offerId}`, afm: business.afm, service: program.title, documentId: leaderDoc.id,
        offerId, email: business.email, sentAt, advisor: session.user.name || session.user.email || '',
      })
      await prisma.leaderEvaluationDocument.update({
        where: { id: leaderDoc.id },
        data: { lastOfferId: offerId, lastSentAt: sentAt, lastSentTo: business.email, lastSentBy: session.user.name || session.user.email || null, webhookStatus: leaderWebhook.ok ? 'ok' : `failed: ${leaderWebhook.error}` },
      }).catch(() => {})
      await logLeaderWebhook(leaderWebhook.ok, `offer.sent ${offerId} ΑΦΜ ${business.afm} → ${leaderWebhook.ok ? 'ok' : leaderWebhook.error}`)
    }
    let cmSync: { delivered: boolean; found?: boolean } | null = null
    if (ok && cmNotify !== false) {
      cmSync = await notifyCaseManagementCommunication({
        afm: business.afm,
        onomasia: business.onomasia,
        email: business.email,
        phone: business.phone,
        programTitle: program.title,
        kind: 'ADVICE',
        channel: 'EMAIL',
        subject,
        comment: `Εστάλη email «Ενημέρωση & Επόμενα Βήματα» για το πρόγραμμα «${program.title}»${newBusiness ? ' (υπό ίδρυση επιχείρηση)' : ''}.`,
        leadStatus: (cmLeadStatus || null) as CmLeadStatus | null,
        reminderDate: cmReminderDate || null,
        createIfMissing: cmCreateIfMissing !== false,
        sentByName: session.user.name,
        sentByEmail: session.user.email,
      })
    }
    return NextResponse.json({ subject, html, sent: ok, hasEmail: true, detectedAmount, ermisChatLog, cmSync, leaderWebhook })
  }

  return NextResponse.json({ subject, html, sent: false, hasEmail: !!business.email, detectedAmount, ermisChatLog })
}
