'use client'
import { useEffect, useState, useCallback, useRef } from 'react'
import { useSession } from 'next-auth/react'
import Link from 'next/link'
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Table, TableHead, TableBody, TableRow, Th, Td } from '@/components/ui/table'
import { formatDate } from '@/lib/utils'
import {
  Percent,
  Clock,
  CheckCircle,
  Banknote,
  XCircle,
  Plus,
  ExternalLink,
  Check,
} from 'lucide-react'

function formatEur(cents: number) {
  return (cents / 100).toLocaleString('el-GR', { style: 'currency', currency: 'EUR' })
}

const statusLabel: Record<string, string> = {
  PENDING: 'Σε Εκκρεμότητα',
  APPROVED: 'Εγκεκριμένη',
  PAID: 'Πληρωμένη',
  CANCELLED: 'Ακυρωμένη',
}

const statusVariant: Record<string, any> = {
  PENDING: 'secondary',
  APPROVED: 'info',
  PAID: 'success',
  CANCELLED: 'danger',
}

const stageLabel: Record<string, string> = {
  APPLICATION: 'Αμοιβή Αίτησης',
  IMPLEMENTATION: 'Αμοιβή Υλοποίησης',
}

// ─── Searchable business combobox ───────────────────────────────────────────
function BusinessCombobox({
  value,
  onChange,
}: {
  value: string
  onChange: (id: string, name: string) => void
}) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<any[]>([])
  const [open, setOpen] = useState(false)
  const [displayName, setDisplayName] = useState('')
  const [loading, setLoading] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  useEffect(() => {
    if (!query || query.length < 2) { setResults([]); return }
    setLoading(true)
    const timer = setTimeout(() => {
      fetch(`/api/businesses?search=${encodeURIComponent(query)}&limit=15`)
        .then(r => r.json())
        .then(d => { setResults(Array.isArray(d) ? d : d.businesses || []); setOpen(true) })
        .catch(() => setResults([]))
        .finally(() => setLoading(false))
    }, 300)
    return () => clearTimeout(timer)
  }, [query])

  function select(b: any) {
    const name = b.onomasia || b.commercialTitle || b.afm
    setDisplayName(name)
    setQuery('')
    setResults([])
    setOpen(false)
    onChange(b.id, name)
  }

  function clear() {
    setDisplayName('')
    setQuery('')
    setResults([])
    onChange('', '')
  }

  return (
    <div ref={ref} className="relative">
      {value && displayName ? (
        <div className="flex items-center gap-2 border border-blue-400 bg-blue-50 rounded-lg px-3 py-2 text-sm">
          <span className="flex-1 text-gray-800 font-medium truncate">{displayName}</span>
          <button type="button" onClick={clear} className="text-gray-400 hover:text-red-500 shrink-0 text-xs">✕</button>
        </div>
      ) : (
        <div className="relative">
          <input
            type="text"
            value={query}
            onChange={e => { setQuery(e.target.value); setOpen(true) }}
            onFocus={() => query.length >= 2 && setOpen(true)}
            placeholder="Αναζητήστε με επωνυμία ή ΑΦΜ…"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500 pr-8"
          />
          {loading && (
            <span className="absolute right-2 top-2.5 w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
          )}
        </div>
      )}
      {open && results.length > 0 && (
        <div className="absolute z-50 top-full mt-1 left-0 right-0 bg-white border border-gray-200 rounded-lg shadow-lg max-h-56 overflow-y-auto">
          {results.map((b: any) => (
            <button
              key={b.id}
              type="button"
              onMouseDown={() => select(b)}
              className="w-full text-left px-3 py-2.5 hover:bg-blue-50 transition-colors"
            >
              <div className="text-sm font-medium text-gray-800">{b.onomasia || b.commercialTitle || '—'}</div>
              <div className="text-xs text-gray-400">{b.afm}{b.accountant ? ` · ${b.accountant.officeName}` : ''}</div>
            </button>
          ))}
        </div>
      )}
      {open && query.length >= 2 && results.length === 0 && !loading && (
        <div className="absolute z-50 top-full mt-1 left-0 right-0 bg-white border border-gray-200 rounded-lg shadow-lg px-3 py-3 text-sm text-gray-400">
          Δεν βρέθηκαν επιχειρήσεις
        </div>
      )}
    </div>
  )
}

