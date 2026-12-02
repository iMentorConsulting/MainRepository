const router = require('express').Router();
const { Op, fn, col, literal, QueryTypes } = require('sequelize');
const sequelize = require('../config/db');
const Income = require('../models/Income');
const Expense = require('../models/Expense');
const PayrollEmployeeSetting = require('../models/PayrollEmployeeSetting');
const ServiceDepartmentMap = require('../models/ServiceDepartmentMap');

// Build Sequelize WHERE for a date field supporting single or multi year/month
function dateWhere(query, field) {
  const yearList = (query.years || query.year || '').toString().split(',').map(s => s.trim()).filter(Boolean);
  const monthList = (query.months || query.month || '').toString().split(',').map(s => s.trim()).filter(Boolean);
  if (!yearList.length) return {};
  const ranges = [];
  for (const y of yearList) {
    if (monthList.length) {
      for (const m of monthList) {
        const mm = m.padStart(2, '0');
        const lastDay = new Date(parseInt(y), parseInt(m), 0).getDate();
        ranges.push({ [field]: { [Op.between]: [`${y}-${mm}-01`, `${y}-${mm}-${String(lastDay).padStart(2,'0')}`] } });
      }
    } else {
      ranges.push({ [field]: { [Op.between]: [`${y}-01-01`, `${y}-12-31`] } });
    }
  }
  return ranges.length === 1 ? ranges[0] : { [Op.or]: ranges };
}

// Build SQL snippet for raw queries
function sqlDateCond(query, field) {
  const yearList = (query.years || query.year || '').toString().split(',').map(s => s.trim()).filter(Boolean);
  const monthList = (query.months || query.month || '').toString().split(',').map(s => s.trim()).filter(Boolean);
  if (!yearList.length) return { condition: '1=1', replacements: {} };
  const parts = [], rep = {};
  let idx = 0;
  for (const y of yearList) {
    if (monthList.length) {
      for (const m of monthList) {
        const mm = m.padStart(2, '0');
        const [sk, ek] = [`start${idx}`, `end${idx}`];
        parts.push(`${field} BETWEEN :${sk} AND :${ek}`);
        const lastDay = new Date(parseInt(y), parseInt(m), 0).getDate();
        rep[sk] = `${y}-${mm}-01`; rep[ek] = `${y}-${mm}-${String(lastDay).padStart(2,'0')}`;
        idx++;
      }
    } else {
      const [sk, ek] = [`start${idx}`, `end${idx}`];
      parts.push(`${field} BETWEEN :${sk} AND :${ek}`);
      rep[sk] = `${y}-01-01`; rep[ek] = `${y}-12-31`;
      idx++;
    }
  }
  return { condition: `(${parts.join(' OR ')})`, replacements: rep };
}

