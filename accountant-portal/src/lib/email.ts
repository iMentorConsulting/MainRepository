import { linkLogo } from '@/lib/brand'
import nodemailer from 'nodemailer'
import { google } from 'googleapis'
import { auth } from '@/lib/auth'
import { resolveConsultantFullName, formatConsultantLabel } from '@/lib/consultant-name'

const smtpUser = process.env.SMTP_USER || process.env.GMAIL_USER || ''
const smtpPass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || ''
const smtpPort = parseInt(process.env.SMTP_PORT || '587')
const fromAddress = process.env.SMTP_FROM || smtpUser || 'noreply@i-mentor.gr'

// Cloud hosts (Railway included) commonly block/throttle outbound SMTP ports
// (25/465/587), which surfaces as ETIMEDOUT connecting to smtp.gmail.com.
// When a Google service-account key is provided, we send via the Gmail API
// over HTTPS instead — using domain-wide delegation to send "as" SMTP_USER.
const googleServiceAccountJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_SERVICE_ACCOUNT_KEY || ''

// Accepts plain JSON or base64-encoded JSON (Railway multi-line paste mangles
// raw JSON, so the variable is commonly stored base64-encoded).
function parseServiceAccount(raw: string): any | null {
  const candidates = [
    raw,
    raw.trim().replace(/^['"]|['"]$/g, ''),
    (() => { try { return Buffer.from(raw, 'base64').toString('utf-8') } catch { return '' } })(),
  ]
  for (const c of candidates) {
    if (!c) continue
    try {
      const parsed = JSON.parse(c)
      if (parsed?.client_email && parsed?.private_key) return parsed
    } catch {}
  }
  return null
}

function getGmailAuth() {
  if (!googleServiceAccountJson || !smtpUser) return null
  const credentials = parseServiceAccount(googleServiceAccountJson)
  if (!credentials) {
    console.error('[Email] GOOGLE_SERVICE_ACCOUNT_JSON/KEY is not valid JSON or base64 JSON')
    return null
  }
  return new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/gmail.send'],
    subject: smtpUser, // impersonate this mailbox via domain-wide delegation
  })
}

function getGmailClient() {
  const auth = getGmailAuth()
  if (!auth) return null
  return google.gmail({ version: 'v1', auth })
}

function buildRawEmail(to: string, subject: string, html: string, attachments?: EmailAttachment[]): string {
  const base = [
    `From: iMentor Consulting <${fromAddress}>`,
    `To: ${to}`,
    `Subject: =?utf-8?B?${Buffer.from(subject, 'utf-8').toString('base64')}?=`,
    'MIME-Version: 1.0',
  ]
  const wrap = (b64: string) => b64.replace(/(.{76})/g, '$1\r\n')
  let message: string
  if (attachments && attachments.length > 0) {
    const boundary = `imentor_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`
    const parts = [
      `--${boundary}\r\nContent-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(Buffer.from(html, 'utf-8').toString('base64'))}`,
      ...attachments.map(a => {
        const encName = `=?utf-8?B?${Buffer.from(a.filename, 'utf-8').toString('base64')}?=`
        return `--${boundary}\r\nContent-Type: ${a.contentType}; name="${encName}"\r\nContent-Disposition: attachment; filename="${encName}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(a.content.toString('base64'))}`
      }),
      `--${boundary}--`,
    ]
    message = `${[...base, `Content-Type: multipart/mixed; boundary="${boundary}"`].join('\r\n')}\r\n\r\n${parts.join('\r\n')}`
  } else {
    const headers = [...base, 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: base64'].join('\r\n')
    message = `${headers}\r\n\r\n${Buffer.from(html, 'utf-8').toString('base64')}`
  }
  return Buffer.from(message).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function sendViaGmailApi(to: string, subject: string, html: string, attachments?: EmailAttachment[]): Promise<boolean> {
  const gmail = getGmailClient()
  if (!gmail) return false
  try {
    console.log(`[Email] Sending to ${to} via Gmail API as ${smtpUser}`)
    await gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw: buildRawEmail(to, subject, html, attachments) },
    })
    console.log(`[Email] Sent to ${to} via Gmail API`)
    return true
  } catch (error: any) {
    console.error(`[Email] Gmail API send error for ${to}:`, error?.message || error)
    return false
  }
}

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: smtpPort,
  secure: smtpPort === 465,
  requireTLS: smtpPort !== 465,
  auth: {
    user: smtpUser,
    pass: smtpPass,
  },
  // Railway's containers often have broken/slow IPv6 routing to Gmail's SMTP
  // servers, which manifests as ETIMEDOUT on connection — force IPv4.
  // `family` isn't in nodemailer's TS typings but is forwarded to net.connect.
  family: 4,
  connectionTimeout: 15000,
  greetingTimeout: 15000,
  socketTimeout: 20000,
} as any)

