'use client'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useSession, signOut } from 'next-auth/react'
import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { LayoutDashboard, Users, Building2, Zap, Target, Send, CreditCard, Percent, Inbox, BarChart3, Settings, LogOut, Globe, Mail, Phone, TrendingUp, X, MessageSquare, ListChecks, FileText, BellRing, History, ClipboardList, Scale, Gavel, Megaphone, Webhook, Search, ClipboardCheck } from 'lucide-react'

interface NavItem {
  href: string
  label: string
  icon: React.ElementType
  adminOnly: boolean
  consultantOk?: boolean
  hideFor?: string[]
}

// Sidebar menu, organised in sections (a section with no visible items is hidden).
const navGroups: { title: string | null; items: NavItem[] }[] = [
  {
    title: null,
    items: [
      { href: '/', label: 'Dashboard', icon: LayoutDashboard, adminOnly: false },
    ],
  },
  {
    title: 'Πελάτες & Δίκτυο',
    items: [
      { href: '/businesses', label: 'Επιχειρήσεις μου', icon: Building2, adminOnly: false },
      { href: '/accountants', label: 'Λογιστές', icon: Users, adminOnly: true },
      { href: '/invitations', label: 'Προσκλήσεις', icon: Mail, adminOnly: true },
    ],
  },
  {
    title: 'Προγράμματα',
    items: [
      { href: '/programs', label: 'Επιχορηγούμενα Προγράμματα', icon: Zap, adminOnly: false },
      { href: '/matches', label: 'Matches', icon: Target, adminOnly: false },
      { href: '/notify-matches', label: 'Custom Ειδοποιήσεις', icon: BellRing, adminOnly: true },
    ],
  },
  {
    title: 'Υποθέσεις',
    items: [
      { href: '/cases', label: 'Αναθέσεις Προγραμμάτων', icon: ClipboardList, adminOnly: false },
      { href: '/exodikastikos', label: 'Αναθέσεις Εξωδικαστικού', icon: Scale, adminOnly: false },
      { href: '/ptoxeusi', label: 'Αναθέσεις Πτώχευσης', icon: Gavel, adminOnly: false },
      { href: '/microcredits-questionnaires', label: 'Ερωτηματολόγια Μικροπιστώσεων', icon: ClipboardCheck, adminOnly: true, consultantOk: true },
      { href: '/ermis-transcripts', label: 'Συζητήσεις με τον Ερμή', icon: MessageSquare, adminOnly: true, consultantOk: true },
    ],
  },
  {
    title: 'Επικοινωνία',
    items: [
      { href: '/chat', label: 'Επικοινωνία με i-Mentor', icon: MessageSquare, adminOnly: false },
      { href: '/campaigns', label: 'Ενημερώσεις προς Πελάτες', icon: Send, adminOnly: false, hideFor: ['CONSULTANT'] },
      { href: '/templates', label: 'Πρότυπα Μηνυμάτων', icon: FileText, adminOnly: true },
    ],
  },
  {
    title: 'Οικονομικά',
    items: [
      { href: '/payments', label: 'Πληρωμές', icon: CreditCard, adminOnly: true },
      { href: '/commissions', label: 'Προμήθειες', icon: Percent, adminOnly: false, hideFor: ['CONSULTANT'] },
      { href: '/reports', label: 'Αναφορές', icon: BarChart3, adminOnly: false, hideFor: ['CONSULTANT'] },
      { href: '/analytics', label: 'Αναλυτικά', icon: TrendingUp, adminOnly: true },
    ],
  },
  {
    title: 'Παρακολούθηση',
    items: [
      { href: '/audit-log', label: 'Καταγραφή Ενεργειών', icon: History, adminOnly: true },
      { href: '/webhook-logs', label: 'Webhook Logs', icon: Webhook, adminOnly: true },
      { href: '/businesses-log', label: 'Εισαγωγές Επιχειρήσεων', icon: Building2, adminOnly: true },
      { href: '/aade-lookups', label: 'Αναζητήσεις ΑΑΔΕ', icon: Search, adminOnly: true },
    ],
  },
  {
    title: 'Ρυθμίσεις & Εργαλεία',
    items: [
      { href: '/wordpress', label: 'WordPress Templates', icon: Globe, adminOnly: true },
      { href: '/program-documents', label: 'Λεξικό Εγγράφων', icon: FileText, adminOnly: true },
      { href: '/criteria', label: 'Πρόσθετα Κριτήρια', icon: ListChecks, adminOnly: true },
      { href: '/settings', label: 'Ρυθμίσεις', icon: Settings, adminOnly: true },
    ],
  },
]

