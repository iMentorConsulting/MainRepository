import Link from 'next/link'
import { redirect } from 'next/navigation'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

export const dynamic = 'force-dynamic'

function ErrorBox({ title, text }: { title: string; text: string }) {
  return (
    <div className="max-w-lg mx-auto mt-16 bg-white border border-red-200 rounded-xl p-6">
      <h1 className="text-lg font-semibold text-red-700 mb-2">{title}</h1>
      <p className="text-sm text-gray-700 mb-4">{text}</p>
      <Link href="/businesses" className="text-sm text-indigo-600 hover:underline">← Πίσω στις επιχειρήσεις</Link>
    </div>
  )
}

// Deep link from the LEADER Google Sheet:
//   /leader/continue?afm=012345678&document_id=DOCUMENT_ID
// → the business with that ΑΦΜ (leaderDoc opens the «Ενημέρωση & Επόμενα Βήματα»
// email with the PDF attached), or the new-business form with the ΑΦΜ prefilled.
export default async function LeaderContinuePage({ searchParams }: { searchParams: { afm?: string; document_id?: string } }) {
  const session = await auth()
  if (!session || (session.user.role !== 'ADMIN' && session.user.role !== 'CONSULTANT')) {
    return <ErrorBox title="Μη επιτρεπτή πρόσβαση" text="Η λειτουργία αυτή είναι διαθέσιμη μόνο σε συμβούλους και διαχειριστές." />
  }
  const afm = (searchParams.afm || '').trim()
  const documentId = (searchParams.document_id || '').trim()
  if (!/^\d{9}$/.test(afm) || !documentId) {
    return <ErrorBox title="Μη έγκυρος σύνδεσμος" text="Ο σύνδεσμος πρέπει να περιέχει ΑΦΜ 9 ψηφίων και document_id." />
  }
  const doc = await prisma.leaderEvaluationDocument.findUnique({ where: { id: documentId }, select: { id: true, afm: true, service: true } })
  if (!doc) return <ErrorBox title="Δεν βρέθηκε το έγγραφο" text="Το PDF της ανάλυσης δεν υπάρχει στο Logistis. Αποθηκεύστε ξανά την αξιολόγηση στο Sheet." />
  if (doc.afm !== afm) return <ErrorBox title="Ασυμφωνία ΑΦΜ" text="Το ΑΦΜ του συνδέσμου δεν συμφωνεί με το ΑΦΜ του εγγράφου." />

  const business = await prisma.business.findUnique({ where: { afm }, select: { id: true } })
  if (business) redirect(`/businesses/${business.id}?leaderDoc=${encodeURIComponent(doc.id)}`)
  redirect(`/businesses/new?afm=${afm}&leaderDoc=${encodeURIComponent(doc.id)}&service=${encodeURIComponent(doc.service)}`)
}
