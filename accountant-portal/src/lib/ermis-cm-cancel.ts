import { prisma } from './prisma'
import { notifyCaseManagementCommunication } from './case-management-sync'
import { sendErmisWebhook } from './ermis-webhook'
import { buildBusinessProfilePayload, BUSINESS_PROFILE_SELECT } from './business-profile'

// Outcome "Ερμής referred the client to call the office" (no case assigned — the client is
// not clearly eligible, so no consultant time is committed). CM still has to know about the
// conversation, so the lead is set to CANCEL with the full transcript as a note: the history
// exists in CM without anyone being assigned a call.
export async function sendErmisCancelToCm(params: {
  tokenId: string
  programTitle: string
  transcript: { role: string; text: string }[]
}): Promise<void> {
  const token = await prisma.businessMatchToken.findUnique({ where: { id: params.tokenId } })
  if (!token) return
  const business = await prisma.business.findUnique({
    where: { id: token.businessId },
    select: { ...BUSINESS_PROFILE_SELECT, afm: true, id: true, email: true, phone: true, viberPhone: true },
  })
  if (!business) return

  const transcriptText = params.transcript
    .map(m => `${m.role === 'user' ? 'ΠΕΛΑΤΗΣ' : 'ΕΡΜΗΣ'}: ${m.text}`)
    .join('\n\n')

  // Lead status + note (documented communication.logged contract: finds the lead for this
  // ΑΦΜ + program, appends the note, sets the status; creates it if it does not exist yet).
  await notifyCaseManagementCommunication({
    afm: business.afm,
    onomasia: business.onomasia ?? null,
    email: token.contactEmail || business.email || null,
    phone: token.contactPhone || business.viberPhone || business.phone || null,
    programTitle: params.programTitle,
    kind: 'ERMIS',
    channel: 'VIBER',
    subject: null,
    comment: `Ο Ερμής ΔΕΝ ανέθεσε υπόθεση: ο πελάτης δεν φαίνεται σαφώς επιλέξιμος για «${params.programTitle}». Ζήτησε επικοινωνία και παραπέμφθηκε να καλέσει ο ίδιος το γραφείο για διευκρινίσεις (δεν δεσμεύτηκε σύμβουλος).\n\n--- ΠΛΗΡΗΣ ΣΥΝΟΜΙΛΙΑ ΕΡΜΗ ---\n${transcriptText}`,
    leadStatus: 'CANCEL',
  })

  // CM-originated sessions: also the standard ermis.completed (ineligible) so the transcript is
  // stored on the lead the same way as every other finished conversation.
  if (token.callbackUrl) {
    const profile = await buildBusinessProfilePayload(business as any)
    await sendErmisWebhook({
      callbackUrl: token.callbackUrl,
      event: 'ermis.completed',
      token: token.token,
      leadRef: token.leadRef,
      afm: business.afm,
      businessProfile: profile,
      program: params.programTitle,
      eligibility: 'ineligible',
      transcript: params.transcript.map(m => ({ role: m.role, text: m.text, ts: new Date().toISOString() })),
      completedAt: new Date().toISOString(),
    })
  }
}