const gemiNavItems = [
  { href: '/gemi/businesses', label: 'Επιχειρήσεις', icon: Building2 },
  { href: '/gemi/matches', label: 'Ταιριάσματα', icon: Target },
  { href: '/gemi/campaigns', label: 'Καμπάνιες', icon: Megaphone },
  { href: '/gemi/campaigns/templates', label: 'Πρότυπα Email', icon: Mail },
]

function splitLogoName(name: string): [string, string] {
  const words = name.trim().split(/\s+/)
  if (words.length <= 1) return [words[0] || '', '']
  const mid = Math.ceil(words.length / 2)
  return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')]
}

function TextLogo({ name }: { name: string }) {
  const [line1, line2] = splitLogoName(name)
  return (
    <div className="text-center py-1 w-full">
      <div
        className="text-white leading-none"
        style={{ fontFamily: '"Arial Narrow", "Arial Black", Arial, sans-serif', fontWeight: 900, fontSize: '22px', letterSpacing: '-0.5px', fontStretch: 'condensed' }}
      >
        {line1}
      </div>
      {line2 && (
        <div
          className="text-white leading-none mt-1"
          style={{ fontFamily: '"Arial Narrow", "Arial Black", Arial, sans-serif', fontWeight: 900, fontSize: '18px', letterSpacing: '-0.5px', fontStretch: 'condensed', opacity: 0.88 }}
        >
          {line2}
        </div>
      )}
      <div className="mt-2.5 mx-auto h-0.5 w-10 rounded-full" style={{ background: 'linear-gradient(90deg, #4f46e5, #7c3aed)' }} />
    </div>
  )
}

interface SidebarProps {
  open: boolean
  onClose: () => void
}