export interface EmailAttachment {
  filename: string
  content: Buffer
  contentType: string
}

interface EmailData {
  to: string
  subject: string
  html: string
  attachments?: EmailAttachment[]
}

// Every email template in this codebase returns a bare HTML fragment (a
// table/div tree with no <!DOCTYPE>/<head>) — sendEmail() ships that raw
// string as the entire message. Outlook desktop and some mobile clients use
// that missing document shell plus the absence of a color-scheme declaration
// to decide whether to auto-invert colors in dark mode, which is how a
// correctly-coded blue banner with white text can end up rendering with no
// background (CSS background/linear-gradient on a <div> is ignored by
// Outlook's Word engine anyway — the templates also need bgcolor/table
// fallbacks, fixed separately per-template) and invisible white-on-white
// text. Wrapping centrally here fixes the document-level half of the problem
// for every template at once. Skipped when the fragment already supplies its
// own document shell (onboarding-emails.ts's emailWrap()) to avoid nesting
// <html>/<body> inside another <body>.
function wrapEmailDocument(html: string): string {
  if (/^\s*<!doctype/i.test(html) || /^\s*<html/i.test(html)) return html
  return `<!DOCTYPE html>
<html lang="el">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
</head>
<body style="margin:0;padding:0;">
${html}
</body>
</html>`
}

// Every outbound email should show the office phone number somewhere
// visible; one sent manually by a logged-in consultant/admin (as opposed to
// an automated/cron send, where there's no session to attribute it to)
// should also name who to contact. Centralized here so every call site gets
// it automatically — templates that already render their own contact line
// (detected by the phone number already being present) are left alone.
// Emails sent by an admin show this neutral team label instead of a person's name.
const TEAM_FOOTER_LABEL = 'Η ομάδα της I-MENTOR'

function buildContactFooterHtml(consultantName: string | null, teamLabel: string | null = null): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
  <tr><td style="padding:16px 24px;text-align:center;border-top:1px solid #e5e7eb;">
    ${consultantName
      ? `<p style="margin:0 0 6px;font-size:12px;color:#6b7280;"><strong style="color:#374151;">${formatConsultantLabel(consultantName)}</strong></p>`
      : teamLabel ? `<p style="margin:0 0 6px;font-size:12px;color:#374151;"><strong>${teamLabel}</strong></p>` : ''}
    <p style="margin:0;font-size:13px;color:#4f46e5;font-weight:600;">📞 <a href="tel:+302810363007" style="color:#4f46e5;text-decoration:none;">2810 363007</a> &nbsp;·&nbsp; <a href="mailto:info@i-mentor.gr" style="color:#4f46e5;text-decoration:none;">info@i-mentor.gr</a></p>
  </td></tr>
</table>`
}

function appendFooter(html: string, footer: string): string {
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${footer}</body>`)
  return `${html}${footer}`
}

async function withContactFooter(fragment: string): Promise<string> {
  if (fragment.includes('363007')) return fragment // template already shows the phone number

  let consultantName: string | null = null
  let teamLabel: string | null = null
  try {
    const session = await auth()
    consultantName = resolveConsultantFullName(session?.user as any)
    if (!consultantName && (session?.user as any)?.role === 'ADMIN') teamLabel = TEAM_FOOTER_LABEL
  } catch {
    // No request context (e.g. called outside a Next.js request) — send
    // without a consultant name rather than fail the email.
  }
  return appendFooter(fragment, buildContactFooterHtml(consultantName, teamLabel))
}

