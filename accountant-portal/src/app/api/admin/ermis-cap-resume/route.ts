import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { sendEmail, renderCampaignEmailHtml } from '@/lib/email'
import { sendViberMessage } from '@/lib/viber'
import { findCapCutConversations } from '@/lib/ermis-cap-resume'

export const dynamic = 'force-dynamic'

async function requireAdmin() {
  const session = await auth()
  return session && session.user.role === 'ADMIN' ? session : null
}

// Preview: conversations cut off by the token cap in the last 48h that can be resumed.
export async function GET() {
  if (!(await requireAdmin())) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const candidates = await findCapCutConversations()
  return NextResponse.json({ candidates })
}

const schema = z.object({ tokenIds: z.array(z.string()).min(1).max(200) })

// Sends the "you can continue" message ONLY to the selected conversations, and only after
// each one is re-validated against the same strict criteria as the preview (so a stale
// screen can never message a conversation that has meanwhile moved on).
export async function POST(request: NextRequest) {
  if (!(await requireAdmin())) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const parsed = schema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Επιλέξτε συνομιλίες' }, { status: 400 })

  const appUrl = process.env.APP_URL || 'https://logistis.i-mentor.gr'
  const valid = new Map((await findCapCutConversations()).map(c => [c.tokenId, c]))
  const results: { tokenId: string; name: string; status: string }[] = []

  for (const id of parsed.data.tokenIds) {
    const c = valid.get(id)
    if (!c) { results.push({ tokenId: id, name: '—', status: 'Παραλείφθηκε (δεν πληροί πια τα κριτήρια)' }); continue }
    const link = `${appUrl}/e/${c.token}`
    const parts: string[] = []

    if (c.email) {
      const ok = await sendEmail({
        to: c.email,
        subject: 'Συνεχίστε τη συνομιλία σας με τον Ερμή',
        html: renderCampaignEmailHtml({
          title: 'Μπορείτε να συνεχίσετε τη συνομιλία σας με τον Ερμή',
          bodyText: `Αγαπητέ/ή ${c.businessName},\n\nΗ συνομιλία σας με τον Ερμή για το πρόγραμμα «${c.programTitle}» διακόπηκε πρόσφατα λόγω τεχνικού ορίου. Το πρόβλημα διορθώθηκε και μπορείτε να συνεχίσετε ακριβώς από εκεί που σταματήσατε — οι απαντήσεις σας είναι αποθηκευμένες.\n\nΠατήστε τον παρακάτω σύνδεσμο για να συνεχίσετε:`,
          recipientName: c.businessName,
          ermisLink: link,
        }),
      })
      parts.push(ok ? 'email ✓' : 'email ✗')
    }
    if (c.phone) {
      const r = await sendViberMessage({
        to: c.phone,
        text: [
          `Γεια σας ${c.businessName}! 👋`,
          '',
          `🤖 Η συνομιλία σας με τον *Ερμή* για το πρόγραμμα «${c.programTitle}» διακόπηκε λόγω τεχνικού ορίου. Το διορθώσαμε — συνεχίστε από εκεί που μείνατε:`,
          link,
        ].join('\n'),
        senderName: c.businessName || 'iMentor Consulting',
      })
      parts.push(r.ok ? 'Viber ✓' : 'Viber ✗')
    }
    if (parts.length === 0) { results.push({ tokenId: id, name: c.businessName, status: 'Χωρίς email/τηλέφωνο' }); continue }

    if (!parts.some(x => x.includes('✓'))) { results.push({ tokenId: id, name: c.businessName, status: `Αποτυχία αποστολής (${parts.join(' · ')}) — δεν σημειώθηκε` }); continue }

    // Mark the cap entry so this conversation can never be messaged twice, and treat this
    // message as the first reminder (the regular schedule continues from here).
    const t = await prisma.businessMatchToken.findUnique({ where: { id }, select: { chatLog: true, reminder1SentAt: true } })
    const log = (Array.isArray(t?.chatLog) ? t!.chatLog : []) as any[]
    if (log.length) log[log.length - 1].resumeSentAt = new Date().toISOString()
    await prisma.businessMatchToken.update({
      where: { id },
      data: { chatLog: log as any, ...(t?.reminder1SentAt ? {} : { reminder1SentAt: new Date() }) },
    })
    results.push({ tokenId: id, name: c.businessName, status: parts.join(' · ') })
  }
  return NextResponse.json({ results })
}
