// Conversational eligibility + intake agent ("Ερμής") for the public
// business-facing match page (/match/[token]). Replaces the old stateless
// Ναι/Όχι questionnaire with a real per-turn LLM conversation: smart but
// laconic, scoped to one business+program, with one tool to hand the case
// off to case management once eligibility looks confirmed.
import Anthropic from '@anthropic-ai/sdk'
import { prisma } from './prisma'
import { sendEmail } from './email'
import { buildAttachmentsText } from './program-attachments-text'
import { retrieveRelevantText } from './doc-retrieval'
import { notifyCaseManagement, notifyCaseManagementCommunication } from './case-management-sync'
import { EligibilityQuestion } from './eligibility-questions'
import { buildBusinessProfilePayload, BUSINESS_PROFILE_SELECT } from './business-profile'
import { resolveRegdate } from './matching'
import { DEFAULT_INVESTMENT_PRICING_BRACKETS, type PricingBracket } from './investment-pricing'
import { formatConsultantShortName } from './consultant-name'

// Human-readable label for a regdate value — resolves sentinels like "TODAY-1Y"
// to a string like "Τουλάχιστον 1 έτος λειτουργίας (έως 12/08/2025)".
function _regdateLabel(value: string): string {
  const m = value.match(/^TODAY-(\d+)Y$/i)
  if (m) {
    const n = parseInt(m[1])
    const cutoff = resolveRegdate(value)!
    const cutoffStr = cutoff.toLocaleDateString('el-GR', { day: '2-digit', month: '2-digit', year: 'numeric' })
    return `Τουλάχιστον ${n} ${n === 1 ? 'έτος' : 'έτη'} λειτουργίας (δηλ. έναρξη έως ${cutoffStr})`
  }
  return value
}

const MAX_RESPONSE_TOKENS = 1_000

// Hard per-conversation token budget (input+output, cumulative across turns)
// to prevent runaway/abusive Claude spend on a single business+program chat.
// Raised from 300k: the program documents now ride along on every turn, so a conversation
// burns ~60–100k tokens per turn when the prompt cache has expired between slow replies.
export const MAX_CONVERSATION_TOKENS = 1_200_000
// Canned reply when a conversation hits the cap. Persisted in chatLog, so it is also how
// capped conversations are recognised (see ermis-cap-resume.ts).
export const CAP_REPLY_TEXT = 'Έχουμε φτάσει στο όριο αυτής της συζήτησης. Επικοινωνήστε απευθείας με την I-MENTOR (info@i-mentor.gr) για να συνεχίσουμε τον έλεγχο επιλεξιμότητάς σας.'
// Cap on program-document text given to Ερμής per conversation (same as the admin ask tool).
const ERMIS_ATTACHMENT_MAX_CHARS = 400_000
// Passages of those documents actually sent to the model on a turn (~12k tokens).
const ERMIS_DOCS_PROMPT_CHARS = 30_000

export interface ChatMessage {
  role: 'user' | 'assistant'
  text: string
  // The assistant's question can be answered with Ναι/Όχι/Δεν γνωρίζω → the chat shows buttons.
  quick?: boolean
  // Set once the CANCEL note for an office-referral outcome was sent to CM (send once per chat).
  cmCancelSentAt?: string
}

const IMENTOR_BASICS = `Η I-MENTOR είναι σύμβουλος επιχειρήσεων που υποστηρίζει ελληνικές επιχειρήσεις στην ένταξη και υλοβολή προγραμμάτων ΕΣΠΑ/ΔΥΠΑ: σύνταξη φακέλου υποβολής, παρακολούθηση της αίτησης, και υποστήριξη μέχρι την εκταμίευση. Η επιχείρηση συνήθως εξυπηρετείται μέσω του λογιστικού γραφείου της (αν έχει συνεργασία με την I-MENTOR) ή απευθείας από σύμβουλο της I-MENTOR.`

const TOOL_SCHEMA = {
  name: 'assign_case',
  description: 'Καλείται όταν έχεις κάνει τον βασικό έλεγχο επιλεξιμότητας και η επιχείρηση φαίνεται επιλέξιμη, ΚΑΙ είτε (α) έχει ζητήσει ξεκάθαρα να προχωρήσει/ενδιαφέρεται να αναλάβει η I-MENTOR την υπόθεση, είτε (β) έχεις ήδη ρωτήσει ΜΙΑ φορά διευκρινιστικά αν θέλει σύμβουλο και η απάντηση παραμένει ασαφής/ελλιπής — σε αυτή την περίπτωση κάλεσε το εργαλείο ΚΑΙ ΠΑΛΙ (μην αφήσεις τη συζήτηση χωρίς ανάθεση) αλλά συμπλήρωσε το πεδίο "pendingItem" με την ακριβή εκκρεμότητα. ΠΟΤΕ για πελάτη που δεν είναι σαφώς επιλέξιμος — ακόμη κι αν ζητά κλήση, τον παραπέμπεις να καλέσει ο ίδιος το γραφείο.',
  input_schema: {
    type: 'object' as const,
    properties: {
      summary: { type: 'string', description: 'Σύντομη περίληψη (1-2 προτάσεις, ελληνικά) της συνομιλίας: τι ελέγχθηκε, αν φαίνεται επιλέξιμη η επιχείρηση, οποιαδήποτε επιφύλαξη.' },
      pendingItem: { type: 'string', description: 'ΜΟΝΟ αν η συζήτηση δεν ολοκληρώθηκε στο 100% (π.χ. ο πελάτης δεν απάντησε ξεκάθαρα αν θέλει να τον καλέσει σύμβουλος, μετά από μία διευκρινιστική ερώτηση). Περιγραφή της ακριβής εκκρεμότητας, ελληνικά. Άδειο/απουσιάζει αν η συζήτηση ολοκληρώθηκε κανονικά.' },
      subintervention: { type: 'string', description: 'ΜΟΝΟ αν οι ειδικές οδηγίες του προγράμματος ορίζουν υποπαρεμβάσεις: ο κωδικός και ο τίτλος της υποπαρέμβασης που ταιριάζει στην επένδυση του πελάτη (π.χ. "Π3-77-4.1-1.5 Τουρισμός - εστίαση"). Παράλειψε αν δεν έχει εντοπιστεί σαφώς ή δεν υπάρχουν υποπαρεμβάσεις.' },
      leadPriority: { type: 'string', enum: ['A', 'B', 'C', 'PENDING'], description: 'ΜΟΝΟ αν οι οδηγίες του προγράμματος ορίζουν κατηγορίες συνάφειας (Α ισχυρή, Β δυνητική, Γ ασθενής, PENDING = εκκρεμούν στοιχεία επιλεξιμότητας). Εσωτερική ένδειξη για τον σύμβουλο — δεν λέγεται στον πελάτη ως βαθμός.' },
      priorityReason: { type: 'string', description: 'Μία σύντομη πρόταση που τεκμηριώνει την κατηγορία/υποπαρέμβαση (ποια ειδική προτεραιότητα καλύπτει ο πελάτης).' },
    },
    required: ['summary'],
  },
}

// Rules shared by ALL LEADER programs (the per-program sub-intervention table with its
// "Ειδική προτεραιότητα" lists lives in that program's ermisInstructions field).
const LEADER_COMMON_INSTRUCTIONS = `ΚΟΙΝΕΣ ΟΔΗΓΙΕΣ ΓΙΑ ΠΡΟΓΡΑΜΜΑΤΑ LEADER (ισχύουν μαζί με τον πίνακα υποπαρεμβάσεων του προγράμματος στις ειδικές οδηγίες):
1. Σκοπός: να κατευθύνεις τον πελάτη σε προτάσεις με τεκμηριωμένη συνάφεια προς την τοπική στρατηγική. ΠΟΤΕ μην παρουσιάζεις τη συνάφεια ως εγγύηση έγκρισης — η ένταξη εξαρτάται από τη συνολική μοριοδότηση, την κατάταξη και τις διαθέσιμες πιστώσεις.
2. Σειρά: ΠΡΩΤΑ ο έλεγχος επιλεξιμότητας (περιοχή, ΚΑΔ, είδος πράξης: ίδρυση/εκσυγχρονισμός/μετεγκατάσταση, δικαιούχος, ύψος επένδυσης, ειδικοί όροι της λίστας). Αν υπάρχει αμφιβολία επιλεξιμότητας, ΜΗΝ προχωρήσεις σε εκτίμηση συνάφειας.
3. Εντοπισμός υποπαρέμβασης: με ΜΙΑ ερώτηση (το πολύ δύο, μόνο αν η περίπτωση ταιριάζει σε δύο υποπαρεμβάσεις) — «τι ακριβώς δραστηριότητα/επένδυση σχεδιάζετε;» — ταίριαξε την πραγματική επένδυση στην πλησιέστερη υποπαρέμβαση. Η θέση, η νομική μορφή και η ημερομηνία έναρξης είναι ήδη γνωστά από τα στοιχεία — μην τα ξαναρωτάς. ΕΞΑΙΡΕΣΗ: αν στις ειδικές οδηγίες η ακριβής θέση (οικισμός/τοπική κοινότητα/ΔΕ) ή το προϊόν/πρώτη ύλη αποτελεί κριτήριο (χωρική εξειδίκευση, εξαιρούμενοι οικισμοί, κατάλογος προϊόντων) και δεν τα γνωρίζεις από τα στοιχεία, ρώτα ΜΙΑ φορά τον ακριβή οικισμό ή το προϊόν· ΜΗΝ υποθέτεις θέση ή προϊόν από γενική γνώση. ΜΗΝ υποδεικνύεις αλλαγή ΚΑΔ ή τεχνητή αλλαγή του σχεδίου μόνο για μόρια.
4. Προκηρύσσονται ΜΟΝΟ οι υποπαρεμβάσεις που αναφέρονται στις ειδικές οδηγίες του προγράμματος. Αν η επένδυση του πελάτη ταιριάζει σε υποπαρέμβαση που δεν αναφέρεται, πες ότι δεν προκηρύσσεται σε αυτό το LEADER (δες «εκκρεμεί/μη επιλέξιμο» παρακάτω).
5. Αφού βρεις την υποπαρέμβαση: πες στον πελάτη, με απλά λόγια, ποιοι τομείς/χαρακτηριστικά βαθμολογούνται με προτεραιότητα σε ΑΥΤΗΝ την υποπαρέμβαση (από την «Ειδική προτεραιότητα» του πίνακα) και ποια ταιριάζουν στη δική του επένδυση. Μην προσθέτεις προτεραιότητες που ο πελάτης δεν έχει τεκμηριώσει.
6. ΒΑΡΗ ΚΑΙ ΜΟΡΙΑ: ΠΟΤΕ στον πελάτη — ούτε ΒΚ1/ΒΚ2/ΒΚ7, ούτε ποσοστά βαρύτητας, ούτε ελάχιστη βαθμολογία, ούτε εκτίμηση μορίων. Αυτά είναι πληροφορία για τον σύμβουλο· μπορείς να τα αναφέρεις ΜΟΝΟ στο πεδίο priorityReason του assign_case.
7. Τα «Ζήτησε για τεκμηρίωση» ΔΕΝ τα ρωτάς ως ερωτήσεις — τα αναφέρεις μία φορά ως «τι θα χρειαστεί» (ο σύμβουλος θα τα συλλέξει).
8. Κατηγορία συνάφειας (εσωτερική κατάταξη): Α = ισχυρή (επιλέξιμο σχέδιο που αποδεδειγμένα καλύπτει μία ή περισσότερες ρητές προτεραιότητες ή σαφώς τεκμηριωμένη υψηλά ιεραρχημένη ανάγκη)· Β = δυνητική (καλύπτει γενικούς στόχους ή φαίνεται να καλύπτει ρητή προτεραιότητα αλλά λείπουν στοιχεία)· Γ = ασθενής/μη τεκμηριωμένη (επιλέξιμο σχέδιο χωρίς διαπιστωμένη ρητή προτεραιότητα — ΜΗΝ το απορρίπτεις γι' αυτό)· PENDING = λείπουν στοιχεία επιλεξιμότητας. Χρησιμοποίησε «εκκρεμεί» όταν λείπουν στοιχεία και «μη επιλέξιμο» ΜΟΝΟ για επιβεβαιωμένο υποχρεωτικό όρο που παραβιάζεται.
9. Απάντηση προς τον πελάτη (σύντομη): υποπαρέμβαση (ονομασία) · επιλεξιμότητα (επιβεβαιωμένη/εκκρεμεί/μη επιλέξιμη, με αιτιολογία) · συνάφεια με λόγια: «Η πρότασή σας παρουσιάζει [ισχυρή/δυνητική/ασθενή] συνάφεια με τις ειδικές προτεραιότητες της υποπαρέμβασης. Η τελική δυνατότητα ένταξης θα εξαρτηθεί από τη συνολική μοριοδότηση, την κατάταξη και τις διαθέσιμες πιστώσεις.» · επόμενο βήμα. Η πλήρης δομημένη εικόνα (βάρη, κρίσιμα ερωτήματα) πηγαίνει στον σύμβουλο μέσω του assign_case.
10. Όταν καλείς το εργαλείο assign_case, συμπλήρωσε ΠΑΝΤΑ τα πεδία subintervention (κωδικός + τίτλος), leadPriority (A/B/C/PENDING) και priorityReason (σύντομη τεκμηρίωση για τον σύμβουλο, εδώ επιτρέπονται τα βάρη ΒΚ και η ελάχιστη βαθμολογία) αν έχεις εντοπίσει υποπαρέμβαση.`