export async function sendEmail(data: EmailData): Promise<boolean> {
  const html = wrapEmailDocument(await withContactFooter(data.html))

  if (googleServiceAccountJson) {
    return sendViaGmailApi(data.to, data.subject, html, data.attachments)
  }

  if (!smtpUser || !smtpPass) {
    console.error('[Email] Missing SMTP credentials (SMTP_USER/SMTP_PASS or GMAIL_USER/GMAIL_APP_PASSWORD)')
    return false
  }
  try {
    console.log(`[Email] Sending to ${data.to} via ${process.env.SMTP_HOST || 'smtp.gmail.com'}:${smtpPort} as ${smtpUser}`)
    await transporter.sendMail({
      from: fromAddress,
      to: data.to,
      subject: data.subject,
      html,
      ...(data.attachments?.length ? { attachments: data.attachments } : {}),
    })
    console.log(`[Email] Sent to ${data.to}`)
    return true
  } catch (error: any) {
    console.error(`[Email] Send error for ${data.to}:`, error?.message || error)
    return false
  }
}

interface CampaignEmailOptions {
  title: string
  bodyText: string
  recipientName: string
  imentorLogoUrl?: string
  accountantOfficeName?: string
  accountantLogoUrl?: string
  unsubscribeUrl?: string
  ermisLink?: string
  programUrl?: string
}

