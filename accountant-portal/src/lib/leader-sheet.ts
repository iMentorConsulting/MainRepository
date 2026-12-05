import crypto from 'crypto'
import { prisma } from '@/lib/prisma'

// LEADER Google Sheet ↔ Logistis integration helpers.
// Env (server-side only, set in Railway):
//   LEADER_SHEET_API_TOKEN      Bearer token the Sheet's Apps Script uses to POST PDFs
//   LEADER_SHEET_WEBHOOK_URL    Apps Script Web App URL (…/exec)
//   LEADER_SHEET_WEBHOOK_SECRET Shared secret (≥32 chars), sent in the JSON body

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest()
  const hb = crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(ha, hb)
}

export function checkLeaderSheetToken(request: Request): boolean {
  const expected = process.env.LEADER_SHEET_API_TOKEN
  if (!expected || expected.length < 16) return false
  const header = request.headers.get('authorization') || ''
  const m = /^Bearer\s+(.+)$/i.exec(header.trim())
  return !!m && timingSafeEqualStr(m[1].trim(), expected)
}

// Separate, limited token for the external LEADER AI evaluation service
// (business lookup, LEADER program list, assessment write). It does NOT
// authorise the Sheet endpoints (PDF intake).
export function checkLeaderAiToken(request: Request): boolean {
  const expected = process.env.LEADER_AI_API_TOKEN
  if (!expected || expected.length < 16) return false
  const m = /^Bearer\s+(.+)$/i.exec((request.headers.get('authorization') || '').trim())
  return !!m && timingSafeEqualStr(m[1].trim(), expected)
}

// Simple in-memory fixed-window rate limiter (per server instance).
const rlBuckets = new Map<string, { start: number; count: number }>()
export function rateLimit(key: string, limit: number, windowMs = 60_000): { ok: boolean; retryAfter: number } {
  const now = Date.now()
  const b = rlBuckets.get(key)
  if (!b || now - b.start >= windowMs) {
    rlBuckets.set(key, { start: now, count: 1 })
    if (rlBuckets.size > 1000) { rlBuckets.forEach((v, k) => { if (now - v.start >= windowMs) rlBuckets.delete(k) }) }
    return { ok: true, retryAfter: 0 }
  }
  b.count++
  return b.count <= limit ? { ok: true, retryAfter: 0 } : { ok: false, retryAfter: Math.max(1, Math.ceil((b.start + windowMs - now) / 1000)) }
}
export function tooManyRequests(retryAfter: number) {
  return new Response(JSON.stringify({ ok: false, error: 'Υπέρβαση ορίου κλήσεων', retry_after_seconds: retryAfter }), {
    status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) },
  })
}

// ISO 8601 with Athens offset, e.g. 2026-12-04T10:30:00+02:00
export function athensIso(d: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Athens', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(d).reduce<Record<string, string>>((acc, p) => { acc[p.type] = p.value; return acc }, {})
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second)
  const offMin = Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60000)
  const sign = offMin >= 0 ? '+' : '-'
  const abs = Math.abs(offMin)
  const oh = String(Math.floor(abs / 60)).padStart(2, '0')
  const om = String(abs % 60).padStart(2, '0')
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${oh}:${om}`
}

export interface OfferSentPayload {
  eventId: string
  afm: string
  service: string
  documentId: string
  offerId: string
  email: string
  sentAt: Date
  advisor: string
}

// POSTs offer.sent to the Apps Script Web App. Apps Script answers with a 302 to
// googleusercontent.com whose GET returns the JSON, so redirects must be
// followed (fetch does by default). Never throws; returns the outcome.
export async function sendOfferSentWebhook(p: OfferSentPayload): Promise<{ ok: boolean; error?: string }> {
  const url = process.env.LEADER_SHEET_WEBHOOK_URL
  const secret = process.env.LEADER_SHEET_WEBHOOK_SECRET
  if (!url || !secret) return { ok: false, error: 'Δεν έχουν ρυθμιστεί LEADER_SHEET_WEBHOOK_URL / LEADER_SHEET_WEBHOOK_SECRET' }
  const body = JSON.stringify({
    secret,
    event: 'offer.sent',
    event_id: p.eventId,
    afm: p.afm,
    service: p.service,
    document_id: p.documentId,
    offer_id: p.offerId,
    email: p.email,
    sent_at: athensIso(p.sentAt),
    advisor: p.advisor,
  })
  let last = 'unknown error'
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        redirect: 'follow',
        signal: AbortSignal.timeout(20000),
      })
      const text = await res.text()
      let json: any = null
      try { json = JSON.parse(text) } catch { /* not JSON */ }
      if (res.ok && json?.ok === true) return { ok: true }
      last = json?.error ? String(json.error) : `HTTP ${res.status} ${text.slice(0, 120)}`
      if (json && json.ok === false) break // explicit rejection from the Sheet — retrying won't help
    } catch (e: any) {
      last = e?.message || String(e)
    }
    await new Promise(r => setTimeout(r, 1000 * attempt))
  }
  return { ok: false, error: last }
}

export async function logLeaderWebhook(ok: boolean, summary: string) {
  try {
    await prisma.webhookLog.create({ data: { source: 'leader-sheet-offer-sent', ok, summary } })
  } catch { /* logging must never break the send */ }
}
