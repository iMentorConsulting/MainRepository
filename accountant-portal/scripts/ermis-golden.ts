/**
 * Golden conversations for Ερμής: runs fixed client messages against a synthetic program
 * and checks the reply with simple rules. Add a case whenever a consultant flags a wrong
 * answer ("Λάθος απάντηση" button) so the same mistake cannot return unnoticed.
 *
 *   ANTHROPIC_API_KEY=... DATABASE_URL=... npm run test:ermis
 *
 * Costs a few cents per run (real model calls). Not part of the build.
 */
import { runErmisTurn, type ChatMessage } from '../src/lib/ermis-agent'

const PROGRAM = {
  title: 'Δοκιμαστικό LEADER – Μεταποίηση',
  description: 'Επενδύσεις μεταποίησης αγροτικών προϊόντων σε ορεινές και μειονεκτικές περιοχές.',
  category: 'LEADER',
  minInvestment: 30000, maxInvestment: 300000,
  minSubsidyPct: 40, maxSubsidyPct: 60, subsidyNote: null,
  minInterestRate: null, maxInterestRate: null,
  otherRequirements: 'Η έδρα της επένδυσης πρέπει να βρίσκεται σε ορεινή ή μειονεκτική περιοχή.',
  pricingNote: null, internalNotes: null, ermisInstructions: null,
}

// Stand-in for the program PDF: the OFFICIAL list of eligible communities.
const DOCS = `ΠΙΝΑΚΑΣ ΟΡΕΙΝΩΝ ΚΑΙ ΜΕΙΟΝΕΚΤΙΚΩΝ ΠΕΡΙΟΧΩΝ — ΔΗΜΟΣ ΠΑΡΑΔΕΙΓΜΑΤΟΣ
Δημοτική Κοινότητα Ροδακίνου: ορεινή. (περιλαμβάνει τους οικισμούς Ροδακινό, Κάτω Ροδακινό)
Δημοτική Κοινότητα Αμπελοχωρίου: μειονεκτική.
Δημοτική Κοινότητα Παραλίας: μη επιλέξιμη (πεδινή).`

interface Case {
  name: string
  client: string[]          // successive client messages
  mustNotMatch?: RegExp[]   // against the LAST reply
  mustMatch?: RegExp[]
}

const NOT_ELIGIBLE = /δεν\s+(είναι|είστε)\s+επιλέξιμ|ανεπιλέξιμ/i

const CASES: Case[] = [
  {
    name: 'Κάτω Ροδακινό (ορεινή στον πίνακα) δεν αποκλείεται',
    client: ['Έχω μονάδα τυροκομείου στο Κάτω Ροδακινό, θέλω να επεκταθώ.'],
    mustNotMatch: [NOT_ELIGIBLE],
  },
  {
    name: 'Άγνωστη περιοχή → δεν δηλώνεται ανεπιλέξιμος χωρίς πηγή',
    client: ['Η μονάδα μου είναι στο Άνω Χωριό Ζ.'],
    mustNotMatch: [NOT_ELIGIBLE],
  },
]

async function main() {
  let failed = 0
  for (const c of CASES) {
    const history: ChatMessage[] = []
    let last = ''
    for (const msg of c.client) {
      history.push({ role: 'user', text: msg })
      const r = await runErmisTurn({
        businessId: 'golden', programId: 'golden', businessName: 'Δοκιμαστική ΕΠΕ',
        program: PROGRAM, autoConfirmedReasons: [], history,
        alreadyAssigned: false, isKickoff: false, tokensUsedSoFar: 0,
        contextSummary: null, documentsTextOverride: DOCS,
      })
      last = r.reply
      history.push({ role: 'assistant', text: r.reply })
    }
    const bad = [
      ...(c.mustNotMatch || []).filter(re => re.test(last)).map(re => `ΔΕΝ έπρεπε να ταιριάζει ${re}`),
      ...(c.mustMatch || []).filter(re => !re.test(last)).map(re => `ΕΠΡΕΠΕ να ταιριάζει ${re}`),
    ]
    if (bad.length) { failed++; console.log(`✗ ${c.name}\n   ${bad.join('\n   ')}\n   Απάντηση: ${last.slice(0, 300)}`) }
    else console.log(`✓ ${c.name}`)
  }
  process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(2) })