// ─── Modal for creating implementation commission ────────────────────────────
function ImplementationModal({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: () => void
}) {
  const [accountants, setAccountants] = useState<any[]>([])
  const [policies, setPolicies] = useState<any[]>([])
  const [form, setForm] = useState({
    businessId: '',
    businessName: '',
    accountantId: '',
    grossAmount: '',
    commissionPolicyId: '',
    notes: '',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    Promise.all([
      fetch('/api/accountants').then(r => r.json()),
      fetch('/api/commissions/policies?active=true').then(r => r.json()),
    ]).then(([a, p]) => {
      setAccountants(Array.isArray(a) ? a : a.accountants || [])
      setPolicies(Array.isArray(p) ? p : [])
    })
  }, [])

  const implPolicies = policies.filter((p: any) => p.appliesToImplementation)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!form.businessId || !form.accountantId || !form.grossAmount) {
      setError('Συμπληρώστε όλα τα υποχρεωτικά πεδία')
      return
    }
    setSaving(true)
    setError('')
    const res = await fetch('/api/commissions/implementation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        businessId: form.businessId,
        accountantId: form.accountantId,
        grossAmount: Math.round(parseFloat(form.grossAmount) * 100),
        commissionPolicyId: form.commissionPolicyId || undefined,
        notes: form.notes || undefined,
      }),
    })
    if (res.ok) {
      onCreated()
      onClose()
    } else {
      const data = await res.json()
      setError(data.error || 'Σφάλμα δημιουργίας')
    }
    setSaving(false)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg mx-4 p-6">
        <h2 className="text-lg font-bold text-gray-900 mb-4">Νέα Προμήθεια Υλοποίησης</h2>
        {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
        <form onSubmit={submit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Επιχείρηση *</label>
            <BusinessCombobox
              value={form.businessId}
              onChange={(id, name) => setForm(f => ({ ...f, businessId: id, businessName: name }))}
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Λογιστής *</label>
            <select
              value={form.accountantId}
              onChange={e => setForm(f => ({ ...f, accountantId: e.target.value }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              <option value="">Επιλέξτε λογιστή</option>
              {accountants.map((a: any) => (
                <option key={a.id} value={a.id}>{a.officeName} - {a.contactPerson}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Ποσό Πελάτη (€) *</label>
            <input
              type="number"
              step="0.01"
              min="0"
              value={form.grossAmount}
              onChange={e => setForm(f => ({ ...f, grossAmount: e.target.value }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
              placeholder="π.χ. 500.00"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Πολιτική Προμήθειας</label>
            <select
              value={form.commissionPolicyId}
              onChange={e => setForm(f => ({ ...f, commissionPolicyId: e.target.value }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              <option value="">Χωρίς πολιτική (χειροκίνητη)</option>
              {implPolicies.map((p: any) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Σημειώσεις</label>
            <textarea
              value={form.notes}
              onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
              rows={2}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
          <div className="flex justify-end gap-3 pt-2">
            <Button type="button" variant="outline" onClick={onClose}>Ακύρωση</Button>
            <Button type="submit" disabled={saving}>
              {saving ? 'Αποθήκευση...' : 'Δημιουργία'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── Main Page ───────────────────────────────────────────────────────────────
export default function CommissionsPage() {
  const { data: session } = useSession()
  const isAdmin = session?.user?.role === 'ADMIN'

  const [commissions, setCommissions] = useState<any[]>([])
  const [summary, setSummary] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState('')
  const [stageFilter, setStageFilter] = useState('')
  const [accountantFilter, setAccountantFilter] = useState('')
  const [accountants, setAccountants] = useState<any[]>([])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [showImplModal, setShowImplModal] = useState(false)
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null)
  const [processing, setProcessing] = useState<string | null>(null)

  function showToast(msg: string, type: 'success' | 'error' = 'success') {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 3500)
  }

  const load = useCallback(async () => {
    setLoading(true)
    const params = new URLSearchParams()
    if (statusFilter) params.set('status', statusFilter)
    if (stageFilter) params.set('stage', stageFilter)
    if (accountantFilter) params.set('accountantId', accountantFilter)
    const [commRes, sumRes] = await Promise.all([
      fetch(`/api/commissions?${params}`),
      fetch('/api/commissions/summary'),
    ])
    const [commData, sumData] = await Promise.all([commRes.json(), sumRes.json()])
    setCommissions(Array.isArray(commData) ? commData : [])
    setSummary(sumData)
    setLoading(false)
  }, [statusFilter, stageFilter, accountantFilter])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    if (isAdmin) {
      fetch('/api/accountants').then(r => r.json()).then(d => {
        setAccountants(Array.isArray(d) ? d : d.accountants || [])
      })
    }
  }, [isAdmin])

  async function approveOne(id: string) {
    setProcessing(id)
    const res = await fetch(`/api/commissions/${id}/approve`, { method: 'POST' })
    if (res.ok) {
      showToast('Η προμήθεια εγκρίθηκε!')
      setCommissions(prev => prev.map(c => c.id === id ? { ...c, status: 'APPROVED' } : c))
    } else {
      showToast('Σφάλμα έγκρισης', 'error')
    }
    setProcessing(null)
  }

  async function payOne(id: string) {
    setProcessing(id)
    const res = await fetch(`/api/commissions/${id}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    if (res.ok) {
      showToast('Η προμήθεια σημειώθηκε ως πληρωμένη!')
      setCommissions(prev => prev.map(c => c.id === id ? { ...c, status: 'PAID' } : c))
    } else {
      showToast('Σφάλμα πληρωμής', 'error')
    }
    setProcessing(null)
  }

  async function bulkApprove() {
    if (selectedIds.size === 0) return
    const res = await fetch('/api/commissions/bulk-approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: Array.from(selectedIds) }),
    })
    if (res.ok) {
      const data = await res.json()
      showToast(`${data.approved} προμήθειες εγκρίθηκαν!`)
      setSelectedIds(new Set())
      load()
    } else {
      showToast('Σφάλμα μαζικής έγκρισης', 'error')
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleSelectAll() {
    const pending = commissions.filter(c => c.status === 'PENDING').map(c => c.id)
    if (pending.every(id => selectedIds.has(id))) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(pending))
    }
  }

  const pendingCommissions = commissions.filter(c => c.status === 'PENDING')

  return (
    <div className="space-y-6">
      {/* Toast */}
      {toast && (
        <div className={`fixed top-4 right-4 z-50 px-5 py-3 rounded-lg shadow-lg text-white text-sm font-medium transition-all ${toast.type === 'success' ? 'bg-green-600' : 'bg-red-600'}`}>
          {toast.msg}
        </div>
      )}

      {showImplModal && (
        <ImplementationModal onClose={() => setShowImplModal(false)} onCreated={load} />
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Προμήθειες</h1>
          <p className="text-gray-500 mt-1">
            {isAdmin ? 'Διαχείριση προμηθειών λογιστών' : 'Οι προμήθειές σας'}
          </p>
        </div>
        {isAdmin && (
          <div className="flex gap-2">
            <Link href="/commissions/policies">
              <Button variant="outline" size="sm">Πολιτικές Προμηθειών</Button>
            </Link>
            <Button onClick={() => setShowImplModal(true)}>
              <Plus size={16} className="mr-2" />
              Νέα Προμήθεια Υλοποίησης
            </Button>
          </div>
        )}
      </div>

      {/* Stats */}
      {summary && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-yellow-50 rounded-lg flex items-center justify-center">
                <Clock size={20} className="text-yellow-600" />
              </div>
              <div>
                <div className="text-2xl font-bold text-gray-900">{summary.pending.count}</div>
                <div className="text-xs text-gray-500">Σε Εκκρεμότητα</div>
                <div className="text-xs font-medium text-yellow-600">{formatEur(summary.pending.amount)}</div>
              </div>
            </div>
          </div>
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center">
                <CheckCircle size={20} className="text-blue-600" />
              </div>
              <div>
                <div className="text-2xl font-bold text-gray-900">{summary.approved.count}</div>
                <div className="text-xs text-gray-500">Εγκεκριμένες</div>
                <div className="text-xs font-medium text-blue-600">{formatEur(summary.approved.amount)}</div>
              </div>
            </div>
          </div>
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-green-50 rounded-lg flex items-center justify-center">
                <Banknote size={20} className="text-green-600" />
              </div>
              <div>
                <div className="text-2xl font-bold text-gray-900">{summary.paid.count}</div>
                <div className="text-xs text-gray-500">{isAdmin ? 'Πληρωμένες' : 'Ολοκληρωμένες'}</div>
                <div className="text-xs font-medium text-green-600">{formatEur(summary.paid.amount)}</div>
              </div>
            </div>
          </div>
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-red-50 rounded-lg flex items-center justify-center">
                <XCircle size={20} className="text-red-500" />
              </div>
              <div>
                <div className="text-2xl font-bold text-gray-900">{summary.cancelled.count}</div>
                <div className="text-xs text-gray-500">Ακυρωμένες</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Accountant: monthly chart */}
      {!isAdmin && summary?.monthly && (
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
          <h2 className="text-sm font-semibold text-gray-700 mb-4">Μηνιαίες Αμοιβές (τελευταίοι 12 μήνες)</h2>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={summary.monthly.map((m: any) => ({
              name: m.month.slice(5) + '/' + m.month.slice(0, 4),
              amount: m.amount / 100,
            }))}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="name" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} tickFormatter={(v) => `€${v}`} />
              <Tooltip formatter={(v: any) => [`€${Number(v).toFixed(2)}`, 'Αμοιβή']} />
              <Bar dataKey="amount" fill="#2563eb" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* Admin: top accountants */}
      {isAdmin && summary?.topAccountants?.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
          <h2 className="text-sm font-semibold text-gray-700 mb-3">Κορυφαίοι Λογιστές (σύνολο αμοιβών)</h2>
          <div className="space-y-2">
            {summary.topAccountants.map((item: any) => (
              <div key={item.accountant?.id} className="flex items-center justify-between text-sm">
                <span className="text-gray-700">{item.accountant?.officeName} – {item.accountant?.contactPerson}</span>
                <span className="font-semibold text-blue-700">{formatEur(item.totalAmount)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap gap-3 items-center">
        <select
          value={statusFilter}
          onChange={e => setStatusFilter(e.target.value)}
          className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
        >
          <option value="">Όλες οι καταστάσεις</option>
          {Object.entries(statusLabel).map(([v, l]) => (
            <option key={v} value={v}>{l}</option>
          ))}
        </select>
        <select
          value={stageFilter}
          onChange={e => setStageFilter(e.target.value)}
          className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
        >
          <option value="">Όλα τα στάδια</option>
          {Object.entries(stageLabel).map(([v, l]) => (
            <option key={v} value={v}>{l}</option>
          ))}
        </select>
        {isAdmin && (
          <select
            value={accountantFilter}
            onChange={e => setAccountantFilter(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
          >
            <option value="">Όλοι οι λογιστές</option>
            {accountants.map((a: any) => (
              <option key={a.id} value={a.id}>{a.officeName}</option>
            ))}
          </select>
        )}
        {isAdmin && selectedIds.size > 0 && (
          <Button size="sm" onClick={bulkApprove} className="ml-auto">
            <Check size={14} className="mr-1" />
            Έγκριση {selectedIds.size} επιλεγμένων
          </Button>
        )}
      </div>

      {/* Table */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
        {loading ? (
          <div className="flex items-center justify-center h-48">
            <div className="animate-spin w-8 h-8 border-4 border-blue-800 border-t-transparent rounded-full" />
          </div>
        ) : (
          <Table>
            <TableHead>
              <TableRow>
                {isAdmin && (
                  <Th>
                    <input
                      type="checkbox"
                      checked={pendingCommissions.length > 0 && pendingCommissions.every(c => selectedIds.has(c.id))}
                      onChange={toggleSelectAll}
                      className="rounded"
                    />
                  </Th>
                )}
                {isAdmin && <Th>Λογιστής</Th>}
                <Th>Επιχείρηση</Th>
                <Th>Υπηρεσία</Th>
                <Th>Στάδιο</Th>
                <Th>Αμοιβή Πελάτη</Th>
                <Th>Προμήθεια</Th>
                <Th>Κατάσταση</Th>
                <Th>Ημερομηνία</Th>
                {!isAdmin && <Th>Τιμολόγιο</Th>}
                <Th>Ενέργειες</Th>
              </TableRow>
            </TableHead>
            <TableBody>
              {commissions.length === 0 ? (
                <TableRow>
                  <Td colSpan={isAdmin ? 10 : 9} className="text-center text-gray-400 py-8">
                    Δεν βρέθηκαν προμήθειες
                  </Td>
                </TableRow>
              ) : (
                commissions.map(c => (
                  <TableRow key={c.id}>
                    {isAdmin && (
                      <Td>
                        {c.status === 'PENDING' && (
                          <input
                            type="checkbox"
                            checked={selectedIds.has(c.id)}
                            onChange={() => toggleSelect(c.id)}
                            className="rounded"
                          />
                        )}
                      </Td>
                    )}
                    {isAdmin && (
                      <Td>
                        <div className="text-sm font-medium">{c.accountant?.officeName}</div>
                        <div className="text-xs text-gray-400">{c.accountant?.contactPerson}</div>
                      </Td>
                    )}
                    <Td>
                      <div className="text-sm font-medium">{c.business?.onomasia || c.business?.afm}</div>
                      <div className="text-xs text-gray-400">{c.business?.afm}</div>
                    </Td>
                    <Td className="text-sm text-gray-600">
                      {c.paymentRequest?.service?.name || '—'}
                    </Td>
                    <Td>
                      <Badge variant={c.stage === 'APPLICATION' ? 'info' : 'secondary'}>
                        {stageLabel[c.stage]}
                      </Badge>
                    </Td>
                    <Td className="text-sm font-medium text-gray-900">{formatEur(c.grossAmount)}</Td>
                    <Td className="text-sm font-bold text-blue-700">{formatEur(c.commissionAmount)}</Td>
                    <Td>
                      <Badge variant={statusVariant[c.status]}>{statusLabel[c.status]}</Badge>
                    </Td>
                    <Td className="text-sm text-gray-500">{formatDate(c.createdAt)}</Td>
                    {!isAdmin && (
                      <Td>
                        {c.externalInvoiceUrl ? (
                          <a
                            href={c.externalInvoiceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center gap-1 text-blue-600 hover:underline text-xs"
                          >
                            {c.externalInvoiceNo || 'Τιμολόγιο'}
                            <ExternalLink size={12} />
                          </a>
                        ) : c.externalInvoiceNo ? (
                          <span className="text-xs text-gray-600">{c.externalInvoiceNo}</span>
                        ) : (
                          <span className="text-xs text-gray-400">—</span>
                        )}
                      </Td>
                    )}
                    <Td>
                      <div className="flex items-center gap-1">
                        <Link href={`/commissions/${c.id}`}>
                          <button className="p-1.5 rounded hover:bg-gray-100 text-gray-500" title="Λεπτομέρειες">
                            <ExternalLink size={14} />
                          </button>
                        </Link>
                        {isAdmin && c.status === 'PENDING' && (
                          <button
                            onClick={() => approveOne(c.id)}
                            disabled={processing === c.id}
                            className="p-1.5 rounded hover:bg-blue-50 text-blue-600 disabled:opacity-50 text-xs font-medium"
                            title="Έγκριση"
                          >
                            <Check size={14} />
                          </button>
                        )}
                        {isAdmin && c.status === 'APPROVED' && (
                          <button
                            onClick={() => payOne(c.id)}
                            disabled={processing === c.id}
                            className="p-1.5 rounded hover:bg-green-50 text-green-600 disabled:opacity-50"
                            title="Σήμανση ως Πληρωμένη"
                          >
                            <Banknote size={14} />
                          </button>
                        )}
                      </div>
                    </Td>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        )}
      </div>
    </div>
  )
}