export function Sidebar({ open, onClose }: SidebarProps) {
  const pathname = usePathname()
  const { data: session } = useSession()
  const role = session?.user?.role
  const isAdmin = role === 'ADMIN'
  const isConsultant = role === 'CONSULTANT'
  const accountantId = (session?.user as any)?.accountantId
  const visibleGroups = navGroups
    .map(g => ({ ...g, items: g.items.filter(i => (!i.adminOnly || isAdmin || (isConsultant && i.consultantOk)) && !i.hideFor?.includes(role as string)) }))
    .filter(g => g.items.length > 0)
  const officeHref = !isAdmin && !isConsultant && accountantId ? `/accountants/${accountantId}` : null
  const [logoUrl, setLogoUrl] = useState<string | null>(null)
  const [accountantLogoUrl, setAccountantLogoUrl] = useState<string | null>(null)
  const [accountantOfficeName, setAccountantOfficeName] = useState<string | null>(null)

  useEffect(() => {
    fetch('/api/settings/logo')
      .then(r => r.json())
      .then(d => setLogoUrl(d.imentorLogoUrl || null))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!accountantId) return
    fetch(`/api/accountants/${accountantId}`)
      .then(r => r.json())
      .then(d => {
        setAccountantLogoUrl(d.logoUrl || null)
        setAccountantOfficeName(d.officeName || null)
      })
      .catch(() => {})
  }, [accountantId])

  // Close sidebar on route change (mobile)
  useEffect(() => {
    onClose()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname])

  return (
    <>
      {/* Mobile backdrop */}
      {open && (
        <div
          className="fixed inset-0 bg-black/50 z-40 md:hidden"
          onClick={onClose}
          aria-hidden="true"
        />
      )}

      <aside className={cn(
        'fixed left-0 top-0 h-full w-64 bg-slate-900 border-r border-slate-800 flex flex-col z-50 shadow-xl print:hidden',
        'transition-transform duration-300 ease-in-out',
        open ? 'translate-x-0' : '-translate-x-full md:translate-x-0'
      )}>
        {/* Brand accent bar at very top */}
        <div className="h-1 w-full flex-shrink-0" style={{background: 'linear-gradient(90deg, #4f46e5, #7c3aed, #4f46e5)'}} />

        {/* Logo */}
        <div className="px-5 pt-5 pb-5 border-b border-slate-800 relative">
          {/* Mobile close button */}
          <button
            onClick={onClose}
            className="md:hidden absolute top-4 right-4 p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
            aria-label="Κλείσιμο μενού"
          >
            <X size={18} />
          </button>

          <Link href="/" className="block">
            <div className="flex flex-col items-center gap-2 py-2 mb-4">
              {accountantLogoUrl ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img src={accountantLogoUrl} alt="Accountant" className="max-h-32 max-w-[200px] w-auto object-contain drop-shadow-lg" />
              ) : accountantOfficeName ? (
                <TextLogo name={accountantOfficeName} />
              ) : logoUrl ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img src={logoUrl} alt="I-MENTOR" className="max-h-24 max-w-[180px] w-auto object-contain drop-shadow-lg" />
              ) : (
                <div className="flex flex-col items-center gap-1.5">
                  <div className="flex items-center gap-2.5">
                    <div className="w-11 h-11 rounded-xl flex items-center justify-center flex-shrink-0"
                      style={{background: 'linear-gradient(135deg, #4f46e5, #7c3aed)'}}>
                      <Zap className="w-5 h-5 text-white" />
                    </div>
                    <span className="text-2xl font-bold text-white tracking-tight">I-MENTOR</span>
                  </div>
                  <span className="text-[10px] text-slate-500 tracking-widest uppercase font-medium">Accountant Portal</span>
                </div>
              )}
            </div>
            {/* Contact info */}
            <div className="space-y-1.5 bg-slate-800/60 rounded-xl px-3 py-3">
              <a href="https://www.i-mentor.gr" target="_blank" rel="noopener noreferrer"
                className="flex items-center gap-2 text-[11px] text-slate-400 hover:text-indigo-300 transition-colors">
                <Globe className="w-3 h-3 flex-shrink-0 text-indigo-400" />
                www.i-mentor.gr
              </a>
              <a href="mailto:info@i-mentor.gr"
                className="flex items-center gap-2 text-[11px] text-slate-400 hover:text-indigo-300 transition-colors">
                <Mail className="w-3 h-3 flex-shrink-0 text-indigo-400" />
                info@i-mentor.gr
              </a>
              <a href="tel:+302810363007"
                className="flex items-center gap-2 text-base font-bold text-emerald-400 hover:text-emerald-300 transition-colors">
                <Phone className="w-4 h-4 flex-shrink-0 text-emerald-400" />
                2810 363007
              </a>
            </div>
          </Link>
        </div>

        {/* Role badge */}
        <div className="px-4 pt-3 pb-1">
          <span className={cn(
            'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium',
            isAdmin ? 'bg-indigo-500/20 text-indigo-300' : isConsultant ? 'bg-emerald-500/20 text-emerald-300' : 'bg-violet-500/20 text-violet-300'
          )}>
            <span className={cn('w-1.5 h-1.5 rounded-full', isAdmin ? 'bg-indigo-500' : isConsultant ? 'bg-emerald-500' : 'bg-violet-500')} />
            {isAdmin ? 'Administrator' : isConsultant ? 'Σύμβουλος I-MENTOR' : 'Λογιστής'}
          </span>
        </div>

        {/* Nav */}
        <nav className="flex-1 px-3 py-2 space-y-0.5 overflow-y-auto">
          {visibleGroups.map(group => (
            <div key={group.title || 'top'}>
              {group.title && (
                <div className="pt-4 pb-1 px-3">
                  <span className="text-[10px] font-semibold uppercase tracking-widest text-slate-500">{group.title}</span>
                </div>
              )}
              {group.items.map(item => {
                const Icon = item.icon
                const isActive = pathname === item.href || (item.href !== '/' && pathname.startsWith(item.href))
                return (
                  <Link key={item.href} href={item.href}
                    className={cn(
                      'flex items-center gap-3 px-3 py-2 rounded-xl text-sm font-medium transition-all duration-150',
                      isActive
                        ? 'bg-indigo-500/15 text-indigo-300'
                        : 'text-slate-400 hover:bg-slate-800 hover:text-white'
                    )}>
                    <Icon className={cn('w-4 h-4 flex-shrink-0', isActive ? 'text-indigo-300' : 'text-slate-500')} />
                    {item.label}
                    {isActive && <div className="ml-auto w-1.5 h-1.5 rounded-full bg-indigo-500" />}
                  </Link>
                )
              })}
            </div>
          ))}
          {(isAdmin || isConsultant) && (
            <>
              <div className="pt-3 pb-1 px-3 flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-amber-400 flex-shrink-0" />
                <span className="text-[10px] font-semibold uppercase tracking-widest text-amber-400/80">ΓΕΜΗ Αγορά</span>
              </div>
              {(isAdmin ? gemiNavItems : gemiNavItems.filter(i => ['/gemi/businesses', '/gemi/matches'].includes(i.href))).map(item => {
                const Icon = item.icon
                const isActive = pathname === item.href || pathname.startsWith(item.href + '/')
                return (
                  <Link key={item.href} href={item.href}
                    className={cn(
                      'flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all duration-150',
                      isActive
                        ? 'bg-indigo-500/15 text-indigo-300'
                        : 'text-slate-400 hover:bg-slate-800 hover:text-white'
                    )}>
                    <Icon className={cn('w-4 h-4 flex-shrink-0', isActive ? 'text-indigo-300' : 'text-slate-500')} />
                    {item.label}
                    {isActive && <div className="ml-auto w-1.5 h-1.5 rounded-full bg-indigo-500" />}
                  </Link>
                )
              })}
            </>
          )}
          {officeHref && (
            <Link href={officeHref}
              className={cn(
                'flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all duration-150',
                pathname === officeHref
                  ? 'bg-indigo-500/15 text-indigo-300'
                  : 'text-slate-400 hover:bg-slate-800 hover:text-white'
              )}>
              <Building2 className={cn('w-4 h-4 flex-shrink-0', pathname === officeHref ? 'text-indigo-300' : 'text-slate-500')} />
              Το Λογιστικό μου Γραφείο
            </Link>
          )}
        </nav>

        {/* User */}
        <div className="p-4 border-t border-slate-800">
          <div className="flex items-center gap-3 px-3 py-2 rounded-xl bg-slate-800 mb-2">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center text-xs font-bold text-white flex-shrink-0"
              style={{background: 'linear-gradient(135deg, #4f46e5, #7c3aed)'}}>
              {session?.user?.name?.[0]?.toUpperCase() || 'U'}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-semibold text-white truncate">{session?.user?.name}</p>
              <p className="text-xs text-slate-500 truncate">{session?.user?.email}</p>
            </div>
          </div>
          <button onClick={() => signOut({ callbackUrl: '/login' })}
            className="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-slate-400 hover:text-red-400 hover:bg-red-500/10 transition-all duration-150 text-xs font-medium">
            <LogOut className="w-3.5 h-3.5" />
            Αποσύνδεση
          </button>
          <div className="flex gap-3 px-3 pt-1 flex-wrap">
            <Link href="/security" className="text-[10px] text-slate-400 hover:text-slate-600">Ασφάλεια</Link>
            <Link href="/privacy" className="text-[10px] text-slate-400 hover:text-slate-600">Απόρρητο</Link>
            <Link href="/terms" className="text-[10px] text-slate-400 hover:text-slate-600">Όροι</Link>
          </div>
        </div>
      </aside>
    </>
  )
}
