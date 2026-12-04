import { useState, useEffect } from 'react'
import { Outlet, NavLink, useNavigate, useLocation } from 'react-router-dom'
import {
  HomeIcon,
  FolderOpenIcon,
  ViewColumnsIcon,
  UsersIcon,
  ArrowDownTrayIcon,
  ArrowRightOnRectangleIcon,
  Bars3Icon,
  XMarkIcon,
  KeyIcon,
  ExclamationCircleIcon,
  TableCellsIcon,
  GlobeAltIcon,
  AdjustmentsHorizontalIcon,
  ClipboardDocumentListIcon,
  ChartBarIcon,
  ChartBarSquareIcon,
  CalendarDaysIcon,
  DocumentArrowUpIcon,
  DocumentTextIcon,
  BanknotesIcon,
  CloudArrowUpIcon,
  BellAlertIcon,
  ChatBubbleLeftRightIcon,
  ChevronDownIcon,
  UserPlusIcon,
  BookOpenIcon,
} from '@heroicons/react/24/outline'
import { changePassword, getMyPayrollTargets } from '../api'
import toast from 'react-hot-toast'
import PortalAssignmentAlert from './PortalAssignmentAlert'
import AutoAssignNotification from './AutoAssignNotification'
import InboxNotifier from './InboxNotifier'
import { useInbox } from '../inboxStore'

// Sidebar structure: sections (collapsible), then items.  adminOnly items are hidden for consultants.
const navSections = [
  { key: 'top', items: [
    { to: '/', label: 'Dashboard', Icon: HomeIcon, exact: true, adminOnly: true },
  ] },
  { key: 'work', title: 'Καθημερινή εργασία', items: [
    { to: '/inbox', label: 'Εισερχόμενα', Icon: ChatBubbleLeftRightIcon, badge: 'inbox' },
    { to: '/workview', label: 'Γρήγορη Εργασία', Icon: TableCellsIcon },
    { to: '/leads', label: 'Leads', Icon: UserPlusIcon },
    { to: '/cases', label: 'Υποθέσεις', Icon: FolderOpenIcon },
    { to: '/kanban', label: 'Pipeline', Icon: ViewColumnsIcon },
    { to: '/worklists', label: 'Εκκρεμείς Εργασίες', Icon: ClipboardDocumentListIcon },
    { to: '/calendar', label: 'Ημερολόγιο', Icon: CalendarDaysIcon },
    { to: '/calls', label: 'Κλήσεις', Icon: ChatBubbleLeftRightIcon },
  ] },
  { key: 'analytics', title: 'Αναλύσεις', items: [
    { to: '/analytics', label: 'Αναλυτικά', Icon: ChartBarIcon },
    { to: '/leads-stats', label: 'Leads — Στατιστικά', Icon: ChartBarSquareIcon, adminOnly: true },
    { to: '/lead-activity', label: 'Επεξεργασία leads', Icon: ChartBarSquareIcon, adminOnly: true },
    { to: '/revenue', label: 'Προβλέψεις Εισπράξεων', Icon: BanknotesIcon, adminOnly: true },
  ] },
  { key: 'leads', title: 'Leads — Αυτοματισμοί', items: [
    { to: '/lead-assignment-rules', label: 'Κανόνες Ανάθεσης', Icon: AdjustmentsHorizontalIcon, adminOnly: true },
    { to: '/auto-messages', label: 'Αυτόματα μηνύματα', Icon: DocumentTextIcon, adminOnly: true },
    { to: '/followup', label: 'Αυτόματο Follow-up', Icon: BellAlertIcon, adminOnly: true },
    { to: '/review-cancelled', label: 'Έλεγχος ακυρώσεων', Icon: ExclamationCircleIcon, adminOnly: true },
  ] },
  { key: 'sources', title: 'Leads — Πηγές', items: [
    { to: '/meta-ads', label: 'Meta Lead Ads', Icon: GlobeAltIcon, adminOnly: true },
    { to: '/webhook-config', label: 'Webhook Φόρμες', Icon: GlobeAltIcon, adminOnly: true },
    { to: '/import', label: 'Εισαγωγή Sheet', Icon: ArrowDownTrayIcon, adminOnly: true },
    { to: '/leads-config', label: 'Ρυθμίσεις Sheets', Icon: AdjustmentsHorizontalIcon, adminOnly: true },
  ] },
  { key: 'portal', title: 'Πύλη Πελάτη', items: [
    { to: '/portal-broadcast', label: 'Αποστολή', Icon: GlobeAltIcon, adminOnly: true },
    { to: '/portal-documents', label: 'Έγγραφα', Icon: DocumentArrowUpIcon, adminOnly: true },
  ] },
  { key: 'library', title: 'Πρότυπα & Βιβλιοθήκες', items: [
    { to: '/message-templates', label: 'Πρότυπα Μηνυμάτων', Icon: DocumentTextIcon },
    { to: '/doc-library', label: 'Βιβλιοθήκη Δικαιολογητικών', Icon: BookOpenIcon },
    { to: '/service-types-admin', label: 'Τύποι Υπηρεσιών', Icon: AdjustmentsHorizontalIcon, adminOnly: true },
    { to: '/pipeline-admin', label: 'Διαχ. Pipeline', Icon: AdjustmentsHorizontalIcon },
    { to: '/status-notifications', label: 'Ειδοποιήσεις Status', Icon: BellAlertIcon, adminOnly: true },
  ] },
  { key: 'admin', title: 'Διαχείριση', items: [
    { to: '/users', label: 'Χρήστες', Icon: UsersIcon, adminOnly: true },
    { to: '/backup', label: 'Αντίγραφα Ασφαλείας', Icon: CloudArrowUpIcon, adminOnly: true },
  ] },
]