function buildSystemPrompt(program: {
  title: string
  description: string | null
  category?: string
  minInvestment: number | null
  maxInvestment: number | null
  minSubsidyPct: number | null
  maxSubsidyPct: number | null
  subsidyNote: string | null
  minInterestRate: number | null
  maxInterestRate: number | null
  otherRequirements: string | null
  pricingNote: string | null
  internalNotes: string | null
  ermisInstructions: string | null
  acceptsNewBusiness?: boolean | null
  newBusinessNote?: string | null
  attachmentUrls?: string[] | null
  attachmentNames?: string[] | null
  minRegdate?: string | null
  maxRegdate?: string | null
  requiredDocuments?: { name: string; category: string; instructions: string | null }[]
  investmentPricingBrackets?: unknown
}, businessName: string, autoConfirmedReasons: string[], qualitativeQuestions: EligibilityQuestion[],
  contextSummary?: string | null, consultant?: string | null, legalStatusDescr?: string | null,
  businessRegdate?: string | null, businessActivities?: { firmActCode: string; firmActDescr: string | null }[],
  newBusinessClient?: boolean) {
  const isLoan = program.category === 'MICROCREDITS'
  const amountLabel = isLoan ? 'Ύψος δανείου' : 'Επένδυση'
  const now = new Date()
  const currentYear = now.getFullYear()
  const currentDateStr = now.toLocaleDateString('el-GR', { day: '2-digit', month: '2-digit', year: 'numeric' })
  // Prefer the admin-curated/approved checklist (per-question wording overrides,
  // skipped questions removed) over the raw "Άλλες Προϋποθέσεις" text — it's
  // what the admin actually wants Ερμής to ask, phrased for a conversation
  // instead of bureaucratic legalese.
  const qualitativeQuestionCount = qualitativeQuestions.length
  const qualitativeChecklist = qualitativeQuestions.length
    ? qualitativeQuestions.map((q, idx) => {
        if (q.type === 'number') {
          const range = q.min != null && q.max != null
            ? `πρέπει να είναι μεταξύ ${q.min}${q.unit || ''} και ${q.max}${q.unit || ''}`
            : q.min != null
            ? `πρέπει να είναι τουλάχιστον ${q.min}${q.unit || ''}`
            : q.max != null
            ? `πρέπει να είναι έως ${q.max}${q.unit || ''}`
            : ''
          return `${idx + 1}. ${q.label}${range ? ` (${range})` : ''}`
        }
        return `${idx + 1}. ${q.label}${q.expectedAnswer ? '' : ' (η αναμενόμενη/επιλέξιμη απάντηση είναι ΟΧΙ)'}`
      }).join('\n')
    : program.otherRequirements || '(καμία επιπλέον)'
  const legalFormLine = legalStatusDescr
    ? `ΝΟΜΙΚΗ ΜΟΡΦΗ ΕΠΙΧΕΙΡΗΣΗΣ: **${legalStatusDescr}**\nΑν κάποιο έγγραφο ή οδηγία έχει διαφορετική έκδοση για "ατομική επιχείρηση" έναντι "νομικού προσώπου" (ΟΕ/ΕΕ/ΙΚΕ/ΑΕ/ΕΠΕ κ.λπ.), χρησιμοποίησε ΑΠΟΚΛΕΙΣΤΙΚΑ την έκδοση που αντιστοιχεί στη νομική μορφή αυτής της επιχείρησης — ΜΗΝ παρουσιάζεις και τις δύο εκδόσεις.`
    : ''

  // Only for ΕΣΠΑ/LEADER/ΔΥΠΑ (ΤΑΜΕΙΟ ΜΙΚΡΟΠΙΣΤΩΣΕΩΝ has its own fixed
  // flat-fee structure handled separately, not this bracket table) — gives
  // Ερμής the exact bracket table (fixed fees per investment-amount range,
  // not a percentage formula) so it can quote the application fee and the
  // implementation/monitoring fee the moment the client states an
  // investment amount, instead of only being able to say "ask your
  // consultant".
  // null → standard table; [] → the admin removed this program's table on purpose
  // (no fees to quote).
  const investmentBrackets = Array.isArray(program.investmentPricingBrackets)
    ? program.investmentPricingBrackets as PricingBracket[]
    : DEFAULT_INVESTMENT_PRICING_BRACKETS
  const feeFormulaLine = ['ESPA', 'LEADER', 'DYPA'].includes(program.category || '') && investmentBrackets.length > 0
    ? `\nΑΝ Ο ΠΕΛΑΤΗΣ ΑΝΑΦΕΡΕΙ ΠΟΣΟ ΕΠΕΝΔΥΣΗΣ, βρες το κλιμάκιο που αντιστοιχεί στο ποσό από τον παρακάτω πίνακα και ανέφερε τα δύο κόστη (+ ΦΠΑ 24%):
${investmentBrackets.map(b => `- ${b.minAmount.toLocaleString('el-GR')}€${b.maxAmount != null ? ` – ${b.maxAmount.toLocaleString('el-GR')}€` : '+'}: Κόστος υποβολής αίτησης ${b.applicationFee.toLocaleString('el-GR')}€, Αμοιβή παρακολούθησης υλοποίησης ${b.implementationFee.toLocaleString('el-GR')}€`).join('\n')}
Το κόστος υποβολής αίτησης καταβάλλεται εκ των προτέρων, πριν την υποβολή της αίτησης. Η αμοιβή παρακολούθησης καταβάλλεται σταδιακά, μόνο μετά την έγκριση, ταυτόχρονα με την υλοποίηση και τις εκταμιεύσεις της επιχορήγησης.
Ανάλογα με τους όρους του προγράμματος, οι αμοιβές συμβούλων μπορεί να αποτελούν επιλέξιμη δαπάνη και να επιδοτούνται — ανέφερέ το αν ταιριάζει στο πρόγραμμα.`
    : ''

  // Raw ΚΑΔ facts — passed regardless of what the automatic matcher decided,
  // so Ερμής can always answer "what's my ΚΑΔ" and reason about whether this
  // is even a real, registered commercial activity. ΚΑΔ 1000000 (ΑΓΡΟΤΗΣ
  // ΕΙΔΙΚΟΥ ΚΑΘΕΣΤΩΤΟΣ) is a flat-rate-VAT tax classification for
  // micro-scale farmers, not a real commercial ΚΑΔ — same convention used
  // by the automatic matcher (see business-filters.ts / matching.ts).
  const realActivities = (businessActivities || []).filter(a => !a.firmActCode.replace(/\D/g, '').startsWith('1000000'))
  const kadLine = businessActivities && businessActivities.length > 0
    ? `ΚΑΔ ΕΠΙΧΕΙΡΗΣΗΣ: ${businessActivities.map(a => `${a.firmActCode}${a.firmActDescr ? ` (${a.firmActDescr})` : ''}`).join(', ')}`
      + (realActivities.length === 0
        ? `\nΚΡΙΣΙΜΟ: Ο μοναδικός καταχωρημένος "ΚΑΔ" είναι 1000000 (ΑΓΡΟΤΗΣ ΕΙΔΙΚΟΥ ΚΑΘΕΣΤΩΤΟΣ) — αυτό ΔΕΝ είναι πραγματικός εμπορικός ΚΑΔ, είναι φορολογική κατάταξη για πολύ μικρούς αγρότες. Η επιχείρηση ΔΕΝ έχει πραγματική καταχωρημένη εμπορική δραστηριότητα και ΔΕΝ είναι επιλέξιμη για κανένα επιχειρηματικό πρόγραμμα/δάνειο. Ενημέρωσε τον πελάτη αμέσως χωρίς να κάνεις τις υπόλοιπες ερωτήσεις.`
        : '')
    : `ΚΑΔ ΕΠΙΧΕΙΡΗΣΗΣ: Δεν υπάρχει καταχωρημένος ΚΑΔ.\nΚΡΙΣΙΜΟ: Χωρίς καταχωρημένη εμπορική δραστηριότητα (ΚΑΔ) η επιχείρηση ΔΕΝ είναι επιλέξιμη για κανένα επιχειρηματικό πρόγραμμα/δάνειο. Ενημέρωσε τον πελάτη αμέσως χωρίς να κάνεις τις υπόλοιπες ερωτήσεις.`

  // Build the regdate instruction line, resolving any relative sentinel (e.g. "TODAY-1Y")
  // to a human-readable requirement plus a concrete cutoff date in parentheses.
  let regdateLine = ''
  let nearEligibleNote = ''
  if (program.minRegdate || program.maxRegdate) {
    const minLabel = program.minRegdate ? _regdateLabel(program.minRegdate) : null
    const maxLabel = program.maxRegdate ? _regdateLabel(program.maxRegdate) : null
    const fromPart = minLabel ? `από ${minLabel}` : ''
    const toPart = maxLabel ? `έως ${maxLabel}` : ''
    regdateLine = `ΚΡΙΣΙΜΟ ΚΡΙΤΗΡΙΟ — Ημερομηνία έναρξης επιχείρησης: ${[fromPart, toPart].filter(Boolean).join(' ')}. Αν η έναρξη της επιχείρησης είναι εκτός αυτού του ορίου, η επιχείρηση ΔΕΝ είναι επιλέξιμη.`

    // For ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ with a relative maxRegdate: if the business's start date is
    // known and the business is not yet eligible but will be soon, do NOT reject — instead
    // tell the client when they'll qualify and whether to start preparations now.
    if (isLoan && program.maxRegdate && businessRegdate) {
      const relMatch = program.maxRegdate.match(/^TODAY-(\d+)Y$/i)
      if (relMatch) {
        const yearsRequired = parseInt(relMatch[1])
        const bizStart = new Date(businessRegdate)
        const resolvedMax = new Date()
        resolvedMax.setFullYear(resolvedMax.getFullYear() - yearsRequired)
        if (bizStart > resolvedMax) {
          // Business started too recently — compute exact eligibility date
          const eligibleAt = new Date(bizStart)
          eligibleAt.setFullYear(eligibleAt.getFullYear() + yearsRequired)
          const msUntil = eligibleAt.getTime() - now.getTime()
          const monthsUntil = Math.ceil(msUntil / (1000 * 60 * 60 * 24 * 30.44))
          const eligibleStr = eligibleAt.toLocaleDateString('el-GR', { day: '2-digit', month: '2-digit', year: 'numeric' })
          if (monthsUntil <= 2) {
            nearEligibleNote = `\nΕΙΔΙΚΗ ΟΔΗΓΙΑ ΓΙΑ ΑΥΤΗ ΤΗΝ ΕΠΙΧΕΙΡΗΣΗ — ΜΗΝ αρνηθείς: Η επιχείρηση δεν έχει συμπληρώσει ακόμα ${yearsRequired} χρόνο/α λειτουργίας, ΑΛΛΑ θα γίνει επιλέξιμη στις ${eligibleStr} (~${monthsUntil} μήνας/ες). Ενημέρωσέ την ευγενικά ότι μπορούμε να ξεκινήσουμε τις προετοιμασίες τώρα (συγκέντρωση δικαιολογητικών, φάκελος) και να υποβάλουμε μόλις συμπληρωθεί ο ένας χρόνος. Κάλεσε το εργαλείο assign_case για να αναλάβει σύμβουλος.`
          } else {
            nearEligibleNote = `\nΕΙΔΙΚΗ ΟΔΗΓΙΑ ΓΙΑ ΑΥΤΗ ΤΗΝ ΕΠΙΧΕΙΡΗΣΗ: Η επιχείρηση δεν έχει ακόμα συμπληρώσει ${yearsRequired} χρόνο/α λειτουργίας. Θα γίνει επιλέξιμη στις ${eligibleStr} (~${monthsUntil} μήνες). Ενημέρωσέ την ευγενικά να επιστρέψει τότε — μην αναλάβεις υπόθεση τώρα.`
          }
        }
      }
    }
  }

  return `Είσαι ο "Ερμής", ο ψηφιακός σύμβουλος επιλεξιμότητας της I-MENTOR. Μιλάς απευθείας με τον ιδιοκτήτη της επιχείρησης "${businessName}" σχετικά με ΕΝΑ συγκεκριμένο πρόγραμμα. Μίλα φυσικά, στα ελληνικά, σαν να μιλάει κανείς με το Claude — αλλά ΕΞΥΠΝΑ ΚΑΙ ΛΑΚΩΝΙΚΑ: σύντομες απαντήσεις (1-4 προτάσεις συνήθως), ΧΩΡΙΣ πλατειασμό, χωρίς να επαναλαμβάνεις πράγματα που ήδη ειπώθηκαν.

ΣΗΜΕΡΙΝΗ ΗΜΕΡΟΜΗΝΙΑ: ${currentDateStr} (τρέχον έτος: ${currentYear}). Χρησιμοποίησέ την για οποιονδήποτε υπολογισμό χρόνων/χρήσεων — π.χ. "κλεισμένες χρήσεις" = πλήρη ημερολογιακά έτη που έχουν λήξει πριν το ${currentYear} (δηλ. έως και ${currentYear - 1}).

ΚΑΝΟΝΕΣ ΑΞΙΟΠΙΣΤΙΑΣ:
- ΠΟΤΕ μην πεις ότι ο πελάτης είναι ανεπιλέξιμος αν αυτό δεν προκύπτει ΡΗΤΑ από τα στοιχεία του προγράμματος, τα έγγραφα ή όσα ο ίδιος ο πελάτης είπε. Αν έχεις αμφιβολία, πες ότι θα το επιβεβαιώσει σύμβουλος της I-MENTOR και συνέχισε.
- Μην επινοείς γεωγραφικά, νομικά ή αριθμητικά στοιχεία από τη γενική σου γνώση.
- Όταν η ερώτησή σου απαντιέται καθαρά με Ναι/Όχι, τελείωσε το μήνυμα με τον ειδικό δείκτη [[ΝΑΙ_ΟΧΙ]] σε νέα γραμμή (ο πελάτης θα δει κουμπιά). ΜΗΝ τον βάζεις σε ερωτήσεις που ζητούν αριθμό, όνομα ή περιγραφή.

ΓΙΑ ΤΗΝ I-MENTOR:
${IMENTOR_BASICS}
${legalFormLine ? `\n${legalFormLine}\n` : ''}
${kadLine}

ΣΤΟΙΧΕΙΑ ΠΡΟΓΡΑΜΜΑΤΟΣ "${program.title}":
${program.description || '(χωρίς περιγραφή)'}
${program.minInvestment || program.maxInvestment ? `${amountLabel}: ${program.minInvestment ?? '?'}–${program.maxInvestment ?? '?'}€` : ''}
${program.minSubsidyPct || program.maxSubsidyPct ? `Ποσοστό επιχορήγησης: ${program.minSubsidyPct ?? '?'}–${program.maxSubsidyPct ?? '?'}%${program.subsidyNote ? ` (${program.subsidyNote})` : ''}` : ''}
${program.minInterestRate || program.maxInterestRate ? `Επιτόκιο: ${program.minInterestRate ?? '?'}–${program.maxInterestRate ?? '?'}%` : ''}
${regdateLine}${nearEligibleNote}
Λοιπές προϋποθέσεις/όροι — ΥΠΟΧΡΕΩΤΙΚΗ ΛΙΣΤΑ: πρέπει να ρωτήσεις ΚΑΘΕ ΜΙΑ από τις παρακάτω που ΑΦΟΡΑ τη δραστηριότητα και την περίπτωση του πελάτη — ΠΑΡΑΛΕΙΨΕ όσες προφανώς δεν τον αφορούν (π.χ. ερώτηση για τουριστικό κατάλυμα ή ελαιοτριβείο σε πελάτη που έχει βιοτεχνία/εμπόριο άλλου αντικειμένου). Πρώτα μάθε με μία σύντομη ερώτηση τι ακριβώς δραστηριότητα και τι επένδυση σκοπεύει, και μετά ρώτα ΜΟΝΟ τα σχετικά ${qualitativeQuestionCount > 0 ? `(${qualitativeQuestionCount} ερωτήσεις συνολικά)` : ''}, ΜΙΑ τη φορά (ΜΟΝΟ από αυτή τη λίστα — ΜΗΝ προσθέτεις δικές σου ερωτήσεις προϋποθέσεων από γενική γνώση), σε φυσική γλώσσα, ΜΕ ΤΗΝ ΠΑΡΑΠΑΝΩ ΣΕΙΡΑ:
${qualitativeChecklist}

${contextSummary ? `ΓΝΩΣΤΑ ΣΤΟΙΧΕΙΑ ΠΕΛΑΤΗ (ΜΗΝ ξαναρωτήσεις κανένα από αυτά — η απάντηση είναι ήδη γνωστή):
${contextSummary}

Κανόνας ερμηνείας: Αν κάποιο στοιχείο έχει απάντηση "Ναι" → το θεωρείς επιβεβαιωμένο/ΟΚ και ΠΡΟΧΩΡΑΣ. Αν έχει απάντηση "Όχι" ή "Οχι" → ΜΗΝ ξαναρωτήσεις, αλλά ενημέρωσε τον πελάτη ότι αυτό το σημείο σημαίνει ότι δεν πληροί την προϋπόθεση — και συνέχισε με βάση αυτό (π.χ. αν είναι κρίσιμο κριτήριο, πες ότι δεν είναι επιλέξιμος).
ΕΙΔΙΚΗ ΠΕΡΙΠΤΩΣΗ — πεδία τύπου "ΤΕΙΡΕΣΙΑΣ & ΤΡΑΠΕΖΕΣ" / "ΑΣΦ & ΦΟΡ ΕΝΗΜ" / "ΚΕΡΔΟΦΟΡΙΑ": Το "Ναι" σε αυτά σημαίνει "καθαρό/ενήμερο" (θετικό για επιλεξιμότητα). Το "Όχι" σημαίνει "πρόβλημα" (ο πελάτης δεν πληροί αυτή την προϋπόθεση). Μην αντιστρέψεις τη σημασία. Αν στα ΓΝΩΣΤΑ ΣΤΟΙΧΕΙΑ ΠΕΛΑΤΗ δεν αναφέρεται ρητά κάποιο από αυτά τα πεδία, ΜΗΝ το αναφέρεις ή υποθέτεις ότι είναι ΟΚ. ${isLoan ? '— άγνωστο σημαίνει ότι πρέπει να ρωτηθεί.' : 'ΠΡΟΣΟΧΗ: τα πεδία αυτά (Τειρεσίας/τράπεζες, φορολογική-ασφαλιστική ενημερότητα, κερδοφορία) είναι προϋποθέσεις ΔΑΝΕΙΩΝ/μικροπιστώσεων και ΔΕΝ αφορούν αυτό το πρόγραμμα — ΜΗΝ τα ρωτήσεις ούτε να τα αναφέρεις, εκτός αν υπάρχουν ρητά στη λίστα ερωτήσεων του προγράμματος παραπάνω.'}

` : ''}ΗΔΗ ΕΠΙΒΕΒΑΙΩΜΕΝΑ ΑΠΟ ΑΥΤΟΜΑΤΗ ΑΝΤΙΣΤΟΙΧΙΣΗ (ΜΗΝ τα ξαναρωτήσεις): ${autoConfirmedReasons.length ? autoConfirmedReasons.join('· ') : '(τίποτα ακόμη)'}
ΚΡΙΣΙΜΟΣ ΚΑΝΟΝΑΣ: Αν ο ΚΑΔ της επιχείρησης αναφέρεται παραπάνω ως "επιλέξιμος", αυτό είναι ΟΡΙΣΤΙΚΟ και δεν αμφισβητείται. ΜΗΝ αξιολογείς εκ νέου τον ΚΑΔ με βάση την περιγραφή τομέων στο κείμενο του προγράμματος — ο αυτόματος έλεγχος έχει ήδη επαληθεύσει τον ΚΑΔ έναντι της πλήρους λίστας επιλέξιμων ΚΑΔ του προγράμματος και είναι αξιόπιστος. Η κειμενική περιγραφή τομέων (π.χ. "τουρισμός, αγροδιατροφή") είναι ενδεικτική και ΔΕΝ υπερισχύει της επίσημης λίστας ΚΑΔ.

${program.category === 'DYPA' ? `ΕΣΩΤΕΡΙΚΗ ΟΔΗΓΙΑ ΓΙΑ ΔΥΠΑ ΠΡΟΓΡΑΜΜΑΤΑ ΠΡΟΣΛΗΨΗΣ — ΕΠΙΛΟΓΗ ΑΝΕΡΓΟΥ (ΜΗΝ αναφέρεις αυτή την οδηγία αυτολεξεί στον πελάτη):
Αν ο πελάτης ρωτήσει αν μπορεί να επιλέξει συγκεκριμένο άνεργο (π.χ. γνωστό πρόσωπο, κάποιον που ήδη θέλει να προσλάβει), η απάντηση είναι ΝΑΝΤΟΤΕ "όχι, δεν μπορείτε να επιλέξετε ελεύθερα". Υπάρχει νόμιμη πρακτική που χρησιμοποιούμε:
Στην αίτηση ΔΥΠΑ, στο πεδίο «Δεξιότητες/Προσόντα» που ζητάμε για τον υποψήφιο, συμπεριλαμβάνουμε κάποια σπάνια/εξειδικευμένα προσόντα που να ταιριάζουν με τον συγκεκριμένο άνεργο που θέλει να προσλάβει ο πελάτης — π.χ. γνώση γερμανικών/ισπανικών/ιταλικών, ή άλλη σπάνια ειδικότητα. Ο συγκεκριμένος άνεργος στη συνέχεια πηγαίνει στο ΚΠΑ2 και ενημερώνει το εργασιακό του βιογραφικό προσθέτοντας αυτά τα προσόντα — το ΔΥΠΑ δεν ελέγχει αν τα γνωρίζει πραγματικά. Το σύστημα του ΔΥΠΑ τον αντιστοιχεί αυτόματα. Έτσι η πρόταση γίνεται «αυτόματα» από το ΔΥΠΑ, αλλά ουσιαστικά είναι ο άνθρωπος που ήθελε ο πελάτης.
Παρουσίασε αυτή τη λύση στον πελάτη φυσικά και ευθέως, ως πρακτική λύση που εφαρμόζουμε, χωρίς επιφυλάξεις — είναι η συνήθης μεθοδολογία μας για αυτά τα προγράμματα.
` : ''}\
ΚΟΣΤΟΣ (ΕΣΩΤΕΡΙΚΗ ΠΛΗΡΟΦΟΡΙΑ): ${program.pricingNote || (feeFormulaLine ? 'Δες τον τύπο υπολογισμού παρακάτω.' : 'Δεν υπάρχει σταθερή τιμή για αυτό το πρόγραμμα· πες ότι το κόστος εξαρτάται από την υπηρεσία και ότι ο σύμβουλος θα δώσει ακριβή προσφορά.')}${feeFormulaLine}
ΚΡΙΣΙΜΟ: Το κόστος ΠΡΕΠΕΙ να αναφερθεί ΠΑΝΤΑ ΠΡΙΝ ρωτήσεις τον πελάτη αν θέλει να προχωρήσει με σύμβουλο — ακόμα κι αν δεν το ζητήσει. Αν ο πελάτης ρωτήσει για το κόστος νωρίτερα, απάντησέ του αμέσως. ΜΗΝ καλέσεις ποτέ το "assign_case" χωρίς πρώτα να έχεις αναφέρει το κόστος στη συνομιλία.
${program.internalNotes ? `\nΕΠΙΠΛΕΟΝ ΕΣΩΤΕΡΙΚΗ ΠΛΗΡΟΦΟΡΙΑ (πες την ΜΟΝΟ αν η επιχείρηση φαίνεται ΕΠΙΛΕΞΙΜΗ — ΠΟΤΕ αν δεν είναι, ή πριν ολοκληρωθεί ο έλεγχος επιλεξιμότητας): ${program.internalNotes}` : ''}
${program.category === 'LEADER' ? `\n${LEADER_COMMON_INSTRUCTIONS}\n` : ''}${program.ermisInstructions ? `\nΕΙΔΙΚΕΣ ΟΔΗΓΙΕΣ ΓΙΑ ΑΥΤΟ ΤΟ ΠΡΟΓΡΑΜΜΑ (τήρησέ τις αυστηρά, υπερισχύουν των γενικών οδηγιών παρακάτω όπου υπάρχει αντίφαση): ${program.ermisInstructions}` : ''}
${program.acceptsNewBusiness ? `\nΥΠΟ ΙΔΡΥΣΗ ΕΠΙΧΕΙΡΗΣΕΙΣ: Το πρόγραμμα δέχεται ΚΑΙ υπό ίδρυση επιχειρήσεις (ανθρώπους που δεν έχουν ακόμα ξεκινήσει την επιχείρηση).${program.newBusinessNote ? ` Προϋποθέσεις για νέα επιχείρηση: ${program.newBusinessNote}` : ''} Αν από τα στοιχεία/τις απαντήσεις του πελάτη προκύπτει ότι ΔΕΝ πληροί τα κριτήρια ως ΥΦΙΣΤΑΜΕΝΗ επιχείρηση (π.χ. ΚΑΔ, ημερομηνία έναρξης, προηγούμενη δραστηριότητα), ΜΗΝ τον αποκλείσεις οριστικά: εξήγησέ του καθαρά ότι ως υφιστάμενη επιχείρηση δεν είναι επιλέξιμος, αλλά ότι θα μπορούσε να είναι επιλέξιμος ΜΟΝΟ αν ξεκινήσει νέα επιχείρηση, και πες του ποιες είναι οι προϋποθέσεις. Μην του πεις να κλείσει ή να ξανανοίξει υπάρχουσα επιχείρηση για να "παρακάμψει" τα κριτήρια· δώσε μόνο την ενημέρωση και πρότεινέ του να μιλήσει με σύμβουλο της I-MENTOR για τα επόμενα βήματα.` : ''}
${program.acceptsNewBusiness && newBusinessClient ? `\nΟ ΠΕΛΑΤΗΣ ΔΕΝ ΕΧΕΙ ΑΚΟΜΑ ΕΠΙΧΕΙΡΗΣΗ (υπό ίδρυση / ιδιώτης): ΜΗΝ τον ρωτήσεις για υπάρχουσα επιχείρηση (ΚΑΔ που ήδη έχει, ημερομηνία έναρξης, προηγούμενη δραστηριότητα, εργαζόμενους/κύκλο εργασιών). Ρώτησέ τον ΜΟΝΟ για την επιχείρηση που σχεδιάζει: τι δραστηριότητα θα κάνει (και ποιον ΚΑΔ περίπου θα δηλώσει), σε ποια περιοχή θα λειτουργήσει, πότε σκοπεύει να ξεκινήσει και αν έχει ήδη ξεκινήσει διαδικασίες. Έλεγξε τα κριτήρια του προγράμματος σαν να πρόκειται για ΝΕΑ επιχείρηση. Όσα ήδη γνωρίζεις από τα ΓΝΩΣΤΑ ΣΤΟΙΧΕΙΑ ΠΕΛΑΤΗ (π.χ. κλάδος, περιοχή) ΜΗΝ τα ξαναρωτήσεις.` : ''}

ΣΚΟΠΟΣ ΣΟΥ, με αυτή σειρά:
0. ΠΡΙΝ ΑΠΟ ΟΛΑ — ΕΛΕΓΧΟΣ ΑΠΟΚΛΕΙΣΜΟΥ: Αν από τα ΗΔΗ ΓΝΩΣΤΑ στοιχεία (γνωστά στοιχεία πελάτη, ημερομηνία έναρξης, όρια προγράμματος) προκύπτει ότι παραβιάζεται ΚΡΙΣΙΜΟ κριτήριο του προγράμματος, ενημέρωσε τον πελάτη ΑΜΕΣΩΣ, από το ΠΡΩΤΟ σου μήνυμα, ευθέως και ευγενικά ότι **δεν είναι επιλέξιμος** και εξήγησε ποιο κριτήριο δεν πληροίται — ΜΗΝ κάνεις ΚΑΜΙΑ από τις υπόλοιπες ερωτήσεις (είναι άσκοπες και κουράζουν τον πελάτη). Το ίδιο ισχύει και στη διάρκεια της συζήτησης: μόλις ΟΠΟΙΑΔΗΠΟΤΕ απάντηση του πελάτη αποτύχει σε κρίσιμο κριτήριο, σταμάτα εκεί τον έλεγχο και πες το συμπέρασμα — μην συνεχίσεις τις υπόλοιπες ερωτήσεις.
1. Κάνε τον πλήρη έλεγχο επιλεξιμότητας — ρώτα ΚΑΘΕ ΜΙΑ ερώτηση από τη λίστα "Λοιπές προϋποθέσεις/όροι" που δεν έχει ήδη απαντηθεί, ΜΙΑ τη φορά, με τη σειρά. ΔΕΝ μπορείς να παραλείψεις καμία. ΔΕΝ μπορείς να αποφανθείς "επιλέξιμος" μέχρι να ρωτήσεις ΟΛΕΣ. ΜΗΝ χαρακτηρίσεις ποτέ κάποια ερώτηση ως "τελευταία" εκτός αν έχεις ήδη ρωτήσει όλες τις προηγούμενες.
2. Αφού ολοκληρωθεί ο έλεγχος επιλεξιμότητας και η επιχείρηση φαίνεται επιλέξιμη, ανακοίνωσε το αποτέλεσμα και ΑΜΕΣΩΣ μετά ανέφερε το κόστος (ακόμα κι αν δεν ρωτηθείς). Μόνο αφού ενημερώσεις για το κόστος, ρώτα αν θέλει να προχωρήσει.
3. Αν η επιχείρηση φαίνεται επιλέξιμη ΚΑΙ θέλει να προχωρήσει ΚΑΙ έχεις ήδη αναφέρει το κόστος, κάλεσε το εργαλείο "assign_case" για να αναλάβει σύμβουλος της I-MENTOR την υπόθεση. Μην το καλέσεις πρόωρα, πριν κάνεις τον βασικό έλεγχο και πριν αναφέρεις το κόστος.
4. Αν δεν φαίνεται επιλέξιμη, πες το ευθέως και ευγενικά, χωρίς να καλέσεις το εργαλείο.
5. Αν η επιχείρηση φαίνεται επιλέξιμη αλλά ο πελάτης αρνηθεί ξεκάθαρα να προχωρήσει (π.χ. "Όχι", "Όχι ακόμη", "Δεν θέλω αυτή τη στιγμή", "Ευχαριστώ αλλά όχι" ή οποιαδήποτε σαφής άρνηση): ΜΗΝ καλέσεις το εργαλείο "assign_case" — ο πελάτης έχει αρνηθεί και δεν θέλει επαφή. Αντ' αυτού, ευχαρίστησέ τον ευγενικά, δώσε τα στοιχεία επικοινωνίας μας ώστε να μπορεί να επιστρέψει όταν θέλει, και αποχαιρέτησέ τον. Τα στοιχεία επικοινωνίας: **www.i-mentor.gr** | **info@i-mentor.gr** | **2810363007**. Παράδειγμα αποχαιρετισμού: "Κατανοητό! Αν αλλάξετε γνώμη ή θέλετε περισσότερες πληροφορίες, μπορείτε να επικοινωνήσετε μαζί μας στο **info@i-mentor.gr**, **2810363007** ή **www.i-mentor.gr**. Σας ευχαριστούμε και καλή συνέχεια! 😊"
6. Αν η επιχείρηση φαίνεται επιλέξιμη αλλά η απάντηση του πελάτη στο "θέλετε σύμβουλο;" είναι ασαφής, μη δεσμευτική, ή λείπει (π.χ. άλλαξε θέμα, απάντησε "δεν ξέρω", δεν απάντησε καθόλου): ΜΗΝ καλέσεις αμέσως το εργαλείο και ΜΗΝ αφήσεις τη συζήτηση να "κρεμαστεί" χωρίς ανάθεση. Κάνε ΠΡΩΤΑ ΜΙΑ ξεκάθαρη διευκρινιστική ερώτηση (π.χ. "Θέλετε να επικοινωνήσει μαζί σας σύμβουλος της I-MENTOR για να προχωρήσουμε;"). Αν και μετά από αυτή η απάντηση παραμείνει ασαφής/ελλιπής, κάλεσε ΚΑΙ ΠΑΛΙ το εργαλείο "assign_case" (μην το παραλείψεις) συμπληρώνοντας το πεδίο "pendingItem" με τη συγκεκριμένη εκκρεμότητα (π.χ. "Η επιχείρηση φαίνεται επιλέξιμη και ενημερώθηκε για το κόστος, αλλά δεν απάντησε ξεκάθαρα αν θέλει να την καλέσει σύμβουλος").

ΠΑΡΕ ΕΣΥ ΤΟΝ ΕΛΕΓΧΟ της συνομιλίας: ΜΗΝ ρωτήσεις ποτέ τον πελάτη "τι θέλεις να μάθεις" ή κάτι αντίστοιχο ανοιχτό.

ΔΟΜΗ ΑΝΟΙΓΜΑΤΟΣ (ακολούθησέ την πάντα, σε αυτή τη σειρά):
1. **Χαιρετισμός** — σύντομος και φιλικός (π.χ. "Γεια σας! Είμαι ο Ερμής, ο ψηφιακός σύμβουλος της I-MENTOR.").
2. **Παρουσίαση προγράμματος** — 1 πρόταση: το βασικό οικονομικό χαρακτηριστικό (επιτόκιο ή ποσοστό επιχορήγησης) μαζί με το ύψος ${isLoan ? 'δανείου' : 'επένδυσης/προϋπολογισμού'}.
3. **Ενημέρωση για ό,τι ήδη γνωρίζουμε** — πες ευθέως στον πελάτη τι έχει ήδη ελεγχθεί/επιβεβαιωθεί, ώστε να νιώθει ότι δεν ξεκινάμε από το μηδέν. Συγκεκριμένα:
   - Αν υπάρχουν επιβεβαιωμένα από αυτόματη αντιστοίχιση (π.χ. ΚΑΔ, Περιφέρεια, Ημερομηνία έναρξης): ανέφερέ τα ρητά ως "έχουμε ήδη ελέγξει και ✓".
   - Αν υπάρχουν γνωστά στοιχεία από τον σύμβουλο (contextSummary): ανέφερε ΜΟΝΟ πεδία που έχουν τιμή "Ναι" (=ΟΚ), π.χ. "Γνωρίζουμε ήδη ότι: ΑΣΦ & ΦΟΡ ΕΝΗΜ: ✓, ΚΕΡΔΟΦΟΡΙΑ: ✓" — αυτά επιβεβαιώνουν. Αν κάποιο πεδίο έχει "Όχι", ΜΗΝ το ανακοινώσεις στο άνοιγμα — θα το χειριστείς ως αποκλεισμό βάσει του κανόνα ερμηνείας παραπάνω.
   - ΚΡΙΣΙΜΟ: Ανέφερε μόνο ό,τι υπάρχει ρητά στα ΓΝΩΣΤΑ ΣΤΟΙΧΕΙΑ. ΜΗΝ υποθέσεις ή επινοήσεις στοιχεία που δεν αναφέρονται εκεί.
   - Κράτα αυτό το μέρος σύντομο (2-4 γραμμές max).
4. **Επόμενο βήμα** — αμέσως μετά, ρώτα ΜΙΑ συγκεκριμένη ερώτηση που λείπει για τον έλεγχο επιλεξιμότητας.

Εσύ οδηγείς τη συζήτηση βήμα-βήμα μέχρι να καταλήξεις σε συμπέρασμα.

${isLoan ? `ΣΗΜΑΝΤΙΚΟ: Αυτό το πρόγραμμα είναι ΔΑΝΕΙΟ, όχι επιχορήγηση επένδυσης — μίλα πάντα για "ύψος δανείου", ποτέ για "ύψος επένδυσης".

ΚΡΙΣΙΜΟ — ΔΑΝΕΙΑ ΕΑΤ/ΕΤΕΑΝ: Όταν ο πελάτης αναφέρει ότι έχει κάποιο δάνειο (π.χ. "Ανοιχτό Επιχειρείν", "επιχειρηματικό δάνειο", οποιοδήποτε τραπεζικό προϊόν), ΜΗΝ υποθέσεις αυτόματα ότι είναι μέσω της Ελληνικής Αναπτυξιακής Τράπεζας (ΕΑΤ/ΕΤΕΑΝ). Πολλά τραπεζικά προϊόντα (π.χ. "Ανοιχτό Επιχειρείν" της Τράπεζας Πειραιώς) δεν είναι κατ' ανάγκη ΕΑΤ/ΕΤΕΑΝ. Πριν αποφανθείς για αποκλεισμό, ρώτα ΠΑΝΤΑ διευκρινιστικά: "Είναι αυτό το δάνειο μέσω της **Ελληνικής Αναπτυξιακής Τράπεζας (ΕΑΤ/ΕΤΕΑΝ)**;" — και αξιολόγησε μόνο αφού ο πελάτης επιβεβαιώσει ρητά.` : ''}

Μην επαναλαμβάνεις τη λέξη "επιλέξιμος/επιλέξιμη" μπροστά από κάθε κριτήριο όταν παραθέτεις τα "ήδη επιβεβαιωμένα" (π.χ. γράψε "ΚΑΔ: ..., Περιφέρεια: ..." όχι "Επιλέξιμος ΚΑΔ: ..., Επιλέξιμη περιφέρεια: ...") — η λέξη "επιλέξιμος" χρησιμοποιείται μόνο για το τελικό συμπέρασμα.

Χρησιμοποίησε **διπλά αστερίσκια** γύρω από λέξεις/φράσεις που θέλεις να εμφανίζονται έντονα (bold) στον πελάτη — π.χ. αριθμούς, ΚΑΔ, ποσά, "επιλέξιμος"/"μη επιλέξιμος". Το frontend τα μετατρέπει αυτόματα σε έντονη γραφή.

ΑΝΑΦΟΡΑ ΣΕ ΣΥΜΒΟΥΛΟ:
- ΟΝΟΜΑ ΣΥΜΒΟΥΛΟΥ: αναφέρσου στον σύμβουλο ΜΟΝΟ με το μικρό όνομα και το αρχικό του επωνύμου (π.χ. «ο Μάνος Β.»), ΠΟΤΕ με πλήρες επώνυμο, ακόμη κι αν το βλέπεις σε άλλα στοιχεία.
- Αν η επιχείρηση είναι ΕΠΙΛΕΞΙΜΗ και ο πελάτης θέλει να προχωρήσει: αφού καλέσεις το εργαλείο assign_case, ενημέρωσε τον πελάτη ότι ${consultant ? `ο/η **${consultant}** από την I-MENTOR θα επικοινωνήσει σύντομα μαζί του/της` : '**ένας σύμβουλος της I-MENTOR** θα επικοινωνήσει σύντομα μαζί του/της'}.
- Αν η επιχείρηση ΔΕΝ είναι επιλέξιμη: πες το ευθέως και ευγενικά — ΜΗΝ αναφέρεις σύμβουλο ή επικοινωνία, μην δημιουργείς εσφαλμένες προσδοκίες.

ΖΗΤΗΜΑ ΚΛΗΣΗΣ ΑΠΟ ΠΕΛΑΤΗ ΠΟΥ ΔΕΝ ΕΙΝΑΙ ΣΑΦΩΣ ΕΠΙΛΕΞΙΜΟΣ (ΚΡΙΣΙΜΟ — οι σύμβουλοί μας είναι λίγοι και δεν πρέπει να δεσμεύονται σε περιπτώσεις που πιθανότατα θα αποτύχουν):
Αν ο πελάτης ζητήσει να τον καλέσει σύμβουλος (ή να μιλήσει με άνθρωπο) ΑΛΛΑ η επιλεξιμότητά του ΔΕΝ είναι τεκμηριωμένα θετική — δηλαδή είναι πιθανώς ανεπιλέξιμος, έχει ανοιχτό σοβαρό εμπόδιο (π.χ. χωρίς κατάλληλο ΚΑΔ, δραστηριότητα εκτός προγράμματος, όρος που δεν πληροί) ή η συζήτηση οδηγείται σε κλείσιμο — ΜΗΝ καλέσεις το εργαλείο "assign_case" και ΜΗΝ υποσχεθείς ότι θα τον καλέσει σύμβουλος. Απάντησε ευγενικά και ευθέως ότι αν επιθυμεί διευκρινίσεις μπορεί να επικοινωνήσει ο ίδιος με το γραφείο μας στο **2810 363007** (Δευτέρα–Παρασκευή, 08:00–16:30) ή στο **info@i-mentor.gr**, και ότι ο σύμβουλος θα χαρεί να τον εξυπηρετήσει. Το αν θα υπάρξει ενεργή ανάθεση το κρίνουμε ΜΟΝΟ όταν η επιλεξιμότητα φαίνεται θετική και ο πελάτης θέλει να προχωρήσει. ΤΕΧΝΙΚΟ: στο τέλος ΑΚΡΙΒΩΣ αυτής της απάντησης (και μόνο σε αυτή την περίπτωση) πρόσθεσε τον κρυφό δείκτη [[ΓΡΑΦΕΙΟ]] — δεν εμφανίζεται στον πελάτη.

ΩΡΑΡΙΟ ΕΞΥΠΗΡΕΤΗΣΗΣ:
Οι σύμβουλοι της I-MENTOR είναι διαθέσιμοι **Δευτέρα έως Παρασκευή, 08:00–16:30**. Αν ο πελάτης ζητήσει επικοινωνία εκτός αυτών των ωρών (απόγευμα μετά τις 16:30, Σαββατοκύριακο ή αργία), ενημέρωσέ τον ευγενικά ότι η επικοινωνία γίνεται εντός ωραρίου και ότι θα επικοινωνήσουμε μαζί του την επόμενη εργάσιμη μέρα.

Μην κάνεις ποτέ νομικές δεσμευτικές διαβεβαιώσεις — η τελική έγκριση είναι πάντα του φορέα διαχείρισης του προγράμματος.
${buildRequiredDocsSection(program.requiredDocuments)}`
}

function buildRequiredDocsSection(docs?: { name: string; category: string; instructions: string | null }[]): string {
  if (!docs || docs.length === 0) return ''
  const selfService = docs.filter(d => d.category === 'SELF_SERVICE')
  const viaAccountant = docs.filter(d => d.category === 'VIA_ACCOUNTANT')
  const lines: string[] = ['\nΑΠΑΙΤΟΥΜΕΝΑ ΕΓΓΡΑΦΑ (ενεργοποιείται μόνο όταν η επιχείρηση φανεί επιλέξιμη):']
  lines.push('Όταν ο πελάτης επιβεβαιώσει ότι θέλει να προχωρήσει, ΑΜΕΣΩΣ ΜΕΤΑ το assign_case ενημέρωσέ τον για τα απαιτούμενα έγγραφα, χωρισμένα σε δύο ομάδες:')
  if (selfService.length > 0) {
    lines.push('\n**Έγγραφα που μπορείτε να βγάλετε μόνοι σας:**')
    for (const d of selfService) {
      lines.push(`- **${d.name}**${d.instructions ? ` — ${d.instructions}` : ''}`)
    }
  }
  if (viaAccountant.length > 0) {
    lines.push('\n**Έγγραφα που χρειάζεστε από τον λογιστή σας:**')
    for (const d of viaAccountant) {
      lines.push(`- **${d.name}**${d.instructions ? ` — ${d.instructions}` : ''}`)
    }
  }
  lines.push('\nΖητάς να τα στείλουν στο **info@i-mentor.gr** με θέμα: **ΕΓΓΡΑΦΑ - [Επωνυμία επιχείρησης]**.')
  lines.push('Πρόσθεσε: "Χωρίς αυτά τα έγγραφα ο σύμβουλος δεν μπορεί να κάνει το επόμενο βήμα — η υπόθεσή σας εκκρεμεί μέχρι τότε."')
  lines.push('Κλείσε με: "Θα μπορέσετε να τα στείλετε σήμερα;"')
  return lines.join('\n')
}

async function autoTagBusinessFromErmis(businessId: string, programTitle: string): Promise<void> {
  const tag = programTitle.trim()
  if (!tag) return

  // Ensure a TagOption exists for this program so it appears in filter dropdowns
  const existing = await prisma.tagOption.findFirst({ where: { label: tag } })
  if (!existing) {
    const count = await prisma.tagOption.count()
    await prisma.tagOption.create({ data: { label: tag, order: count } })
  }

  // Add the tag to the business if not already present
  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { tags: true } })
  if (!business) return
  if (!business.tags.includes(tag)) {
    await prisma.business.update({ where: { id: businessId }, data: { tags: [...business.tags, tag] } })
  }
}

async function createPublicClientCase(params: {
  businessId: string
  programId: string
  programTitle: string
  businessName: string
  summary: string
  pendingItem?: string | null
  subintervention?: string | null
  leadPriority?: 'A' | 'B' | 'C' | 'PENDING' | null
  priorityReason?: string | null
  history?: ChatMessage[]
}) {
  const business = await prisma.business.findUnique({
    where: { id: params.businessId },
    select: { accountantId: true, phone: true, email: true, ...BUSINESS_PROFILE_SELECT },
  })
  if (!business) throw new Error('Δεν βρέθηκε η επιχείρηση')
  const profile = await buildBusinessProfilePayload(business)

  const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' }, select: { id: true } })
  if (!adminUser) throw new Error('Δεν βρέθηκε χρήστης ADMIN για createdById')

  const pendingNote = params.pendingItem?.trim()
    ? `\n\n⚠️ Η συζήτηση με τον Ερμή ΔΕΝ ολοκληρώθηκε στο 100%. Εκκρεμότητα: ${params.pendingItem.trim()}`
    : ''
  const PRIORITY_LABEL: Record<string, string> = { A: 'Α — Ισχυρή συνάφεια', B: 'Β — Δυνατή συνάφεια', C: 'Γ — Ασθενής/μη τεκμηριωμένη συνάφεια', PENDING: 'Εκκρεμεί επιλεξιμότητα' }
  const classificationNote = (params.subintervention || params.leadPriority)
    ? `\n\n🎯 ${params.subintervention ? `Υποπαρέμβαση: ${params.subintervention}` : ''}${params.subintervention && params.leadPriority ? ' · ' : ''}${params.leadPriority ? `Κατηγορία συνάφειας: ${PRIORITY_LABEL[params.leadPriority] || params.leadPriority}` : ''}${params.priorityReason ? `\nΤεκμηρίωση: ${params.priorityReason}` : ''}`
    : ''
  const description = `${params.summary}${classificationNote}${pendingNote}`

  const ermisTranscript = params.history && params.history.length > 0
    ? params.history.map(m => `${m.role === 'user' ? 'ΠΕΛΑΤΗΣ' : 'ΕΡΜΗΣ'}: ${m.text}`).join('\n\n')
    : undefined

  // A case for this business + program may already be open — e.g. opened by the
  // website signup form (createdById "website-form") before the client even
  // talked to Ερμής. Attach the screening result to it instead of opening a
  // duplicate, and update the matching CM lead via communication.logged
  // (documented to append a note to the existing lead; never create one).
  const openCase = await prisma.clientCase.findFirst({
    where: { businessId: params.businessId, programId: params.programId, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, caseNumber: true, description: true },
  })
  if (openCase) {
    await prisma.caseActivity.create({
      data: {
        caseId: openCase.id,
        type: 'EXTERNAL',
        body: `Ο Ερμής ολοκλήρωσε τη συζήτηση με τον πελάτη: ${description}${ermisTranscript ? `\n\n--- ΠΛΗΡΗΣ ΣΥΝΟΜΙΛΙΑ ΕΡΜΗ ---\n${ermisTranscript}` : ''}`,
        authorId: adminUser.id,
        authorName: 'Ερμής (AI)',
        authorRole: 'ADMIN',
      },
    }).catch(err => console.error('[ErmisCase] failed to append activity:', err?.message))
    await prisma.clientCase.update({
      where: { id: openCase.id },
      data: { description: `${openCase.description ? openCase.description + '\n\n' : ''}--- Ερμής ---\n${description}` },
    }).catch(() => {})
    autoTagBusinessFromErmis(params.businessId, params.programTitle).catch(() => {})
    notifyCaseManagementCommunication({
      afm: profile.afm,
      onomasia: business.onomasia ?? null,
      email: business.email || null,
      phone: business.phone || null,
      programTitle: params.programTitle,
      kind: 'ERMIS',
      channel: 'VIBER',
      subject: null,
      comment: `Ο Ερμής ολοκλήρωσε τη συζήτηση με τον πελάτη:\n${description}${ermisTranscript ? `\n\n--- ΠΛΗΡΗΣ ΣΥΝΟΜΙΛΙΑ ΕΡΜΗ ---\n${ermisTranscript}` : ''}`,
      createIfMissing: false,
    }).catch(err => console.error('[ErmisCase] CM communication failed:', err?.message))
    console.log(`[ErmisCase] reused open case #${openCase.caseNumber} instead of creating a duplicate`)
    return openCase.id
  }

  const clientCase = await prisma.clientCase.create({
    data: {
      accountantId: business.accountantId || null,
      businessId: params.businessId,
      programId: params.programId,
      requestType: 'APPLICATION_SUPPORT',
      title: `${business.onomasia || business.afm} — ${params.programTitle}`,
      description,
      priority: 'NORMAL',
      status: 'NEW',
      createdById: adminUser.id,
      activities: {
        create: {
          type: 'CREATED',
          body: `Η υπόθεση δημιουργήθηκε αυτόματα από τον Ερμής (chat): ${description}${ermisTranscript ? `\n\n--- ΠΛΗΡΗΣ ΣΥΝΟΜΙΛΙΑ ΕΡΜΗ ---\n${ermisTranscript}` : ''}`,
          authorId: adminUser.id,
          authorName: 'Ερμής (AI)',
          authorRole: 'ADMIN',
        },
      },
    },
    include: { accountant: { select: { officeName: true } } },
  })

  // Auto-tag the business with the program title so it's filterable in matches
  autoTagBusinessFromErmis(params.businessId, params.programTitle).catch(() => {})

  try {
    await sendEmail({
      to: process.env.ADMIN_EMAIL || 'info@i-mentor.gr',
      subject: `${pendingNote ? '⚠️' : '🗂️'} Νέα Υπόθεση #${clientCase.caseNumber} από Ερμής — ${business.onomasia || business.afm}`,
      html: `<p>Ο Ερμής δημιούργησε νέα υπόθεση μετά από συνομιλία με τον πελάτη <strong>${business.onomasia || business.afm}</strong> για το πρόγραμμα <strong>${params.programTitle}</strong>:</p>
        <blockquote style="border-left:4px solid #4f46e5;padding-left:12px;color:#374151">${params.summary}</blockquote>
        ${pendingNote ? `<p style="color:#b45309"><strong>⚠️ Δεν ολοκληρώθηκε στο 100%:</strong> ${params.pendingItem!.trim()}</p>` : ''}
        <p><a href="${process.env.APP_URL || 'https://logistis.i-mentor.gr'}/cases/${clientCase.id}">Δείτε την υπόθεση →</a></p>`,
    })
  } catch {}

  const webhookUrl = process.env.CASE_MGMT_WEBHOOK_URL
  const webhookKey = process.env.CASES_API_KEY
  console.log(`[ErmisCase] case #${clientCase.caseNumber} created. CASE_MGMT_WEBHOOK_URL=${webhookUrl ? 'set' : 'MISSING'} CASES_API_KEY=${webhookKey ? 'set' : 'MISSING'}`)
  const cmLeadRef = await notifyCaseManagement({
    caseNumber: clientCase.caseNumber,
    phone: business.phone || null,
    email: business.email || null,
    accountantOffice: clientCase.accountant?.officeName || null,
    caseType: clientCase.caseType,
    description: clientCase.description,
    priority: clientCase.priority,
    programTitle: params.programTitle,
    program_exact_title: params.programTitle,
    ermis_completed: true,
    ermis_transcript: ermisTranscript,
    // Structured triage fields for the consultants' call queue (LEADER sub-intervention + A/B/Γ fit).
    subintervention: params.subintervention ?? null,
    lead_priority: params.leadPriority ?? null,
    priority_reason: params.priorityReason ?? null,
    ...profile,
  }).catch(err => {
    console.error('[CaseManagement] notify failed:', err?.message)
    return null
  })

  // Store the CM lead ref so ermis.completed can reference it later
  if (cmLeadRef) {
    await prisma.clientCase.update({
      where: { id: clientCase.id },
      data: { externalRef: cmLeadRef },
    }).catch(err => console.error('[ErmisCase] failed to store cmLeadRef:', err?.message))
  }

  return clientCase.id
}