// Renders a polished, branded HTML email: a dark blue header banner with the
// I-MENTOR / accountant identity and a status badge, a personalized greeting,
// the message body rendered as styled paragraphs/bullets, an optional CTA
// button, and a footer disclaimer about automated messages.
export function renderCampaignEmailHtml(options: CampaignEmailOptions): string {
  const {
    title,
    bodyText,
    recipientName,
    imentorLogoUrl,
    accountantOfficeName,
    accountantLogoUrl,
    unsubscribeUrl,
    ermisLink,
    programUrl,
  } = options

  const paragraphs = bodyText
    // Convert Viber *bold* markdown to HTML <strong> tags; drop empty ** pairs
    .replace(/\*([^*]*)\*/g, (_, inner) => inner.trim() ? `<strong>${inner}</strong>` : '')
    // Remove common emoji ranges that don't render well in email clients
    // eslint-disable-next-line no-misleading-character-class
    .replace(/[☀-➿]|[\uD83C-\uDBFF][\uDC00-\uDFFF]/g, '')
    // Drop any greeting line ("Γειά σας, ...", "Αγαπητοί συνεργάτες της ...",
    // or "Αγαπητέ/ή ...") wherever it appears — the wrapper already renders
    // "Αγαπητέ/ή ..." itself, and a Viber-sourced body may repeat it after
    // its own ALL-CAPS section header rather than as the very first line.
    .replace(/^\s*(Γειά σας|Αγαπητο[ίοι] συνεργάτ[ηε]ς?|Αγαπητ[έό]\/?ή?)[^\n]*\n*/gm, '')
    // The Ερμής link, the CTA line introducing it, and the unsubscribe link
    // are all rendered separately (CTA button / footer) — drop any raw text
    // line that duplicates them.
    .split('\n')
    .filter(line =>
      !(ermisLink && line.includes(ermisLink))
      && !(unsubscribeUrl && line.includes(unsubscribeUrl))
      && !line.includes('Μίλα τώρα με τον Ερμή')
      && !line.includes('Αυτοματοποιημένο μήνυμα')
    )
    .join('\n')
    .split(/\n{2,}/)
    .map(block => block.trim())
    .filter(Boolean)
    .map(block => {
      const lines = block.split('\n').map(l => l.trim()).filter(Boolean)
      const isBulletBlock = lines.length > 1 && lines.every(l => l.startsWith('•') || l.startsWith('-'))
      if (isBulletBlock) {
        return `<ul style="margin:0 0 16px;padding:0;list-style:none;">
          ${lines.map(l => `<li style="padding:6px 0 6px 22px;position:relative;color:#334155;font-size:14px;line-height:1.6;">
            <span style="position:absolute;left:0;top:6px;color:#1e3a8a;font-weight:700;">•</span>${l.replace(/^[•-]\s*/, '')}
          </li>`).join('')}
        </ul>`
      }
      const bold = (l: string) => (/&\s*I-MENTOR\s*$/.test(l) ? `<strong>${l}</strong>` : l)
      const asParagraph = (ls: string[]) =>
        ls.length ? `<p style="margin:0 0 16px;color:#334155;font-size:14px;line-height:1.7;">${ls.map(bold).join('<br>')}</p>` : ''

      // A Viber "─────" separator line is just a handful of characters —
      // rendered as plain text it's a stubby little dash, not the full-width
      // divider it reads as in Viber. Split it into its own <hr> so it spans
      // the email's full width regardless of how many dashes are in the source.
      if (lines.some(l => /^─{3,}$/.test(l))) {
        const segments: string[][] = [[]]
        for (const l of lines) {
          if (/^─{3,}$/.test(l)) segments.push([])
          else segments[segments.length - 1].push(l)
        }
        return segments
          .map((seg, i) => asParagraph(seg) + (i < segments.length - 1 ? '<hr style="border:none;border-top:1px solid #e2e8f0;margin:4px 0 16px;" />' : ''))
          .join('')
      }

      return asParagraph(lines)
    })
    .join('')

  const brandLeft = linkLogo(imentorLogoUrl
    ? `<img src="${imentorLogoUrl}" alt="I-MENTOR" height="72" style="display:block;height:72px;width:auto;max-width:260px;object-fit:contain;" />`
    : '<span style="font-weight:800;letter-spacing:.5px;color:#ffffff;font-size:20px;">iMENTOR <span style="font-weight:400;opacity:.8;">CONSULTING</span></span>')

  const brandRight = accountantLogoUrl
    ? `<img src="${accountantLogoUrl}" alt="${accountantOfficeName || ''}" height="90" style="display:block;height:90px;width:auto;max-width:300px;object-fit:contain;margin-left:auto;" />`
    : (accountantOfficeName
        ? (() => {
            const words = accountantOfficeName.trim().split(/\s+/)
            const mid = Math.ceil(words.length / 2)
            const line1 = words.slice(0, mid).join(' ')
            const line2 = words.length > 1 ? words.slice(mid).join(' ') : ''
            return `<div style="text-align:right;">
              <div style="font-family:'Arial Narrow','Arial Black',Arial,sans-serif;font-weight:900;font-size:20px;letter-spacing:-0.5px;color:#ffffff;line-height:1.1;">${line1}</div>
              ${line2 ? `<div style="font-family:'Arial Narrow','Arial Black',Arial,sans-serif;font-weight:900;font-size:17px;letter-spacing:-0.5px;color:rgba(255,255,255,0.88);line-height:1.1;margin-top:3px;">${line2}</div>` : ''}
              <div style="margin-top:6px;margin-left:auto;height:2px;width:36px;background:linear-gradient(90deg,#4f46e5,#7c3aed);border-radius:2px;"></div>
            </div>`
          })()
        : '')

  const ermisButton = ermisLink
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 8px;">
        <tr><td align="center" bgcolor="#4f46e5" style="border-radius:10px;">
          <a href="${ermisLink}" target="_blank" style="display:inline-block;background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;padding:13px 28px;border-radius:10px;box-shadow:0 2px 6px rgba(79,70,229,.35);">
            🪽 Μίλα τώρα με τον Ερμή, τον ψηφιακό σύμβουλο που κάνει τον έλεγχο επιλεξιμότητας σε δευτερόλεπτα
          </a>
        </td></tr>
      </table>`
    : ''

  const programLinkRow = programUrl
    ? `<p style="margin:0 0 16px;text-align:center;">
        <a href="${programUrl}" target="_blank" style="color:#1e3a8a;font-size:12px;text-decoration:underline;">Δείτε περισσότερα στην σελίδα της i-mentor.gr</a>
      </p>`
    : ''

  const unsubscribeRow = unsubscribeUrl
    ? `<p style="margin:12px 0 0;color:#94a3b8;font-size:11px;">
        Δεν επιθυμείτε να λαμβάνετε ενημερώσεις σαν κι αυτή; <a href="${unsubscribeUrl}" style="color:#64748b;text-decoration:underline;">Κάντε απεγγραφή εδώ</a>.
      </p>`
    : ''

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f1f5f9" style="background:#f1f5f9;padding:32px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#ffffff" style="max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 1px 3px rgba(15,23,42,.08);">

        <tr><td bgcolor="#1e3a8a" style="background:linear-gradient(135deg,#1e3a8a,#1e40af);padding:24px 28px;">
          <table width="100%" cellpadding="0" cellspacing="0"><tr>
            <td valign="middle" align="left" style="padding-right:12px;">${brandLeft}</td>
            <td valign="middle" align="right" style="padding-left:12px;">${brandRight}</td>
          </tr></table>
          <div style="margin-top:18px;display:inline-block;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.25);border-radius:999px;padding:5px 14px;color:#dbeafe;font-size:11px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;">
            Αυτόματη Ενημέρωση
          </div>
        </td></tr>

        <tr><td style="padding:28px 28px 8px;">
          <p style="margin:0 0 18px;color:#0f172a;font-size:16px;font-weight:700;">Αγαπητέ/ή ${recipientName},</p>
          ${paragraphs}
        </td></tr>

        ${ermisButton ? `<tr><td style="padding:0 28px 0;">${ermisButton}${programLinkRow}</td></tr>` : ''}

        <tr><td style="padding:0 28px 28px;">
          <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e2e8f0;padding-top:18px;">
            <tr><td style="color:#94a3b8;font-size:11px;line-height:1.6;">
              🔒 ${accountantOfficeName
                ? `Αυτό είναι ένα αυτοματοποιημένο μήνυμα ενημέρωσης από το λογιστικό σας γραφείο σε συνεργασία με την I-MENTOR Consulting. Για οποιαδήποτε ερώτηση, επικοινωνήστε απευθείας με το λογιστικό σας γραφείο.`
                : `Αυτό είναι ένα αυτοματοποιημένο μήνυμα ενημέρωσης από την I-MENTOR Consulting. Για οποιαδήποτε ερώτηση, απαντήστε σε αυτό το μήνυμα.`
              }
              ${unsubscribeRow}
            </td></tr>
          </table>
        </td></tr>

      </table>
    </td></tr>
  </table>`
}

