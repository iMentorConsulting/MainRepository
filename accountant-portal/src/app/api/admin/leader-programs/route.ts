import { NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

export const dynamic = 'force-dynamic'

// Read-only overview of the LEADER programs and whether each already has Ερμής
// instructions / attached documents — used to prepare per-program LEADER instructions.
export async function GET() {
  const session = await auth()
  if (!session || session.user.role !== 'ADMIN') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const programs = await prisma.program.findMany({
    where: { category: 'LEADER' },
    select: { id: true, title: true, active: true, attachmentNames: true, ermisInstructions: true },
    orderBy: { title: 'asc' },
  })
  return NextResponse.json({
    count: programs.length,
    programs: programs.map(p => ({
      id: p.id,
      title: p.title,
      active: p.active,
      attachments: p.attachmentNames,
      hasErmisInstructions: Boolean(p.ermisInstructions?.trim()),
      ermisInstructionsChars: p.ermisInstructions?.length ?? 0,
    })),
  })
}

function norm(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-zα-ω0-9]+/g, ' ').trim()
}

const START = '<!-- LEADER-AUTO -->'
const END = '<!-- /LEADER-AUTO -->'

// Applies docs/leader-instructions/*.md to the matching LEADER programs (matched by the
// "# <title>" first line). Only the block between the LEADER-AUTO markers is replaced; any
// manual text in the field is kept. dryRun=true (default) only reports what would happen.
export async function POST(request: Request) {
  const session = await auth()
  if (!session || session.user.role !== 'ADMIN') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const body = await request.json().catch(() => ({}))
  const dryRun = body?.dryRun !== false

  const { readdir, readFile } = await import('fs/promises')
  const path = await import('path')
  const dir = path.join(process.cwd(), 'docs', 'leader-instructions')
  let files: string[] = []
  try { files = (await readdir(dir)).filter(f => f.endsWith('.md') && f.toLowerCase() !== 'readme.md') } catch { /* none */ }

  const programs = await prisma.program.findMany({
    where: { category: 'LEADER' },
    select: { id: true, title: true, ermisInstructions: true },
  })

  const report: { file: string; program: string | null; status: string }[] = []
  for (const f of files) {
    const raw = await readFile(path.join(dir, f), 'utf8')
    const [first, ...rest] = raw.split('\n')
    const title = first.replace(/^#\s*/, '').trim()
    const text = rest.join('\n').trim()
    const matches = programs.filter(p => norm(p.title) === norm(title))
    if (matches.length !== 1) {
      report.push({ file: f, program: null, status: matches.length === 0 ? `Δεν βρέθηκε πρόγραμμα με τίτλο «${title}»` : `Πολλαπλά προγράμματα με τίτλο «${title}»` })
      continue
    }
    const p = matches[0]
    const block = `${START}\n${text}\n${END}`
    const current = p.ermisInstructions || ''
    const next = current.includes(START) && current.includes(END)
      ? current.replace(new RegExp(`${START}[\\s\\S]*?${END}`), () => block)
      : `${current.trim()}${current.trim() ? '\n\n' : ''}${block}`
    if (next === current) { report.push({ file: f, program: p.title, status: 'Ήδη ενημερωμένο' }); continue }
    if (!dryRun) await prisma.program.update({ where: { id: p.id }, data: { ermisInstructions: next } })
    report.push({ file: f, program: p.title, status: dryRun ? 'Θα ενημερωθεί' : 'Ενημερώθηκε' })
  }
  return NextResponse.json({ dryRun, report })
}