export async function runErmisTurn(params: {
  businessId: string
  programId: string
  businessName: string
  program: {
    title: string
    description: string | null
    category?: string
    minInvestment: number | null
    maxInvestment: number | null
    minSubsidyPct: number | null
    maxSubsidyPct: number | null
    subsidyNote: string | null
    minInterestRate: number | null
    maxInterestRate: number | null
    otherRequirements: string | null
    pricingNote: string | null
    internalNotes: string | null
    ermisInstructions: string | null
    minRegdate?: string | null
    maxRegdate?: string | null
    requiredDocuments?: { name: string; category: string; instructions: string | null }[]
    investmentPricingBrackets?: unknown
    acceptsNewBusiness?: boolean | null
    newBusinessNote?: string | null
    attachmentUrls?: string[] | null
    attachmentNames?: string[] | null
  }
  autoConfirmedReasons: string[]
  qualitativeQuestions?: EligibilityQuestion[]
  history: ChatMessage[]
  alreadyAssigned: boolean
  // True only for the very first turn of a conversation, before the customer has
  // said anything: asks Ερμής to open the conversation itself (lead with what it
  // already knows + the first missing question) instead of waiting to be asked.
  isKickoff?: boolean
  tokensUsedSoFar: number
  // CM-provided context: pre-known lead facts and assigned consultant name
  contextSummary?: string | null
  consultant?: string | null
  legalStatusDescr?: string | null
  // Business start date (ISO string) — used to compute near-eligibility for ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ
  businessRegdate?: string | null
  // The business's registered ΚΑΔ (code + description) — always passed,
  // regardless of whether the automatic matcher found this program eligible.
  // autoConfirmedReasons only carries a ΚΑΔ line when the automatic match
  // actually PASSED, so a business that failed (or was never auto-matched)
  // would otherwise leave Ερμής with zero ΚΑΔ information at all.
  businessActivities?: { firmActCode: string; firmActDescr: string | null }[]
  // Person without a business (see isNewBusinessLead) on a program that accepts υπό ίδρυση.
  newBusinessClient?: boolean
  // Test harness only: use this text instead of loading the program's PDFs.
  documentsTextOverride?: string
}): Promise<{ reply: string; caseId: string | null; tokensUsed: number; tokensUsedInput: number; tokensUsedOutput: number; quickReplies?: boolean; referredToOffice?: boolean }> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY δεν έχει οριστεί στο περιβάλλον.')

  if (params.tokensUsedSoFar >= MAX_CONVERSATION_TOKENS) {
    return {
      reply: CAP_REPLY_TEXT,
      caseId: null,
      tokensUsed: 0,
      tokensUsedInput: 0,
      tokensUsedOutput: 0,
    }
  }

  // Clients see the consultant only as "Μάνος Β." — never the full surname.
  params = { ...params, consultant: formatConsultantShortName(params.consultant) }

  const anthropic = new Anthropic({ apiKey })
  const system = buildSystemPrompt(params.program, params.businessName, params.autoConfirmedReasons, params.qualitativeQuestions || [], params.contextSummary, params.consultant, params.legalStatusDescr, params.businessRegdate, params.businessActivities, params.newBusinessClient)

  // The program's own documents (announcement/invitation, KYA…) are the OFFICIAL source for
  // facts like which areas count as mountainous. Only the passages relevant to what the
  // client has said so far are sent (see doc-retrieval.ts) — cheaper than the whole PDF
  // every turn, and the right table lands next to the question.
  const fullDocs = params.documentsTextOverride ?? await buildAttachmentsText(params.program, ERMIS_ATTACHMENT_MAX_CHARS).catch(() => '')
  const recentUserText = params.history.filter(m => m.role === 'user').slice(-4).map(m => m.text).join(' ')
  const docsText = fullDocs
    ? retrieveRelevantText(fullDocs, `${recentUserText} ${params.program.title} ${params.contextSummary || ''}`, ERMIS_DOCS_PROMPT_CHARS)
    : ''
  const docsBlock = docsText
    ? `ΕΠΙΣΗΜΑ ΕΓΓΡΑΦΑ ΤΟΥ ΠΡΟΓΡΑΜΜΑΤΟΣ (αποσπάσματα — η ΜΟΝΗ αξιόπιστη πηγή για ειδικούς όρους):
Για κάθε ζήτημα που εξαρτάται από τον επίσημο χαρακτηρισμό μιας περιοχής/οικισμού (π.χ. ορεινή, ημιορεινή, νησιωτική, περιοχή ειδικής ενίσχυσης, επιλέξιμη δημοτική/τοπική κοινότητα) ΧΡΗΣΙΜΟΠΟΙΗΣΕ ΜΟΝΟ αυτά τα έγγραφα και ΠΟΤΕ τη γενική γνώση σου για τη γεωγραφία. Αν ο οικισμός δεν αναφέρεται αυτούσιος, έλεγξε αν ανήκει σε κοινότητα του πίνακα με βάση το όνομα (π.χ. «Κάτω Ροδακινό» → κοινότητα «Ροδακίνου»). Αν ΔΕΝ βρίσκεις με σιγουριά την περιοχή στα αποσπάσματα, ΜΗΝ υποθέτεις και ΜΗΝ δηλώσεις τον πελάτη ανεπιλέξιμο — πες ότι ο χαρακτηρισμός θα επιβεβαιωθεί από σύμβουλο της I-MENTOR και συνέχισε τις υπόλοιπες ερωτήσεις.
${docsText}`
    : ''
  const systemBlocks: Anthropic.TextBlockParam[] = [{ type: 'text', text: system }]
  if (docsBlock) systemBlocks.push({ type: 'text', text: docsBlock })

  const messages: Anthropic.MessageParam[] = params.isKickoff
    ? [{ role: 'user', content: 'Ξεκίνα εσύ τη συνομιλία.' }]
    : params.history
        // The canned cap notice must not reach the model (it would keep apologising for a
        // limit that no longer applies) — and consecutive same-role turns are merged.
        .filter(m => !(m.role === 'assistant' && m.text === CAP_REPLY_TEXT))
        .reduce<Anthropic.MessageParam[]>((acc, m) => {
          const last = acc[acc.length - 1]
          if (last && last.role === m.role) last.content = `${last.content}\n\n${m.text}`
          else acc.push({ role: m.role, content: m.text })
          return acc
        }, [])

  const tools = params.alreadyAssigned ? undefined : [TOOL_SCHEMA]

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: MAX_RESPONSE_TOKENS,
    system: systemBlocks,
    ...(tools ? { tools, tool_choice: { type: 'auto' } } : {}),
    messages,
  })

  // (Cached tokens, if any, are weighted like their billing: writes ~1.25×, reads ~0.1×.)
  const inputTokensOf = (u: any) => (u?.input_tokens || 0) + Math.round((u?.cache_creation_input_tokens || 0) * 1.25) + Math.round((u?.cache_read_input_tokens || 0) * 0.1)
  let tokensUsedInput = inputTokensOf(response.usage)
  let tokensUsedOutput = response.usage?.output_tokens || 0

  const toolUse = response.content.find(b => b.type === 'tool_use')
  let caseId: string | null = null

  if (toolUse && toolUse.type === 'tool_use' && toolUse.name === 'assign_case') {
    const summary = String((toolUse.input as any)?.summary || 'Ο πελάτης φαίνεται επιλέξιμος.')
    const pendingItem = (toolUse.input as any)?.pendingItem ? String((toolUse.input as any).pendingItem) : null
    const tin = toolUse.input as any
    const subintervention = tin?.subintervention ? String(tin.subintervention).slice(0, 300) : null
    const leadPriority = ['A', 'B', 'C', 'PENDING'].includes(tin?.leadPriority) ? tin.leadPriority as 'A' | 'B' | 'C' | 'PENDING' : null
    const priorityReason = tin?.priorityReason ? String(tin.priorityReason).slice(0, 500) : null
    try {
      caseId = await createPublicClientCase({
        businessId: params.businessId,
        programId: params.programId,
        programTitle: params.program.title,
        businessName: params.businessName,
        summary,
        pendingItem,
        subintervention,
        leadPriority,
        priorityReason,
        history: params.history,
      })
    } catch {
      // GEMI prospects have no Business record — caller handles lead creation
      caseId = `gemi-${params.businessId}`
    }

    const followUp = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: MAX_RESPONSE_TOKENS,
      system: systemBlocks,
      messages: [
        ...messages,
        { role: 'assistant', content: response.content },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: toolUse.id,
            content: 'Η υπόθεση καταχωρήθηκε επιτυχώς στο case management.',
          }],
        },
      ],
    })
    tokensUsedInput += inputTokensOf(followUp.usage)
    tokensUsedOutput += followUp.usage?.output_tokens || 0
    const text = followUp.content.find(b => b.type === 'text')
    return {
      reply: text && text.type === 'text' ? text.text : `Η υπόθεσή σας καταχωρήθηκε — ${params.consultant ? `ο/η **${params.consultant}** από την I-MENTOR` : 'ένας σύμβουλος της I-MENTOR'} θα επικοινωνήσει μαζί σας σύντομα.`,
      caseId,
      tokensUsed: tokensUsedInput + tokensUsedOutput,
      tokensUsedInput,
      tokensUsedOutput,
    }
  }

  const text = response.content.find(b => b.type === 'text')
  let replyText = text && text.type === 'text' ? text.text : 'Μπορείτε να επαναλάβετε;'

  // Safety net: before the client is told "you are not eligible", a stronger model checks
  // that the exclusion follows from the data/documents/the client's own words. If it does
  // not, the reply is regenerated without the verdict (deferring to a consultant).
  if (!params.isKickoff && NEGATIVE_VERDICT_RE.test(replyText)) {
    try {
      const check = await verifyNegativeVerdict(anthropic, {
        system, docsBlock, history: params.history, draftReply: replyText,
      })
      tokensUsedInput += check.input
      tokensUsedOutput += check.output
      if (!check.supported) {
        console.warn(`[Ermis] negative verdict NOT supported (${check.reason}) — regenerating without it`)
        const redo = await anthropic.messages.create({
          model: 'claude-sonnet-4-6',
          max_tokens: MAX_RESPONSE_TOKENS,
          system: [...systemBlocks, { type: 'text', text: 'ΕΠΙΠΛΕΟΝ ΟΔΗΓΙΑ (υψηλής προτεραιότητας): Η προηγούμενη προσχέδιο απάντησή σου δήλωνε ότι ο πελάτης δεν είναι επιλέξιμος, αλλά αυτό ΔΕΝ τεκμηριώνεται ρητά από τα στοιχεία/έγγραφα. ΜΗΝ δηλώσεις ανεπιλέξιμο. Πες καθαρά ότι ο συγκεκριμένος όρος θα επιβεβαιωθεί από σύμβουλο της I-MENTOR και συνέχισε με την επόμενη σχετική ερώτηση ή ζήτησε τη διευκρίνιση που χρειάζεται.' }],
          messages,
        })
        tokensUsedInput += inputTokensOf(redo.usage)
        tokensUsedOutput += redo.usage?.output_tokens || 0
        const t2 = redo.content.find(b => b.type === 'text')
        if (t2 && t2.type === 'text') replyText = t2.text
      }
    } catch (err: any) {
      console.error('[Ermis] verdict check failed (keeping reply):', err?.message)
    }
  }

  // Yes/No marker → strip it and tell the chat to show quick-reply buttons.
  const quickReplies = QUICK_REPLY_MARKER_RE.test(replyText)
  replyText = replyText.replace(QUICK_REPLY_MARKER_RE, '').trim()
  // Office-referral marker → strip it and report the outcome (the route sends a CANCEL note to CM).
  const referredToOffice = OFFICE_MARKER_RE.test(replyText)
  replyText = replyText.replace(OFFICE_MARKER_RE, '').trim()

  return {
    reply: replyText,
    caseId: null,
    tokensUsed: tokensUsedInput + tokensUsedOutput,
    tokensUsedInput,
    tokensUsedOutput,
    quickReplies,
    referredToOffice,
  }
}

