// Owner report statement: gross → OTA commissions → management fee → net → net before VAT → expenses → profit
const pct = (v) => `${Number(v || 0).toLocaleString('el-GR', { maximumFractionDigits: 2 })}%`

function Line({ label, hint, value, fmt, kind = 'plain' }) {
  const styles = {
    plain: 'text-gray-800',
    minus: 'text-red-600',
    subtotal: 'text-gray-900 font-semibold',
    key: 'text-blue-800 font-bold',
  }
  return (
    <div className={`flex items-baseline justify-between gap-4 px-4 py-2.5 ${kind === 'subtotal' ? 'bg-gray-50 border-t border-gray-200' : ''} ${kind === 'key' ? 'bg-blue-50/70 border-t border-blue-100' : ''}`}>
      <div className="min-w-0">
        <p className={`text-sm ${kind === 'subtotal' || kind === 'key' ? 'font-semibold text-gray-900' : 'text-gray-700'}`}>{label}</p>
        {hint && <p className="text-[11px] text-gray-500">{hint}</p>}
      </div>
      <p className={`text-sm tabular-nums whitespace-nowrap ${styles[kind]}`}>{kind === 'minus' ? `−${fmt(value)}` : fmt(value)}</p>
    </div>
  )
}

export function OwnerStatement({ s, fmt }) {
  const vatPct = (s.vat_rate ?? 0.13) * 100
  const profitOk = s.owner_profit >= 0
  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-gray-200 overflow-hidden bg-white">
        <Line label="Μεικτά Έσοδα" hint="Σύνολο κρατήσεων όπως πληρώθηκαν" value={s.total_revenue} fmt={fmt} />
        <Line label="Προμήθειες Πλατφορμών (OTA)" hint="Airbnb, Booking κ.λπ." value={s.total_commission} fmt={fmt} kind="minus" />
        <Line label={`Αμοιβή Διαχείρισης (${pct(s.management_fee_percent)})`} hint="Επί των μεικτών εσόδων" value={s.management_fee} fmt={fmt} kind="minus" />
        <Line label="Καθαρά Έσοδα" value={s.net_after_fees} fmt={fmt} kind="subtotal" />
        <Line label={`Καθαρά Έσοδα προ ΦΠΑ ${pct(vatPct)}`} hint={`Καθαρά ÷ ${(1 + vatPct / 100).toLocaleString('el-GR')} · ΦΠΑ ${fmt(s.vat)}`} value={s.net_ex_vat} fmt={fmt} kind="key" />
        <Line label="Έξοδα Μονάδων" value={s.total_expenses} fmt={fmt} kind="minus" />
        <Line label="Δανειακές Υποχρεώσεις" hint="Δόσεις του μήνα" value={s.total_loan_payments ?? 0} fmt={fmt} kind="minus" />
      </div>
      <div className={`rounded-xl border-2 p-4 flex items-center justify-between ${profitOk ? 'bg-green-50 border-green-300' : 'bg-red-50 border-red-300'}`}>
        <div>
          <p className="font-bold text-gray-700 text-lg">ΚΑΘΑΡΟ ΚΕΡΔΟΣ ΙΔΙΟΚΤΗΤΗ</p>
          <p className="text-xs text-gray-500">Καθαρά Έσοδα προ ΦΠΑ − Έξοδα − Δάνεια</p>
        </div>
        <p className={`text-3xl font-bold tabular-nums ${profitOk ? 'text-green-700' : 'text-red-600'}`}>{fmt(s.owner_profit)}</p>
      </div>
    </div>
  )
}

export function OwnerBookingsTable({ bookings, s, fmt }) {
  const sum = (k) => bookings.reduce((n, b) => n + (b[k] || 0), 0)
  return (
    <div className="overflow-x-auto rounded-xl border border-gray-200">
      <table className="w-full text-sm">
        <thead><tr className="bg-[#1e3a5f] text-white text-xs">
          <th className="text-left px-3 py-2">Μονάδα</th>
          <th className="text-left px-3 py-2">Πελάτης</th>
          <th className="text-left px-3 py-2">Check-in</th>
          <th className="text-center px-3 py-2">Νύχτες</th>
          <th className="text-left px-3 py-2">Κανάλι</th>
          <th className="text-right px-3 py-2">Μεικτά</th>
          <th className="text-right px-3 py-2">Προμ. OTA</th>
          <th className="text-right px-3 py-2">Αμοιβή Διαχ.</th>
          <th className="text-right px-3 py-2">Καθαρά</th>
          <th className="text-right px-3 py-2">Καθαρά προ ΦΠΑ</th>
        </tr></thead>
        <tbody>
          {bookings.length === 0
            ? <tr><td colSpan={10} className="text-center py-6 text-gray-400">Δεν υπάρχουν κρατήσεις</td></tr>
            : bookings.map(b => (
              <tr key={b.id} className="border-t border-gray-100 hover:bg-gray-50">
                <td className="px-3 py-2 font-medium text-gray-700 whitespace-nowrap">{b.unit_name}</td>
                <td className="px-3 py-2">{b.customer}</td>
                <td className="px-3 py-2 text-gray-500 whitespace-nowrap">{b.check_in}</td>
                <td className="px-3 py-2 text-center">{b.nights}</td>
                <td className="px-3 py-2 text-gray-500 text-xs">{b.channel}</td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{fmt(b.total_price)}</td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-red-600">−{fmt(b.commission)}</td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-red-600">−{fmt(b.management_fee)}</td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap font-semibold text-gray-900">{fmt(b.net)}</td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap font-semibold text-blue-800">{fmt(b.net_ex_vat)}</td>
              </tr>
            ))}
        </tbody>
        {bookings.length > 0 && (
          <tfoot><tr className="bg-gray-50 border-t-2 border-gray-300 font-bold">
            <td colSpan={5} className="px-3 py-2 text-right">Σύνολο</td>
            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{fmt(s.total_revenue)}</td>
            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-red-600">−{fmt(s.total_commission)}</td>
            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-red-600">−{fmt(s.management_fee)}</td>
            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{fmt(s.net_after_fees ?? sum('net'))}</td>
            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-blue-800">{fmt(s.net_ex_vat ?? sum('net_ex_vat'))}</td>
          </tr></tfoot>
        )}
      </table>
    </div>
  )
}