function ChangePasswordModal({ onClose }) {
  const [form, setForm] = useState({ current_password: '', new_password: '', confirm: '' })
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (form.new_password !== form.confirm) {
      toast.error('Οι νέοι κωδικοί δεν ταιριάζουν')
      return
    }
    setLoading(true)
    try {
      await changePassword(form.current_password, form.new_password)
      toast.success('Ο κωδικός άλλαξε επιτυχώς')
      onClose()
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Σφάλμα αλλαγής κωδικού')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-md">
        <div className="p-6 border-b flex items-center justify-between">
          <h2 className="text-lg font-bold text-gray-900">Αλλαγή Κωδικού</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600">
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Τρέχων Κωδικός</label>
            <input
              type="password"
              required
              value={form.current_password}
              onChange={e => setForm(f => ({ ...f, current_password: e.target.value }))}
              className="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Νέος Κωδικός</label>
            <input
              type="password"
              required
              minLength={6}
              value={form.new_password}
              onChange={e => setForm(f => ({ ...f, new_password: e.target.value }))}
              className="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Επιβεβαίωση Νέου Κωδικού</label>
            <input
              type="password"
              required
              value={form.confirm}
              onChange={e => setForm(f => ({ ...f, confirm: e.target.value }))}
              className="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
          </div>
          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} className="flex-1 btn-secondary">Άκυρο</button>
            <button type="submit" disabled={loading} className="flex-1 btn-primary">
              {loading ? 'Αποθήκευση...' : 'Αποθήκευση'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export default function Layout({ auth, onLogout }) {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [showPwModal, setShowPwModal] = useState(false)
  const [showUserMenu, setShowUserMenu] = useState(false)
  const navigate = useNavigate()
  const inbox = useInbox()

  const isAdmin = auth.user?.role === 'admin'
  const location = useLocation()
  const sections = navSections
    .map(sec => ({ ...sec, items: sec.items.filter(i => !i.adminOnly || isAdmin) }))
    .filter(sec => sec.items.length > 0)
  const [collapsed, setCollapsed] = useState(() => {
    try { return JSON.parse(localStorage.getItem('cm_nav_collapsed') || '{}') } catch { return {} }
  })
  const toggleSection = (key) => setCollapsed(c => {
    const n = { ...c, [key]: !c[key] }
    try { localStorage.setItem('cm_nav_collapsed', JSON.stringify(n)) } catch { /* ignore */ }
    return n
  })
  const itemActive = (it) => it.exact ? location.pathname === it.to : (location.pathname === it.to || location.pathname.startsWith(it.to + '/'))
  const [payroll, setPayroll] = useState(null)
  useEffect(() => { getMyPayrollTargets().then(setPayroll).catch(() => {}) }, [])

  return (
    <div className="min-h-screen bg-gray-50 flex">
      <PortalAssignmentAlert />
      <AutoAssignNotification />
      <InboxNotifier />
      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-64 bg-[#1e3a5f] text-white flex flex-col transition-transform duration-300
          ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'} lg:translate-x-0 lg:static lg:flex`}
      >
        {/* Logo */}
        <div className="flex items-center gap-3 px-4 py-4 border-b border-white/10">
          <img src="/logo-white.png" alt="iMentor" className="h-24 w-auto object-contain" />
          <button
            className="ml-auto lg:hidden text-white/60 hover:text-white"
            onClick={() => setSidebarOpen(false)}
          >
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
          {sections.map(sec => {
            const hasActive = sec.items.some(itemActive)
            const open = !sec.title || !collapsed[sec.key] || hasActive
            const sectionUnread = sec.items.some(i => i.badge === 'inbox') ? inbox.unread_total : 0
            return (
              <div key={sec.key} className={sec.title ? 'mt-2' : ''}>
                {sec.title && (
                  <button type="button" onClick={() => toggleSection(sec.key)}
                    className="w-full flex items-center gap-2 px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-white/40 hover:text-white/70">
                    <span>{sec.title}</span>
                    {!open && sectionUnread > 0 && <span className="min-w-[16px] text-center text-[10px] font-bold bg-red-500 text-white rounded-full px-1 normal-case">{sectionUnread}</span>}
                    <ChevronDownIcon className={`w-3 h-3 ml-auto transition-transform ${open ? '' : '-rotate-90'}`} />
                  </button>
                )}
                {open && sec.items.map(({ to, label, Icon, exact, badge }) => (
                  <NavLink
                    key={to}
                    to={to}
                    end={exact}
                    onClick={() => setSidebarOpen(false)}
                    className={({ isActive }) =>
                      `flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors
                       ${isActive
                         ? 'bg-white/15 text-white'
                         : 'text-white/70 hover:bg-white/10 hover:text-white'}`
                    }
                  >
                    <Icon className="w-5 h-5 shrink-0" />
                    {label}
                    {badge === 'inbox' && inbox.unread_total > 0 && (
                      <span className="ml-auto min-w-[20px] text-center text-[11px] font-bold bg-red-500 text-white rounded-full px-1.5 py-0.5">{inbox.unread_total}</span>
                    )}
                  </NavLink>
                ))}
              </div>
            )
          })}
        </nav>

        {/* Payroll target — subtle sidebar widget */}
        {payroll?.found && payroll.data && (() => {
          const d = payroll.data
          const pct = Math.min(d.achievement_pct ?? 0, 100)
          const barColor = pct >= 100 ? 'bg-green-400' : pct >= 75 ? 'bg-blue-300' : pct >= 50 ? 'bg-yellow-300' : 'bg-red-400'
          const fmtEur = n => new Intl.NumberFormat('el-GR', { style: 'currency', currency: 'EUR', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(n || 0)
          return (
            <div className="mx-3 mb-2 px-3 py-2.5 rounded-lg bg-white/5">
              <div className="text-[10px] text-white/40 uppercase tracking-wider mb-1.5">Στόχος {payroll.month_name}</div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-xs text-white/60">{fmtEur(d.sales_to_date)} <span className="text-white/30">/ {fmtEur(d.target)}</span></span>
                <span className={`text-xs font-bold ${pct >= 75 ? 'text-white/90' : 'text-red-400'}`}>{(d.achievement_pct ?? 0).toFixed(1)}%</span>
              </div>
              <div className="h-1 bg-white/10 rounded-full overflow-hidden">
                <div className={`h-1 rounded-full transition-all ${barColor}`} style={{ width: `${pct}%` }} />
              </div>
              {(d.new_sales != null || d.implementation != null) && (
                <div className="flex gap-3 mt-1.5 text-[10px] text-white/40">
                  {d.new_sales != null && <span>Νέες: {fmtEur(d.new_sales)}</span>}
                  {d.implementation != null && <span>Υλοπ.: {fmtEur(d.implementation)}</span>}
                </div>
              )}
            </div>
          )
        })()}

        {/* User info */}
        <div className="px-4 py-4 border-t border-white/10">
          <div className="relative">
            <button
              onClick={() => setShowUserMenu(p => !p)}
              className="w-full flex items-center gap-3 px-3 py-2 rounded-lg hover:bg-white/10 transition-colors text-left"
            >
              <div className="w-8 h-8 bg-blue-400 rounded-full flex items-center justify-center text-sm font-bold shrink-0">
                {auth.user?.full_name?.[0] || 'U'}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium truncate">{auth.user?.full_name}</div>
                <div className="text-xs text-blue-300">{auth.user?.role === 'admin' ? 'Διαχειριστής' : 'Agent'}</div>
              </div>
            </button>
            {showUserMenu && (
              <div className="absolute bottom-full left-0 right-0 mb-1 bg-white rounded-lg shadow-lg border py-1 text-gray-700">
                <button
                  onClick={() => { setShowPwModal(true); setShowUserMenu(false) }}
                  className="w-full flex items-center gap-2 px-4 py-2 text-sm hover:bg-gray-50"
                >
                  <KeyIcon className="w-4 h-4" /> Αλλαγή Κωδικού
                </button>
                <button
                  onClick={onLogout}
                  className="w-full flex items-center gap-2 px-4 py-2 text-sm text-red-600 hover:bg-red-50"
                >
                  <ArrowRightOnRectangleIcon className="w-4 h-4" /> Αποσύνδεση
                </button>
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* Overlay for mobile */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-30 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Main content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Topbar */}
        <header className="bg-white border-b px-4 py-3 flex items-center gap-4 sticky top-0 z-20">
          <button
            className="lg:hidden text-gray-500 hover:text-gray-700"
            onClick={() => setSidebarOpen(true)}
          >
            <Bars3Icon className="w-6 h-6" />
          </button>
          <div className="flex-1" />
          <div className="text-sm text-gray-500">
            {new Date().toLocaleDateString('el-GR', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6 overflow-auto">
          <Outlet />
        </main>
      </div>

      {showPwModal && <ChangePasswordModal onClose={() => setShowPwModal(false)} />}
    </div>
  )
}