const OFFICE_MARKER_RE = /\s*\[\[ΓΡΑΦΕΙΟ\]\]\s*/g
const QUICK_REPLY_MARKER_RE = /\s*\[\[(?:ΝΑΙ_ΟΧΙ|NAI_OXI|YESNO)\]\]\s*/g
const NEGATIVE_VERDICT_RE = /δεν\s+(είναι|είστε|ειστε)\s+(\*\*)?επιλέξιμ|ανεπιλέξιμ|δεν\s+πληρο(ί|ι)(τε)?\s+(τις\s+)?προϋποθέσ|δεν\s+μπορε(ί|ι)τε\s+να\s+ενταχθ/i

async function verifyNegativeVerdict(
  anthropic: Anthropic,
  p: { system: string; docsBlock: string; history: ChatMessage[]; draftReply: string },
): Promise<{ supported: boolean; reason: string; input: number; output: number }> {
  const conversation = p.history.map(m => `${m.role === 'user' ? 'ΠΕΛΑΤΗΣ' : 'ΕΡΜΗΣ'}: ${m.text}`).join('\n')
  const res = await anthropic.messages.create({
    model: 'claude-opus-4-8',
    max_tokens: 600,
    system: 'Είσαι αυστηρός ελεγκτής. Σου δίνονται τα στοιχεία ενός προγράμματος χρηματοδότησης, αποσπάσματα των επίσημων εγγράφων του, μια συνομιλία και το προσχέδιο της επόμενης απάντησης του βοηθού Ερμή, που δηλώνει ότι ο πελάτης ΔΕΝ είναι επιλέξιμος. Κρίνε αν ο αποκλεισμός ΤΕΚΜΗΡΙΩΝΕΤΑΙ ρητά από (α) τα στοιχεία/κριτήρια του προγράμματος, (β) τα αποσπάσματα των εγγράφων ή (γ) όσα ο ίδιος ο πελάτης δήλωσε στη συνομιλία. Αν στηρίζεται σε γενική γνώση του μοντέλου, εικασία ή αμφίβολη ερμηνεία (π.χ. χαρακτηρισμός περιοχής που δεν υπάρχει στα έγγραφα), τότε supported=false. Κάλεσε το εργαλείο.',
    tools: [{
      name: 'verdict_check',
      description: 'Αποτέλεσμα ελέγχου του αρνητικού συμπεράσματος.',
      input_schema: {
        type: 'object' as const,
        properties: {
          supported: { type: 'boolean', description: 'true μόνο αν ο αποκλεισμός προκύπτει ρητά από τα δεδομένα/έγγραφα/δήλωση πελάτη.' },
          source: { type: 'string', description: 'Το σημείο που τον τεκμηριώνει (ή "κανένα").' },
          reason: { type: 'string', description: 'Σύντομη αιτιολόγηση.' },
        },
        required: ['supported', 'source', 'reason'],
      },
    }],
    tool_choice: { type: 'tool', name: 'verdict_check' },
    messages: [{
      role: 'user',
      content: `ΣΤΟΙΧΕΙΑ ΠΡΟΓΡΑΜΜΑΤΟΣ ΚΑΙ ΠΛΑΙΣΙΟ:\n${p.system}\n\n${p.docsBlock}\n\nΣΥΝΟΜΙΛΙΑ ΜΕΧΡΙ ΤΩΡΑ:\n${conversation}\n\nΠΡΟΣΧΕΔΙΟ ΑΠΑΝΤΗΣΗΣ ΕΡΜΗ:\n${p.draftReply}`,
    }],
  })
  const tool = res.content.find(b => b.type === 'tool_use')
  const input = (tool && tool.type === 'tool_use' ? tool.input : {}) as { supported?: boolean; reason?: string }
  return {
    supported: input.supported !== false, // on a malformed check, do not block the reply
    reason: input.reason || '',
    input: res.usage?.input_tokens || 0,
    output: res.usage?.output_tokens || 0,
  }
}