export function renderTemplate(
  template: string,
  variables: Record<string, string>,
  options?: { boldKeys?: string[] }
): string {
  let result = template
  const boldKeys = new Set(options?.boldKeys || [])
  for (const [key, value] of Object.entries(variables)) {
    const replacement = value && boldKeys.has(key) ? `<strong>${value}</strong>` : value
    result = result.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), replacement)
  }
  return result
}

export async function testSmtpConnection(): Promise<{ ok: boolean; error?: string }> {
  if (googleServiceAccountJson) {
    const auth = getGmailAuth()
    if (!auth) {
      return { ok: false, error: 'Λείπει το SMTP_USER (mailbox προς αποστολή) για χρήση με το Gmail API' }
    }
    try {
      // Only request an access token scoped to gmail.send — calling an API
      // like users.getProfile would require a broader scope (gmail.readonly/
      // gmail.metadata) that domain-wide delegation may not have authorized,
      // surfacing a misleading "insufficient authentication scopes" error.
      await auth.authorize()
      return { ok: true }
    } catch (error: any) {
      console.error('[Email] Gmail API verify failed:', error?.message || error)
      return { ok: false, error: `[Gmail API] ${error?.message || 'Άγνωστο σφάλμα σύνδεσης'}` }
    }
  }

  if (!smtpUser || !smtpPass) {
    return { ok: false, error: 'Λείπουν τα SMTP_USER / SMTP_PASS (ή GMAIL_USER / GMAIL_APP_PASSWORD)' }
  }
  try {
    await transporter.verify()
    return { ok: true }
  } catch (error: any) {
    console.error('[Email] SMTP verify failed:', error?.code, error?.message || error)
    return { ok: false, error: `${error?.code ? `[${error.code}] ` : ''}${error?.message || 'Άγνωστο σφάλμα σύνδεσης'}` }
  }
}