// Summary: total income, expenses, profit for a period
router.get('/summary', async (req, res) => {
  try {
    const incomeWhere = dateWhere(req.query, 'sale_date');
    const expenseWhere = dateWhere(req.query, 'date');

    const [incomeResult] = await Income.findAll({
      where: incomeWhere,
      attributes: [[fn('SUM', col('amount_collected')), 'total'], [fn('COUNT', col('id')), 'count']],
      raw: true
    });
    const [expenseResult] = await Expense.findAll({
      where: expenseWhere,
      attributes: [[fn('SUM', col('amount')), 'total'], [fn('COUNT', col('id')), 'count']],
      raw: true
    });

    const income = parseFloat(incomeResult?.total || 0);
    const expenses = parseFloat(expenseResult?.total || 0);
    const profit = income - expenses;
    const profitPct = income > 0 ? (profit / income) * 100 : 0;

    res.json({
      income, expenses, profit, profit_pct: profitPct,
      income_count: parseInt(incomeResult?.count || 0),
      expense_count: parseInt(expenseResult?.count || 0)
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Monthly breakdown for a year (uses first selected year)
router.get('/monthly', async (req, res) => {
  try {
    const year = (req.query.years || req.query.year || '').toString().split(',')[0].trim();
    if (!year) return res.status(400).json({ error: 'Απαιτείται year' });

    const incomeRows = await sequelize.query(`
      SELECT TO_CHAR(sale_date, 'MM') as month,
             SUM(amount_collected) as income,
             COUNT(*) as count
      FROM income
      WHERE sale_date BETWEEN :start AND :end
        AND amount_collected IS NOT NULL
      GROUP BY month ORDER BY month
    `, { replacements: { start: `${year}-01-01`, end: `${year}-12-31` }, type: QueryTypes.SELECT });

    const expenseRows = await sequelize.query(`
      SELECT TO_CHAR(date, 'MM') as month,
             SUM(amount) as expenses
      FROM expenses
      WHERE date BETWEEN :start AND :end
        AND amount IS NOT NULL
      GROUP BY month ORDER BY month
    `, { replacements: { start: `${year}-01-01`, end: `${year}-12-31` }, type: QueryTypes.SELECT });

    const months = ['01','02','03','04','05','06','07','08','09','10','11','12'];
    const monthNames = ['Ιανουάριος','Φεβρουάριος','Μάρτιος','Απρίλιος','Μάιος','Ιούνιος','Ιούλιος','Αύγουστος','Σεπτέμβριος','Οκτώβριος','Νοέμβριος','Δεκέμβριος'];

    const data = months.map((m, i) => {
      const inc = incomeRows.find(r => r.month === m);
      const exp = expenseRows.find(r => r.month === m);
      const income = parseFloat(inc?.income || 0);
      const expenses = parseFloat(exp?.expenses || 0);
      const profit = income - expenses;
      return {
        month: m, month_name: monthNames[i],
        income, expenses, profit,
        profit_pct: income > 0 ? (profit / income) * 100 : 0,
        count: parseInt(inc?.count || 0)
      };
    });

    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Monthly income broken down by service category or service type (for trend chart)
// Query params: year (required), group_by ('category'|'service_type'), categories (csv), service_types (csv)
router.get('/monthly-by-category', async (req, res) => {
  try {
    const year = (req.query.year || '').toString().trim();
    if (!year) return res.status(400).json({ error: 'Απαιτείται year' });

    const groupByServiceType = req.query.group_by === 'service_type';
    const catFilter  = (req.query.categories    || '').split(',').map(s => s.trim()).filter(Boolean);
    const svcFilter  = (req.query.service_types || '').split(',').map(s => s.trim()).filter(Boolean);

    const replacements = { start: `${year}-01-01`, end: `${year}-12-31` };
    const extraClauses = [];

    if (svcFilter.length) {
      const ph = svcFilter.map((_, idx) => `:sv${idx}`).join(',');
      svcFilter.forEach((v, idx) => { replacements[`sv${idx}`] = v; });
      extraClauses.push(`i.service_type IN (${ph})`);
    }
    if (catFilter.length) {
      const ph = catFilter.map((_, idx) => `:cat${idx}`).join(',');
      catFilter.forEach((v, idx) => { replacements[`cat${idx}`] = v; });
      extraClauses.push(`COALESCE(l.category, 'Άλλα') IN (${ph})`);
    }

    const whereExtra = extraClauses.length ? 'AND ' + extraClauses.join(' AND ') : '';
    const labelExpr  = groupByServiceType ? 'i.service_type' : `COALESCE(l.category, 'Άλλα')`;

    const rows = await sequelize.query(`
      SELECT
        TO_CHAR(i.sale_date, 'MM') AS month,
        ${labelExpr} AS label,
        SUM(i.amount_collected) AS income
      FROM income i
      LEFT JOIN list_items l
        ON l.list_type = 'ΕΙΔΟΣ_ΥΠΗΡΕΣΙΑΣ' AND l.value = i.service_type
      WHERE i.sale_date BETWEEN :start AND :end
        AND i.amount_collected IS NOT NULL
        ${whereExtra}
      GROUP BY month, ${labelExpr}
      ORDER BY month, income DESC
    `, { replacements, type: QueryTypes.SELECT });

    const MONTHS     = ['01','02','03','04','05','06','07','08','09','10','11','12'];
    const MONTH_NAMES = ['Ιαν','Φεβ','Μάρ','Απρ','Μάι','Ιούν','Ιούλ','Αύγ','Σεπ','Οκτ','Νοε','Δεκ'];
    const categories = [...new Set(rows.map(r => r.label).filter(Boolean))].sort();

    const data = MONTHS.map((m, i) => {
      const entry = { month: m, name: MONTH_NAMES[i] };
      for (const cat of categories) {
        const row = rows.find(r => r.month === m && r.label === cat);
        entry[cat] = parseFloat(row?.income || 0);
      }
      return entry;
    });

    res.json({ data, categories });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Source/Referral breakdown with optional filters
// Query params: year (required), months (csv), service_types (csv), categories (csv)
router.get('/by-source', async (req, res) => {
  try {
    const yearList  = (req.query.years || req.query.year || '').toString().split(',').map(s => s.trim()).filter(Boolean);
    if (!yearList.length) return res.status(400).json({ error: 'Απαιτείται year' });

    const monthList  = (req.query.months || '').split(',').map(s => s.trim()).filter(Boolean);
    const svcFilter  = (req.query.service_types || '').split(',').map(s => s.trim()).filter(Boolean);
    const catFilter  = (req.query.categories    || '').split(',').map(s => s.trim()).filter(Boolean);

    const { condition: dateCond, replacements: dateRep } = sqlDateCond(req.query, 'i.sale_date');
    const replacements = { ...dateRep };
    const extraClauses = [];

    if (svcFilter.length) {
      const ph = svcFilter.map((_, idx) => `:sv${idx}`).join(',');
      svcFilter.forEach((v, idx) => { replacements[`sv${idx}`] = v; });
      extraClauses.push(`i.service_type IN (${ph})`);
    }
    if (catFilter.length) {
      const ph = catFilter.map((_, idx) => `:cat${idx}`).join(',');
      catFilter.forEach((v, idx) => { replacements[`cat${idx}`] = v; });
      extraClauses.push(`COALESCE(l.category, 'Άλλα') IN (${ph})`);
    }

    const whereExtra = extraClauses.length ? 'AND ' + extraClauses.join(' AND ') : '';

    // Per-source totals
    const sourceRows = await sequelize.query(`
      SELECT
        COALESCE(NULLIF(TRIM(i.source_referral), ''), 'Άγνωστη') AS source,
        COALESCE(SUM(i.amount_collected), 0) AS total,
        COUNT(*) AS count
      FROM income i
      LEFT JOIN list_items l ON l.list_type = 'ΕΙΔΟΣ_ΥΠΗΡΕΣΙΑΣ' AND l.value = i.service_type
      WHERE ${dateCond} AND i.amount_collected IS NOT NULL ${whereExtra}
      GROUP BY source
      ORDER BY total DESC
    `, { replacements, type: QueryTypes.SELECT });

    // Monthly breakdown per source (for trend chart)
    const trendRows = await sequelize.query(`
      SELECT
        TO_CHAR(i.sale_date, 'YYYY-MM') AS period,
        EXTRACT(YEAR FROM i.sale_date)::int AS year,
        EXTRACT(MONTH FROM i.sale_date)::int AS month,
        COALESCE(NULLIF(TRIM(i.source_referral), ''), 'Άγνωστη') AS source,
        COALESCE(SUM(i.amount_collected), 0) AS total,
        COUNT(*) AS count
      FROM income i
      LEFT JOIN list_items l ON l.list_type = 'ΕΙΔΟΣ_ΥΠΗΡΕΣΙΑΣ' AND l.value = i.service_type
      WHERE ${dateCond} AND i.amount_collected IS NOT NULL ${whereExtra}
      GROUP BY period, year, month, source
      ORDER BY period, total DESC
    `, { replacements, type: QueryTypes.SELECT });

    // Build month-by-month pivot for trend chart
    const MONTH_NAMES = ['Ιαν','Φεβ','Μάρ','Απρ','Μάι','Ιούν','Ιούλ','Αύγ','Σεπ','Οκτ','Νοε','Δεκ'];
    const sources = [...new Set(sourceRows.map(r => r.source))];

    // Collect all periods in range
    const periods = [...new Set(trendRows.map(r => r.period))].sort();
    const trend = periods.map(period => {
      const [y, m] = period.split('-');
      const entry = { period, name: MONTH_NAMES[parseInt(m) - 1] + ' ' + y };
      for (const src of sources) {
        const row = trendRows.find(r => r.period === period && r.source === src);
        entry[src] = parseFloat(row?.total || 0);
      }
      return entry;
    });

    const grandTotal = sourceRows.reduce((s, r) => s + parseFloat(r.total || 0), 0);

    res.json({
      sources: sourceRows.map(r => ({
        source: r.source,
        total: parseFloat(r.total),
        count: parseInt(r.count),
        pct: grandTotal > 0 ? parseFloat(((parseFloat(r.total) / grandTotal) * 100).toFixed(1)) : 0,
      })),
      trend,
      sources_list: sources,
      grand_total: grandTotal,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// By service type
router.get('/by-service', async (req, res) => {
  try {
    const where = dateWhere(req.query, 'sale_date');

    const rows = await Income.findAll({
      where,
      attributes: [
        'service_type',
        [fn('SUM', col('amount_collected')), 'income'],
        [fn('COUNT', col('id')), 'count']
      ],
      group: ['service_type'],
      order: [[fn('SUM', col('amount_collected')), 'DESC']],
      raw: true
    });

    res.json(rows.map(r => ({
      service_type: r.service_type || 'Άγνωστο',
      income: parseFloat(r.income || 0),
      count: parseInt(r.count || 0)
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// By agent
router.get('/by-agent', async (req, res) => {
  try {
    const where = dateWhere(req.query, 'sale_date');

    const rows = await Income.findAll({
      where,
      attributes: [
        'sales_agent',
        [fn('SUM', col('amount_collected')), 'income'],
        [fn('SUM', col('bonus')), 'bonus'],
        [fn('COUNT', col('id')), 'count']
      ],
      group: ['sales_agent'],
      order: [[fn('SUM', col('amount_collected')), 'DESC']],
      raw: true
    });

    res.json(rows.map(r => ({
      agent: r.sales_agent || 'Άγνωστος',
      income: parseFloat(r.income || 0),
      bonus: parseFloat(r.bonus || 0),
      count: parseInt(r.count || 0)
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Bonus report by agent per month
router.get('/bonus', async (req, res) => {
  try {
    const { year } = req.query;
    if (!year) return res.status(400).json({ error: 'Απαιτείται year' });

    const rows = await sequelize.query(`
      SELECT
        sales_agent,
        TO_CHAR(sale_date, 'MM') as month,
        SUM(bonus) as bonus,
        SUM(amount_application) as amount_application,
        COUNT(*) as count
      FROM income
      WHERE sale_date BETWEEN :start AND :end
        AND sales_agent IS NOT NULL
      GROUP BY sales_agent, month
      ORDER BY sales_agent, month
    `, { replacements: { start: `${year}-01-01`, end: `${year}-12-31` }, type: QueryTypes.SELECT });

    const agents = [...new Set(rows.map(r => r.sales_agent))];
    const months = ['01','02','03','04','05','06','07','08','09','10','11','12'];
    const monthNames = ['Ιαν','Φεβ','Μαρ','Απρ','Μαι','Ιουν','Ιουλ','Αυγ','Σεπ','Οκτ','Νοε','Δεκ'];

    const data = agents.map(agent => {
      const agentRows = rows.filter(r => r.sales_agent === agent);
      const monthly = months.map((m, i) => {
        const r = agentRows.find(x => x.month === m);
        return { month: m, month_name: monthNames[i], bonus: parseFloat(r?.bonus || 0), count: parseInt(r?.count || 0) };
      });
      const total = monthly.reduce((s, m) => s + m.bonus, 0);
      return { agent, monthly, total };
    });

    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const DEFAULT_MULTIPLIER = 4.2;

// Payroll report: payroll cost + per-employee target vs amount_collected per month
router.get('/payroll', async (req, res) => {
  try {
    const { year } = req.query;
    if (!year) return res.status(400).json({ error: 'Απαιτείται year' });

    const params = { start: `${year}-01-01`, end: `${year}-12-31` };

    const [payrollRows, salesRows, allSettings] = await Promise.all([
      sequelize.query(`
        SELECT UPPER(TRIM(supplier)) AS employee, TO_CHAR(date, 'MM') AS month,
               COALESCE(SUM(amount), 0)                                                                               AS amount,
               COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0)                                         AS gross_amount,
               COALESCE(SUM(CASE WHEN UPPER(TRIM(description)) LIKE '%BONUS%' AND amount > 0 THEN amount ELSE 0 END), 0) AS bonus_amount,
               COALESCE(SUM(CASE WHEN amount < 0 THEN amount ELSE 0 END), 0)                                         AS subsidy_amount,
               COUNT(*) AS count
        FROM expenses
        WHERE date BETWEEN :start AND :end
          AND UPPER(TRIM(category)) LIKE '%ΜΙΣΘΟΔΟΣΙΑ%ΕΡΓΑΤΙΚΑ%'
          AND supplier IS NOT NULL AND TRIM(supplier) <> ''
        GROUP BY UPPER(TRIM(supplier)), month
        ORDER BY UPPER(TRIM(supplier)), month
      `, { replacements: params, type: QueryTypes.SELECT }),

      sequelize.query(`
        SELECT UPPER(TRIM(sales_agent)) AS agent_key, TO_CHAR(sale_date, 'MM') AS month,
               COALESCE(SUM(COALESCE(amount_collected,0)), 0) AS sales
        FROM income
        WHERE sale_date BETWEEN :start AND :end
          AND sales_agent IS NOT NULL AND TRIM(sales_agent) <> ''
        GROUP BY agent_key, month
        ORDER BY agent_key, month
      `, { replacements: params, type: QueryTypes.SELECT }),

      PayrollEmployeeSetting.findAll({ raw: true })
    ]);

    // Normalize names to handle encoding mismatches: Greek letters that share codepoints with
    // Latin lookalikes (Α/A, Ε/E, Ι/I, …) produce different GROUP BY keys in PostgreSQL even
    // after UPPER(). This function maps both variants to the same ASCII key so records that
    // belong to the same employee are merged regardless of which encoding the DB stored.
    const normalizeKey = n => {
      if (!n) return '';
      return n.trim().toUpperCase()
        .replace(/Α/g,'A').replace(/Β/g,'B').replace(/Ε/g,'E').replace(/Ζ/g,'Z')
        .replace(/Η/g,'H').replace(/Ι/g,'I').replace(/Κ/g,'K').replace(/Μ/g,'M')
        .replace(/Ν/g,'N').replace(/Ο/g,'O').replace(/Ρ/g,'R').replace(/Τ/g,'T')
        .replace(/Υ/g,'Y').replace(/Χ/g,'X');
    };

    // Settings map keyed by normalized name
    const settingsMap = {};
    for (const s of allSettings) {
      settingsMap[normalizeKey(s.employee_name)] = s;
    }

    // Re-aggregate payrollRows by normalizedKey+month to merge encoding variants of the same name
    const payrollAgg = {};
    for (const r of payrollRows) {
      const key = normalizeKey(r.employee) + '|' + r.month;
      if (!payrollAgg[key]) {
        payrollAgg[key] = { ...r, amount: 0, gross_amount: 0, bonus_amount: 0, subsidy_amount: 0, count: 0 };
      }
      payrollAgg[key].amount += parseFloat(r.amount || 0);
      payrollAgg[key].gross_amount += parseFloat(r.gross_amount || 0);
      payrollAgg[key].bonus_amount += parseFloat(r.bonus_amount || 0);
      payrollAgg[key].subsidy_amount += parseFloat(r.subsidy_amount || 0);
      payrollAgg[key].count += parseInt(r.count || 0);
    }
    const mergedRows = Object.values(payrollAgg);

    // IKA map: sum merged entries flagged as the IKA institution
    const ikaMap = {};
    for (const r of mergedRows) {
      const setting = settingsMap[normalizeKey(r.employee)];
      if (setting && setting.is_ika_supplier) {
        ikaMap[r.month] = (ikaMap[r.month] || 0) + r.amount;
      }
    }

    const today = new Date();
    const todayYear = today.getFullYear();
    const todayMonthNum = today.getMonth() + 1; // 1-based

    const months = ['01','02','03','04','05','06','07','08','09','10','11','12'];
    const monthNames = ['Ιαν','Φεβ','Μαρ','Απρ','Μαι','Ιουν','Ιουλ','Αυγ','Σεπ','Οκτ','Νοε','Δεκ'];
    // Use canonical name from settings when available so display names are consistent
    const employees = [...new Set(mergedRows.map(r => {
      const s = settingsMap[normalizeKey(r.employee)];
      return s ? s.employee_name : r.employee;
    }))].sort((a, b) => a.localeCompare(b, 'el'));

    const data = employees.map(employee => {
      const normKey = normalizeKey(employee);
      const settings = settingsMap[normKey] || null;

      // Skip hidden employees
      if (settings && !settings.visible) return null;

      const empRows = mergedRows.filter(r => normalizeKey(r.employee) === normKey);
      const ikaPct = parseFloat(settings?.ika_percentage ?? 0);

      const monthly = months.map((m, i) => {
        const pr = empRows.find(x => x.month === m);
        const sr = salesRows.find(x => normalizeKey(x.agent_key) === normKey && x.month === m);
        const amount = parseFloat(pr?.amount || 0);           // net (after ΔΥΠΑ subsidies)
        const gross_amount = parseFloat(pr?.gross_amount || 0); // gross (only positive entries)
        const bonus_amount = parseFloat(pr?.bonus_amount || 0);
        const subsidy_amount = parseFloat(pr?.subsidy_amount || 0); // negative value (ΔΥΠΑ etc.)
        const salary_amount = parseFloat((gross_amount - bonus_amount).toFixed(2)); // gross salary paid
        const sales = parseFloat(sr?.sales || 0);

        const mNum = parseInt(m);
        const isFuture = parseInt(year) === todayYear && mNum > todayMonthNum;

        // Rolling 3-month average gross cost (salary+bonus+IKA before subsidy) for prev_cost_multiplier target.
        // Using an average prevents months with επίδομα/δώρο from inflating the very next month's target.
        const rollingCosts = [];
        for (let back = 1; back <= 3; back++) {
          const pi = i - back;
          if (pi < 0) break;
          const pm = months[pi];
          const pmPr = empRows.find(x => x.month === pm);
          const pmGross = parseFloat(pmPr?.gross_amount || 0);
          const pmIka = ikaPct > 0 && pmGross > 0 ? parseFloat(((ikaMap[pm] || 0) * ikaPct / 100).toFixed(2)) : 0;
          const pmCost = pmGross + pmIka;
          if (pmCost > 0) rollingCosts.push(pmCost);
        }
        const prevGrossCost = rollingCosts.length > 0
          ? parseFloat((rollingCosts.reduce((s, v) => s + v, 0) / rollingCosts.length).toFixed(2))
          : 0;

        let target = 0;
        if (!isFuture) {
          const overrideKey = `${year}-${m}`;
          const override = settings?.monthly_overrides?.[overrideKey];
          if (override != null) {
            target = parseFloat(override);
          } else if (settings?.target_type === 'fixed') {
            target = parseFloat(settings.target_value || 0);
          } else if (settings?.target_type === 'prev_cost_multiplier') {
            const mult = parseFloat(settings.target_value || 3);
            target = prevGrossCost > 0 ? parseFloat((prevGrossCost * mult).toFixed(2)) : 0;
          } else {
            const mult = settings ? parseFloat(settings.target_value || DEFAULT_MULTIPLIER) : DEFAULT_MULTIPLIER;
            target = amount > 0 ? parseFloat((amount * mult).toFixed(2)) : 0;
          }
        }

        const rate = parseFloat(settings?.overachievement_rate ?? 0) / 100;
        const commission = !isFuture && target > 0 && sales > target
          ? parseFloat((sales * rate).toFixed(2))
          : 0;

        const monthIka = ikaMap[m] || 0;
        const ika_amount = ikaPct > 0 && gross_amount > 0 ? parseFloat((monthIka * ikaPct / 100).toFixed(2)) : 0;
        const true_cost = parseFloat((amount + ika_amount).toFixed(2));

        return { month: m, month_name: monthNames[i], amount, salary_amount, bonus_amount, subsidy_amount, target, target_basis: prevGrossCost, sales, commission, ika_amount, true_cost, count: parseInt(pr?.count || 0), is_future: isFuture };
      });

      const total = monthly.reduce((s, m) => s + m.amount, 0);
      const total_salary = parseFloat(monthly.reduce((s, m) => s + m.salary_amount, 0).toFixed(2));
      const total_bonus = parseFloat(monthly.reduce((s, m) => s + m.bonus_amount, 0).toFixed(2));
      const total_subsidy = parseFloat(monthly.reduce((s, m) => s + m.subsidy_amount, 0).toFixed(2));
      const total_target = monthly.reduce((s, m) => s + m.target, 0);
      const total_sales = monthly.reduce((s, m) => s + m.sales, 0);
      const total_commission = monthly.reduce((s, m) => s + m.commission, 0);
      const total_ika = parseFloat(monthly.reduce((s, m) => s + m.ika_amount, 0).toFixed(2));
      const total_true_cost = parseFloat(monthly.reduce((s, m) => s + m.true_cost, 0).toFixed(2));

      // Incentive streaks: only count months where target > 0
      const activeMonths = monthly.filter(m => m.target > 0);
      let maxStreak = 0, curStreak = 0;
      for (const m of activeMonths) {
        curStreak = m.sales >= m.target ? curStreak + 1 : 0;
        if (curStreak > maxStreak) maxStreak = curStreak;
      }
      // Current (most recent) streak
      let latestStreak = 0;
      for (let i = activeMonths.length - 1; i >= 0; i--) {
        if (activeMonths[i].sales >= activeMonths[i].target) latestStreak++;
        else break;
      }

      return {
        agent: employee,
        monthly,
        total,
        total_salary,
        total_bonus,
        total_subsidy,
        total_target,
        total_sales,
        total_ika,
        total_true_cost,
        settings: settings
          ? { id: settings.id, visible: settings.visible, target_type: settings.target_type, target_value: parseFloat(settings.target_value), monthly_overrides: settings.monthly_overrides || {}, overachievement_rate: parseFloat(settings.overachievement_rate ?? 10), ika_percentage: parseFloat(settings.ika_percentage ?? 0), is_ika_supplier: settings.is_ika_supplier ?? false }
          : null,
        total_commission,
        streak: { max: maxStreak, current: latestStreak }
      };
    }).filter(Boolean);

    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Debug: show every payroll expense row grouped by raw supplier + month, with hex encoding of name
// Call: GET /reports/payroll-suppliers?year=2026
router.get('/payroll-suppliers', async (req, res) => {
  try {
    const { year = new Date().getFullYear().toString() } = req.query;
    const rows = await sequelize.query(`
      SELECT
        supplier                                   AS raw_supplier,
        UPPER(TRIM(supplier))                      AS upper_supplier,
        encode(supplier::bytea, 'hex')             AS supplier_hex,
        octet_length(supplier)                     AS supplier_bytes,
        TO_CHAR(date, 'YYYY-MM')                   AS year_month,
        COUNT(*)                                   AS records,
        ROUND(SUM(amount)::numeric, 2)             AS total,
        string_agg(description, ' | ' ORDER BY date) AS descriptions
      FROM expenses
      WHERE date BETWEEN :start AND :end
        AND UPPER(TRIM(category)) LIKE '%ΜΙΣΘΟΔΟΣΙΑ%ΕΡΓΑΤΙΚΑ%'
        AND amount > 0
      GROUP BY supplier, TO_CHAR(date, 'YYYY-MM')
      ORDER BY supplier, year_month
    `, { replacements: { start: `${year}-01-01`, end: `${year}-12-31` }, type: QueryTypes.SELECT });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Debug: show distinct category values that contain ΜΙΣΘΟΔΟΣΙΑ or ΕΡΓΑΤΙΚΑ
router.get('/payroll-categories', async (req, res) => {
  try {
    const rows = await sequelize.query(`
      SELECT category, UPPER(TRIM(category)) AS upper_cat,
             octet_length(category) AS byte_len, COUNT(*) AS cnt, SUM(amount) AS total
      FROM expenses
      WHERE UPPER(category) LIKE '%ΜΙΣΘΟΔΟΣΙΑ%'
         OR UPPER(category) LIKE '%ΕΡΓΑΤΙΚΑ%'
      GROUP BY category
      ORDER BY cnt DESC
    `, { type: QueryTypes.SELECT });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Expense breakdown by category
router.get('/expenses-by-category', async (req, res) => {
  try {
    const where = dateWhere(req.query, 'date');

    const rows = await Expense.findAll({
      where,
      attributes: ['category', [fn('SUM', col('amount')), 'total'], [fn('COUNT', col('id')), 'count']],
      group: ['category'],
      order: [[fn('SUM', col('amount')), 'DESC']],
      raw: true
    });

    res.json(rows.map(r => ({
      category: r.category || 'Άγνωστο',
      total: parseFloat(r.total || 0),
      count: parseInt(r.count || 0)
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/by-customer', async (req, res) => {
  try {
    const { condition: dateCondition, replacements } = sqlDateCond(req.query, 'sale_date');

    const rows = await sequelize.query(`
      SELECT
        customer_name,
        vat_number,
        COALESCE(SUM(amount_collected), 0) as income,
        COUNT(*) as count,
        COUNT(DISTINCT service_type) as service_count,
        STRING_AGG(DISTINCT service_type, ', ' ORDER BY service_type) as services
      FROM income
      WHERE ${dateCondition}
      GROUP BY customer_name, vat_number
      HAVING COALESCE(SUM(amount_collected), 0) > 0
      ORDER BY income DESC
    `, { replacements, type: QueryTypes.SELECT });

    res.json(rows.map(r => ({
      customer_name: r.customer_name,
      vat_number: r.vat_number || '—',
      income: parseFloat(r.income || 0),
      count: parseInt(r.count || 0),
      services: r.services || '—'
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Income grouped by accountant (for email-style report)
router.get('/by-accountant', async (req, res) => {
  try {
    const where = dateWhere(req.query, 'sale_date');

    const rows = await Income.findAll({
      where,
      order: [['accountant', 'ASC'], ['sale_date', 'DESC']],
      raw: true
    });

    const grouped = {};
    for (const r of rows) {
      const key = r.accountant || 'Χωρίς Λογιστή';
      if (!grouped[key]) grouped[key] = { accountant: key, email: r.accountant_email, records: [] };
      grouped[key].records.push(r);
    }

    res.json(Object.values(grouped).map(g => ({
      ...g,
      total: g.records.reduce((s, r) => s + parseFloat(r.amount_collected || 0), 0)
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/open-cases', async (req, res) => {
  try {
    const { year } = req.query;
    if (!year) return res.status(400).json({ error: 'Απαιτείται year' });
    const ServiceAgreement = require('../models/ServiceAgreement');

    const rows = await sequelize.query(`
      SELECT
        TO_CHAR(created_at, 'MM') as month,
        sales_agent,
        COUNT(*) FILTER (WHERE status = 'ΕΝ ΕΞΕΛΙΞΕΙ') as open_count,
        COUNT(*) FILTER (WHERE status = 'ΠΑΓΩΜΕΝΕΣ') as frozen_count,
        COUNT(*) FILTER (WHERE status = 'ΟΛΟΚΛΗΡΩΜΕΝΕΣ ΕΠΙΤΥΧΩΣ') as completed_ok,
        COUNT(*) FILTER (WHERE status = 'ΟΛΟΚΛΗΡΩΜΕΝΕΣ FAIL') as completed_fail,
        COUNT(*) as total
      FROM service_agreements
      WHERE created_at BETWEEN :start AND :end
      GROUP BY month, sales_agent
      ORDER BY month, sales_agent
    `, {
      replacements: { start: `${year}-01-01`, end: `${year}-12-31 23:59:59` },
      type: QueryTypes.SELECT
    });

    const months = ['01','02','03','04','05','06','07','08','09','10','11','12'];
    const monthNames = ['Ιαν','Φεβ','Μαρ','Απρ','Μαι','Ιουν','Ιουλ','Αυγ','Σεπ','Οκτ','Νοε','Δεκ'];

    const data = months.map((m, i) => {
      const monthRows = rows.filter(r => r.month === m);
      const agents = monthRows.reduce((acc, r) => {
        if (r.sales_agent) acc.push({
          agent: r.sales_agent,
          open: parseInt(r.open_count || 0),
          frozen: parseInt(r.frozen_count || 0),
          completed_ok: parseInt(r.completed_ok || 0),
          completed_fail: parseInt(r.completed_fail || 0),
          total: parseInt(r.total || 0)
        });
        return acc;
      }, []);
      const totals = monthRows.reduce((acc, r) => ({
        open: acc.open + parseInt(r.open_count || 0),
        frozen: acc.frozen + parseInt(r.frozen_count || 0),
        completed_ok: acc.completed_ok + parseInt(r.completed_ok || 0),
        completed_fail: acc.completed_fail + parseInt(r.completed_fail || 0),
        total: acc.total + parseInt(r.total || 0)
      }), { open: 0, frozen: 0, completed_ok: 0, completed_fail: 0, total: 0 });
      return { month: m, month_name: monthNames[i], ...totals, agents };
    });

    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const OFEILES_AGENTS    = ['ΣΟΦΙΑ', 'ΣΤΕΛΛΑ', 'ΒΑΛΛΙΑ'];
const MIKROPIST_AGENTS  = ['ΕΛΕΥΘΕΡΙΑ', 'ΜΑΡΙΑ'];
const DEPT_NAMES = ['ΟΦΕΙΛΕΣ', 'ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ', 'ΕΠΙΧΟΡΗΓΟΥΜΕΝΑ ΠΡΟΓΡΑΜΜΑΤΑ'];

// Normalize Greek lookalike letters to ASCII for robust substring matching
const nrmGr = s => {
  if (!s) return '';
  return s.trim().toUpperCase()
    .replace(/Α/g,'A').replace(/Β/g,'B').replace(/Ε/g,'E').replace(/Ζ/g,'Z')
    .replace(/Η/g,'H').replace(/Ι/g,'I').replace(/Κ/g,'K').replace(/Μ/g,'M')
    .replace(/Ν/g,'N').replace(/Ο/g,'O').replace(/Ρ/g,'R').replace(/Τ/g,'T')
    .replace(/Υ/g,'Y').replace(/Χ/g,'X');
};

// Pre-computed normalized keys for payroll employee matching
const PAYROLL_CAT_KEY = nrmGr('ΜΙΣΘΟΔΟΣΙΑ');
const LEGAL_CAT_KEY   = nrmGr('ΝΟΜΙΚΗ');
const OFEILES_PAYROLL_KEYS  = ['ΣΤΕΛΛΑ', 'ΒΑΛΛΙΑ', 'ΣΟΦΙΑ'].map(nrmGr);
const MIKROPIST_PAYROLL_KEYS = ['ΕΛΕΥΘΕΡΙΑ', 'ΜΑΡΙΑ'].map(nrmGr);
const EPICH_PAYROLL_KEYS    = ['ΧΡΗΣΤΟΣ', 'ΚΑΡΑΤΖΗΣ', 'ΜΑΝΟΣ', 'ΖΑΧΑΡΙΑΣ'].map(nrmGr);

function getDeptForExpense(row, svcMap) {
  const cat = nrmGr(row.category || '');
  const sup = nrmGr(row.supplier || '');

  // Rule 1: Payroll expenses → split by employee name
  if (cat.includes(PAYROLL_CAT_KEY)) {
    if (OFEILES_PAYROLL_KEYS.some(k => sup.includes(k)))   return 'ΟΦΕΙΛΕΣ';
    if (MIKROPIST_PAYROLL_KEYS.some(k => sup.includes(k))) return 'ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ';
    if (EPICH_PAYROLL_KEYS.some(k => sup.includes(k)))     return 'ΕΠΙΧΟΡΗΓΟΥΜΕΝΑ ΠΡΟΓΡΑΜΜΑΤΑ';
    return null; // unrecognized payroll → overhead
  }

  // Rule 2: Legal support always → ΟΦΕΙΛΕΣ
  if (cat.includes(LEGAL_CAT_KEY)) return 'ΟΦΕΙΛΕΣ';

  // Rule 3: Service mapping
  if (row.related_service && svcMap[row.related_service]) return svcMap[row.related_service];

  return null; // overhead
}

router.get('/departmental', async (req, res) => {
  try {
    const incomeDate = sqlDateCond(req.query, 'sale_date');
    const expenseDate = sqlDateCond(req.query, 'date');
    const rep = { ...incomeDate.replacements, ...expenseDate.replacements };

    const ofeilesList   = OFEILES_AGENTS.map(a => `'${a}'`).join(', ');
    const mikropistList = MIKROPIST_AGENTS.map(a => `'${a}'`).join(', ');

    // Fetch all data + service mapping in parallel
    const [incomeRows, expenseRows, serviceMaps] = await Promise.all([
      sequelize.query(`
        SELECT
          CASE WHEN UPPER(TRIM(sales_agent)) = ANY(ARRAY[${ofeilesList}])
               THEN 'ΟΦΕΙΛΕΣ'
               WHEN UPPER(TRIM(sales_agent)) = ANY(ARRAY[${mikropistList}])
               THEN 'ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ'
               ELSE 'ΕΠΙΧΟΡΗΓΟΥΜΕΝΑ ΠΡΟΓΡΑΜΜΑΤΑ'
          END AS department,
          COALESCE(SUM(amount_collected), 0) AS income,
          COUNT(*) AS count
        FROM income
        WHERE ${incomeDate.condition || '1=1'}
        GROUP BY department
      `, { replacements: rep, type: QueryTypes.SELECT }),

      sequelize.query(`
        SELECT
          related_service,
          category,
          supplier,
          COALESCE(SUM(amount), 0) AS expenses,
          COUNT(*) AS count
        FROM expenses
        WHERE ${expenseDate.condition || '1=1'}
        GROUP BY related_service, category, supplier
        ORDER BY related_service NULLS LAST, expenses DESC
      `, { replacements: rep, type: QueryTypes.SELECT }),

      ServiceDepartmentMap.findAll({ raw: true }),
    ]);

    // Build service→department lookup
    const svcMap = {};
    for (const m of serviceMaps) svcMap[m.service_name] = m.department;

    // Distribute expenses using priority rules:
    // 1. ΜΙΣΘΟΔΟΣΙΑ by supplier name → specific dept
    //    IKA/unmatched payroll → proportional split based on direct payroll ratio
    // 2. ΝΟΜΙΚΗ ΥΠΟΣΤΗΡΙΞΗ → always ΟΦΕΙΛΕΣ
    // 3. related_service mapping → mapped dept or overhead
    const deptExpenses  = Object.fromEntries(DEPT_NAMES.map(d => [d, 0]));
    const deptCounts    = Object.fromEntries(DEPT_NAMES.map(d => [d, 0]));
    const deptBreakdown = Object.fromEntries(DEPT_NAMES.map(d => [d, {}]));
    let overheadTotal = 0;
    let overheadCount = 0;
    const overheadBreakdown = {};
    const directPayroll = Object.fromEntries(DEPT_NAMES.map(d => [d, 0]));
    let unmatchedPayroll = 0;
    let unmatchedPayrollCount = 0;

    for (const row of expenseRows) {
      const amt = parseFloat(row.expenses || 0);
      const cnt = parseInt(row.count || 0);
      const cat = row.category || 'Άλλο';
      const dept = getDeptForExpense(row, svcMap);
      const isPayroll = nrmGr(row.category || '').includes(PAYROLL_CAT_KEY);

      if (dept) {
        deptExpenses[dept] += amt;
        deptCounts[dept]   += cnt;
        deptBreakdown[dept][cat] = (deptBreakdown[dept][cat] || 0) + amt;
        if (isPayroll) directPayroll[dept] += amt;
      } else if (isPayroll) {
        // Unmatched payroll (IKA, ΕΦΚΑ institutional) → split proportionally later
        unmatchedPayroll += amt;
        unmatchedPayrollCount += cnt;
      } else {
        overheadTotal += amt;
        overheadCount += cnt;
        overheadBreakdown[cat] = (overheadBreakdown[cat] || 0) + amt;
      }
    }

    // Split IKA/unmatched payroll proportionally based on direct employee payroll ratio
    const totalDirect = DEPT_NAMES.reduce((s, d) => s + directPayroll[d], 0);
    if (unmatchedPayroll !== 0) {
      for (const d of DEPT_NAMES) {
        const ratio = totalDirect > 0 ? directPayroll[d] / totalDirect : 0.5;
        const share = unmatchedPayroll * ratio;
        deptExpenses[d] += share;
        deptCounts[d]   += Math.round(unmatchedPayrollCount * ratio);
        deptBreakdown[d]['ΜΙΣΘΟΔΟΣΙΑ-ΕΡΓΑΤΙΚΑ'] = (deptBreakdown[d]['ΜΙΣΘΟΔΟΣΙΑ-ΕΡΓΑΤΙΚΑ'] || 0) + share;
      }
    }

    // Apply equal overhead split across all departments
    const share = overheadTotal / DEPT_NAMES.length;
    for (const d of DEPT_NAMES) {
      deptExpenses[d] += share;
      for (const [cat, amt] of Object.entries(overheadBreakdown)) {
        deptBreakdown[d][cat] = (deptBreakdown[d][cat] || 0) + amt / DEPT_NAMES.length;
      }
    }

    const departments = DEPT_NAMES.map(name => {
      const inc = incomeRows.find(r => r.department === name);
      const income   = parseFloat(inc?.income || 0);
      const expenses = parseFloat((deptExpenses[name] || 0).toFixed(2));
      const profit   = parseFloat((income - expenses).toFixed(2));
      const breakdown = Object.entries(deptBreakdown[name] || {})
        .map(([category, amount]) => ({ category, expenses: parseFloat(amount.toFixed(2)) }))
        .sort((a, b) => b.expenses - a.expenses);
      return {
        name,
        income,
        income_count: parseInt(inc?.count || 0),
        expenses,
        expenses_count: deptCounts[name] || 0,
        profit,
        margin_pct: income > 0 ? parseFloat(((profit / income) * 100).toFixed(1)) : 0,
        expense_breakdown: breakdown,
      };
    });

    res.json({
      departments,
      overhead: {
        total: parseFloat(overheadTotal.toFixed(2)),
        count: overheadCount,
        per_dept: parseFloat((overheadTotal / 2).toFixed(2)),
        breakdown: Object.entries(overheadBreakdown)
          .map(([category, expenses]) => ({ category, expenses: parseFloat(expenses.toFixed(2)) }))
          .sort((a, b) => b.expenses - a.expenses),
      },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/available-years', async (req, res) => {
  try {
    const rows = await sequelize.query(
      `SELECT DISTINCT EXTRACT(YEAR FROM sale_date)::int AS year
       FROM income
       WHERE sale_date IS NOT NULL
       ORDER BY year DESC`,
      { type: QueryTypes.SELECT }
    );
    res.json(rows.map(r => r.year).filter(Boolean));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Years that have ΜΙΣΘΟΔΟΣΙΑ-ΕΡΓΑΤΙΚΑ expenses (for payroll tab year picker)
router.get('/payroll-years', async (req, res) => {
  try {
    const rows = await sequelize.query(
      `SELECT DISTINCT EXTRACT(YEAR FROM date)::int AS year
       FROM expenses
       WHERE UPPER(TRIM(category)) LIKE '%ΜΙΣΘΟΔΟΣΙΑ%ΕΡΓΑΤΙΚΑ%'
         AND date IS NOT NULL
       ORDER BY year DESC`,
      { type: QueryTypes.SELECT }
    );
    res.json(rows.map(r => r.year).filter(Boolean));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/available-case-years', async (req, res) => {
  try {
    const rows = await sequelize.query(
      `SELECT DISTINCT EXTRACT(YEAR FROM created_at)::int AS year
       FROM service_agreements
       WHERE created_at IS NOT NULL
       ORDER BY year DESC`,
      { type: QueryTypes.SELECT }
    );
    res.json(rows.map(r => r.year).filter(Boolean));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/service-trend', async (req, res) => {
  try {
    const { service_type, year } = req.query;
    if (!service_type) {
      // Return distinct service types when called without parameters
      const types = await sequelize.query(
        `SELECT DISTINCT service_type FROM income WHERE service_type IS NOT NULL ORDER BY service_type`,
        { type: QueryTypes.SELECT }
      );
      return res.json(types.map(r => r.service_type));
    }
    const whereYear = year ? `AND EXTRACT(YEAR FROM sale_date) = ${parseInt(year)}` : '';
    const rows = await sequelize.query(`
      SELECT
        EXTRACT(YEAR FROM sale_date)::int AS year,
        EXTRACT(MONTH FROM sale_date)::int AS month,
        TO_CHAR(DATE_TRUNC('month', sale_date), 'YYYY-MM') AS period,
        COUNT(*) AS count,
        COALESCE(SUM(amount_collected), 0) AS total,
        COALESCE(SUM(amount_application), 0) AS total_application,
        COALESCE(SUM(amount_implementation), 0) AS total_implementation
      FROM income
      WHERE service_type = :service_type ${whereYear}
      GROUP BY year, month, period
      ORDER BY year, month
    `, { replacements: { service_type }, type: QueryTypes.SELECT });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