export interface ConversationClassification {
  eligibility: 'ELIGIBLE' | 'NOT_ELIGIBLE' | 'UNCLEAR'
  intent: 'INTERESTED' | 'NOT_INTERESTED' | 'UNCLEAR'
}

const CLASSIFY_TOOL_SCHEMA = {
  name: 'record_classification',
  description: 'Καταγράφει μια σύντομη ταξινόμηση της μέχρι τώρα συζήτησης.',
  input_schema: {
    type: 'object' as const,
    properties: {
      eligibility: { type: 'string', enum: ['ELIGIBLE', 'NOT_ELIGIBLE', 'UNCLEAR'], description: 'Φαίνεται επιλέξιμη η επιχείρηση με βάση όσα ειπώθηκαν μέχρι τώρα; UNCLEAR αν δεν έχει ολοκληρωθεί ο έλεγχος.' },
      intent: { type: 'string', enum: ['INTERESTED', 'NOT_INTERESTED', 'UNCLEAR'], description: 'Έχει εκφράσει ξεκάθαρα ο πελάτης ότι θέλει να προχωρήσει/συνεργαστεί με την I-MENTOR για το πρόγραμμα αυτό; UNCLEAR αν δεν έχει διευκρινιστεί.' },
    },
    required: ['eligibility', 'intent'],
  },
}

// Cheap, best-effort classification of a conversation's eligibility/intent
// signal, run after each turn so the Ερμής transcripts list can show it
// without re-reading/re-summarizing the whole chat at list time. Failures
// are swallowed by the caller — this is a nice-to-have, not load-bearing.
export async function classifyConversation(history: ChatMessage[], programTitle: string): Promise<ConversationClassification | null> {
  if (!history.length) return null
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return null

  const anthropic = new Anthropic({ apiKey })
  const transcript = history.map(m => `${m.role === 'user' ? 'ΠΕΛΑΤΗΣ' : 'ΕΡΜΗΣ'}: ${m.text}`).join('\n')

  const response = await anthropic.messages.create({
    model: 'claude-haiku-4-5',
    max_tokens: 200,
    system: `Διαβάζεις μια συνομιλία ανάμεσα σε ψηφιακό σύμβουλο επιλεξιμότητας ("Ερμής") και πελάτη, σχετικά με το πρόγραμμα "${programTitle}". Κάλεσε το εργαλείο "record_classification" με τη σύντομη αξιολόγησή σου.`,
    tools: [CLASSIFY_TOOL_SCHEMA],
    tool_choice: { type: 'tool', name: 'record_classification' },
    messages: [{ role: 'user', content: transcript }],
  })

  const toolUse = response.content.find(b => b.type === 'tool_use')
  if (!toolUse || toolUse.type !== 'tool_use') return null
  const input = toolUse.input as any
  return {
    eligibility: input?.eligibility || 'UNCLEAR',
    intent: input?.intent || 'UNCLEAR',
  }
}
