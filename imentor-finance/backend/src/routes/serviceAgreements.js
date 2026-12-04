const router = require('express').Router();
const { Op, QueryTypes } = require('sequelize');
const ServiceAgreement = require('../models/ServiceAgreement');
const sequelize = require('../config/db');

// Exported so income routes can call it after creating/updating income records
async function checkAndAutoStatus(saId) {
  try {
    const sa = await ServiceAgreement.findByPk(saId);
    if (!sa || COMPLETED_STATUSES.includes(sa.status)) return;
    const [row] = await sequelize.query(
      `SELECT COALESCE(SUM(amount_collected),0) AS total FROM income WHERE service_agreement_id = :id`,
      { replacements: { id: saId }, type: QueryTypes.SELECT }
    );
    const collected = parseFloat(row?.total || 0);
    const application = parseFloat(sa.amount_application || 0);
    const implementation = parseFloat(sa.amount_implementation || 0);
    const target = application + implementation;
    if (collected > 0 && target > 0 && collected >= target) {
      await sa.update({ status: 'ΟΛΟΚΛΗΡΩΜΕΝΕΣ ΕΠΙΤΥΧΩΣ' });
    }
  } catch (e) {
    console.error('checkAndAutoStatus failed:', e.message);
  }
}

// ── GET /pivot — service × status cross-tab ──────────────────────────────────
router.get('/pivot', async (req, res) => {
  try {
    const { service_types, statuses, years, months } = req.query;
    const conditions = [];
    const replacements = {};

    if (service_types) {
      const list = service_types.split(',').map(s => s.trim()).filter(Boolean);
      if (list.length) {
        conditions.push(`service_type IN (:serviceList)`);
        replacements.serviceList = list;
      }
    }
    if (statuses) {
      const list = statuses.split(',').map(s => s.trim()).filter(Boolean);
      if (list.length) {
        conditions.push(`status IN (:statusList)`);
        replacements.statusList = list;
      }
    }
    if (years && months) {
      const yList = years.split(',').map(s => s.trim()).filter(Boolean);
      const mList = months.split(',').map(s => s.trim()).filter(Boolean);
      const dateParts = [];
      for (const y of yList) {
        for (const m of mList) {
          const mm = m.padStart(2, '0');
          const lastDay = new Date(parseInt(y), parseInt(m), 0).getDate();
          dateParts.push(`"createdAt" BETWEEN '${y}-${mm}-01' AND '${y}-${mm}-${String(lastDay).padStart(2,'0')}'`);
        }
      }
      if (dateParts.length) conditions.push(`(${dateParts.join(' OR ')})`);
    } else if (years) {
      const yList = years.split(',').map(s => s.trim()).filter(Boolean);
      if (yList.length) {
        const yParts = yList.map(y => `"createdAt" BETWEEN '${y}-01-01' AND '${y}-12-31'`);
        conditions.push(`(${yParts.join(' OR ')})`);
      }
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await sequelize.query(`
      SELECT
        COALESCE(NULLIF(TRIM(service_type), ''), 'Χωρίς Υπηρεσία') AS service_type,
        COALESCE(NULLIF(TRIM(status), ''), 'Χωρίς Κατάσταση') AS status,
        COUNT(*) AS cnt,
        COALESCE(SUM(amount_application), 0) AS sum_application,
        COALESCE(SUM(amount_implementation), 0) AS sum_implementation
      FROM service_agreements
      ${where}
      GROUP BY 1, 2
      ORDER BY 1, 2
    `, { replacements, type: QueryTypes.SELECT });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/stats', async (req, res) => {
  try {
    const counts = await ServiceAgreement.findAll({
      attributes: ['status', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
      group: ['status'],
      raw: true
    });
    const byStatus = {};
    let total = 0;
    for (const { status, count } of counts) {
      byStatus[status] = parseInt(count);
      total += parseInt(count);
    }
    res.json({ total, byStatus });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /service-types — distinct service_type values for the current filter set ──
// Used to limit the "Υπηρεσία" filter dropdown to services actually present
// under the other active filters (status, sales_agent, search, sale dates).
router.get('/service-types', async (req, res) => {
  try {
    const { status, search, sales_agent, sale_year, sale_years, sale_month, sale_months } = req.query;
    const where = {};
    const multiVal = v => {
      const list = String(v).split(',').map(s => s.trim()).filter(Boolean);
      return list.length > 1 ? { [Op.in]: list } : list[0];
    };
    if (status) where.status = multiVal(status);
    if (sales_agent) where.sales_agent = multiVal(sales_agent);
    if (search) where[Op.or] = [
      { customer_name: { [Op.iLike]: `%${search}%` } },
      { service_type: { [Op.iLike]: `%${search}%` } }
    ];

    const validYear  = n => Number.isInteger(n) && n >= 2000 && n <= 2100;
    const validMonth = n => Number.isInteger(n) && n >= 1    && n <= 12;
    const yearVals = sale_years
      ? sale_years.split(',').map(y => parseInt(y.trim(), 10)).filter(validYear)
      : sale_year ? [parseInt(sale_year, 10)].filter(validYear) : [];
    const monthVals = sale_months
      ? sale_months.split(',').map(m => parseInt(m.trim(), 10)).filter(validMonth)
      : sale_month ? [parseInt(sale_month, 10)].filter(validMonth) : [];
    if (yearVals.length || monthVals.length) {
      const saleDateParts = ['service_agreement_id IS NOT NULL'];
      const saleDateReplacements = {};
      if (yearVals.length) { saleDateParts.push('EXTRACT(YEAR FROM sale_date) IN (:saleYears)'); saleDateReplacements.saleYears = yearVals; }
      if (monthVals.length) { saleDateParts.push('EXTRACT(MONTH FROM sale_date) IN (:saleMonths)'); saleDateReplacements.saleMonths = monthVals; }
      const incomeIds = await sequelize.query(
        `SELECT DISTINCT service_agreement_id FROM income WHERE ${saleDateParts.join(' AND ')}`,
        { replacements: saleDateReplacements, type: QueryTypes.SELECT }
      );
      const saleFilterIds = incomeIds.map(r => r.service_agreement_id).filter(Boolean);
      where.id = { [Op.in]: saleFilterIds.length ? saleFilterIds : [-1] };
    }

    const rows = await ServiceAgreement.findAll({
      where: { ...where, service_type: { [Op.ne]: null } },
      attributes: [[sequelize.fn('DISTINCT', sequelize.col('service_type')), 'service_type']],
      raw: true,
    });
    const types = rows.map(r => r.service_type).filter(Boolean).sort((a, b) => a.localeCompare(b, 'el'));
    res.json(types);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /income-statuses — distinct income work_status values ────────────────
// Used to populate the "Κατ. Εσόδων" filter dropdown with all values present in income.
router.get('/income-statuses', async (req, res) => {
  try {
    const rows = await sequelize.query(`
      SELECT DISTINCT work_status FROM income WHERE work_status IS NOT NULL AND TRIM(work_status) <> ''
    `, { type: QueryTypes.SELECT });
    const statuses = rows.map(r => r.work_status).filter(Boolean).sort((a, b) => a.localeCompare(b, 'el'));
    res.json(statuses);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/', async (req, res) => {
  try {
    const { status, customer_id, customer_name, search, sales_agent, service_type, sale_year, sale_years, sale_month, sale_months, missing_dates, limit = 50, offset = 0, page, sort_field, sort_dir } = req.query;
    const actualOffset = page ? (parseInt(page) - 1) * parseInt(limit) : parseInt(offset);
    const where = {};
    const multiVal = v => {
      const list = String(v).split(',').map(s => s.trim()).filter(Boolean);
      return list.length > 1 ? { [Op.in]: list } : list[0];
    };
    if (status) where.status = multiVal(status);
    if (customer_id) where.customer_id = parseInt(customer_id);
    if (customer_name) where.customer_name = { [Op.iLike]: `%${customer_name}%` };
    if (sales_agent) where.sales_agent = multiVal(sales_agent);
    if (service_type) where.service_type = multiVal(service_type);
    if (search) where[Op.or] = [
      { customer_name: { [Op.iLike]: `%${search}%` } },
      { service_type: { [Op.iLike]: `%${search}%` } }
    ];
    if (missing_dates === 'true') {
      const missingCond = { [Op.or]: [{ approval_date: null }, { completion_deadline: null }] };
      if (where[Op.or]) {
        where[Op.and] = [{ [Op.or]: where[Op.or] }, missingCond];
        delete where[Op.or];
      } else {
        Object.assign(where, missingCond);
      }
    }
    // Filter by first income sale_date year/month — fully parameterized, no string interpolation
    const saleDateParts = ['service_agreement_id IS NOT NULL'];
    const saleDateReplacements = {};
    const validYear  = n => Number.isInteger(n) && n >= 2000 && n <= 2100;
    const validMonth = n => Number.isInteger(n) && n >= 1    && n <= 12;
    const yearVals = sale_years
      ? sale_years.split(',').map(y => parseInt(y.trim(), 10)).filter(validYear)
      : sale_year ? [parseInt(sale_year, 10)].filter(validYear) : [];
    const monthVals = sale_months
      ? sale_months.split(',').map(m => parseInt(m.trim(), 10)).filter(validMonth)
      : sale_month ? [parseInt(sale_month, 10)].filter(validMonth) : [];
    if (yearVals.length) {
      saleDateParts.push('EXTRACT(YEAR FROM sale_date) IN (:saleYears)');
      saleDateReplacements.saleYears = yearVals;
    }
    if (monthVals.length) {
      saleDateParts.push('EXTRACT(MONTH FROM sale_date) IN (:saleMonths)');
      saleDateReplacements.saleMonths = monthVals;
    }
    if (saleDateParts.length > 1) {
      const incomeIds = await sequelize.query(
        `SELECT DISTINCT service_agreement_id FROM income WHERE ${saleDateParts.join(' AND ')}`,
        { replacements: saleDateReplacements, type: QueryTypes.SELECT }
      );
      const saleFilterIds = incomeIds.map(r => r.service_agreement_id).filter(Boolean);
      where.id = { [Op.in]: saleFilterIds.length ? saleFilterIds : [-1] };
    }
    const ALLOWED_SORT = ['customer_name', 'service_type', 'status', 'amount_application', 'amount_implementation', 'approval_date', 'createdAt', 'sales_agent', 'vat_number'];
    const sf = ALLOWED_SORT.includes(sort_field) ? sort_field : 'createdAt';
    const sd = (sort_dir || '').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    // Run paginated results + aggregate queries in parallel
    const [
      { count, rows },
      saSums,
      statusCounts,
      allIds,
    ] = await Promise.all([
      ServiceAgreement.findAndCountAll({ where, limit: parseInt(limit), offset: actualOffset, order: [[sf, sd]] }),
      ServiceAgreement.findOne({
        where,
        attributes: [
          [sequelize.fn('COALESCE', sequelize.fn('SUM', sequelize.col('amount_application')), 0), 'total_application'],
          [sequelize.fn('COALESCE', sequelize.fn('SUM', sequelize.col('amount_implementation')), 0), 'total_implementation'],
        ],
        raw: true,
      }),
      ServiceAgreement.findAll({
        where,
        attributes: ['status', [sequelize.fn('COUNT', sequelize.col('id')), 'cnt']],
        group: ['status'],
        raw: true,
      }),
      ServiceAgreement.findAll({ where, attributes: ['id'], raw: true }),
    ]);

    // Sum collected income for all filtered agreement IDs
    const filteredIds = allIds.map(r => r.id);
    let totalCollected = 0;
    if (filteredIds.length > 0) {
      const [cr] = await sequelize.query(
        `SELECT COALESCE(SUM(amount_collected), 0) AS total FROM income WHERE service_agreement_id IN (:ids)`,
        { replacements: { ids: filteredIds }, type: QueryTypes.SELECT }
      );
      totalCollected = parseFloat(cr?.total || 0);
    }

    const filteredByStatus = {};
    for (const { status, cnt } of statusCounts) filteredByStatus[status] = parseInt(cnt);

    const sums = {
      application:    parseFloat(saSums?.total_application    || 0),
      implementation: parseFloat(saSums?.total_implementation || 0),
      collected:      totalCollected,
    };

    // Enrich agreements with collected income; non-fatal if it fails
    const idMap = new Map();
    const nameMap = new Map();
    try {
      // Primary: match by service_agreement_id (for income records properly linked)
      const byId = await sequelize.query(`
        SELECT service_agreement_id,
               MIN(sale_date) AS first_sale_date,
               COALESCE(SUM(amount_collected), 0) AS total_collected,
               COUNT(*) AS payment_count
        FROM income
        WHERE service_agreement_id IS NOT NULL
        GROUP BY service_agreement_id
      `, { type: QueryTypes.SELECT });
      for (const row of byId) {
        idMap.set(Number(row.service_agreement_id), {
          total: parseFloat(row.total_collected || 0),
          count: parseInt(row.payment_count || 0),
          first_sale_date: row.first_sale_date || null
        });
      }
      // Fallback: match by (customer_name + service_type) for imported data without agreement link
      const byName = await sequelize.query(`
        SELECT LOWER(TRIM(customer_name)) || '|' || COALESCE(LOWER(TRIM(service_type)), '') AS name_svc_key,
               COALESCE(SUM(amount_collected), 0) AS total_collected,
               COUNT(*) AS payment_count
        FROM income
        WHERE customer_name IS NOT NULL
        GROUP BY name_svc_key
      `, { type: QueryTypes.SELECT });
      for (const row of byName) {
        nameMap.set(row.name_svc_key, {
          total: parseFloat(row.total_collected || 0),
          count: parseInt(row.payment_count || 0)
        });
      }
      // Latest work_status — most recent income record per agreement / per customer+service
      const latestById = await sequelize.query(`
        SELECT DISTINCT ON (service_agreement_id) service_agreement_id, work_status
        FROM income
        WHERE service_agreement_id IS NOT NULL
        ORDER BY service_agreement_id, sale_date DESC NULLS LAST, id DESC
      `, { type: QueryTypes.SELECT });
      for (const row of latestById) {
        const e = idMap.get(Number(row.service_agreement_id));
        if (e) e.latest_status = row.work_status || null;
      }
      const latestByName = await sequelize.query(`
        SELECT DISTINCT ON (name_svc_key) name_svc_key, work_status FROM (
          SELECT LOWER(TRIM(customer_name)) || '|' || COALESCE(LOWER(TRIM(service_type)), '') AS name_svc_key,
                 work_status, sale_date, id
          FROM income WHERE customer_name IS NOT NULL
        ) t
        ORDER BY name_svc_key, sale_date DESC NULLS LAST, id DESC
      `, { type: QueryTypes.SELECT });
      for (const row of latestByName) {
        const e = nameMap.get(row.name_svc_key);
        if (e) e.latest_status = row.work_status || null;
      }
    } catch (enrichErr) {
      console.error('Income enrichment failed (non-fatal):', enrichErr.message);
    }

    const enriched = rows.map(sa => {
      const byIdMatch = idMap.get(sa.id);
      const nameKey = `${(sa.customer_name || '').toLowerCase().trim()}|${(sa.service_type || '').toLowerCase().trim()}`;
      const byNameMatch = nameMap.get(nameKey);
      const inc = byIdMatch || byNameMatch || { total: 0, count: 0, first_sale_date: null, latest_status: null };
      return { ...sa.toJSON(), income_collected: inc.total, income_payment_count: inc.count, first_sale_date: inc.first_sale_date, latest_income_status: inc.latest_status || null };
    });

    res.json({ data: enriched, total: count, sums, byStatus: filteredByStatus });

    // Background: auto-update statuses based on collected income
    setImmediate(() => {
      for (const row of enriched) {
        if (COMPLETED_STATUSES.includes(row.status)) continue;
        const application = parseFloat(row.amount_application || 0);
        const implementation = parseFloat(row.amount_implementation || 0);
        const collected = parseFloat(row.income_collected || 0);
        const target = application + implementation;
        if (collected > 0 && target > 0 && collected >= target) {
          ServiceAgreement.update({ status: 'ΟΛΟΚΛΗΡΩΜΕΝΕΣ ΕΠΙΤΥΧΩΣ' }, { where: { id: row.id } }).catch(() => {});
        }
      }
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const COMPLETED_STATUSES = ['ΟΛΟΚΛΗΡΩΜΕΝΕΣ ΕΠΙΤΥΧΩΣ', 'ΟΛΟΚΛΗΡΩΜΕΝΕΣ FAIL'];

async function applyAutoStatus(sa) {
  if (COMPLETED_STATUSES.includes(sa.status)) return;
  const [row] = await sequelize.query(
    `SELECT COALESCE(SUM(amount_collected),0) AS total FROM income WHERE service_agreement_id = :id`,
    { replacements: { id: sa.id }, type: QueryTypes.SELECT }
  );
  const collected = parseFloat(row?.total || 0) || parseFloat(sa.amount_collected_total || 0);
  const application = parseFloat(sa.amount_application || 0);
  const implementation = parseFloat(sa.amount_implementation || 0);
  const target = application + implementation;
  if (collected > 0 && target > 0 && collected >= target) {
    await sa.update({ status: 'ΟΛΟΚΛΗΡΩΜΕΝΕΣ ΕΠΙΤΥΧΩΣ' });
  }
}

// ── POST /bulk-dates — mass-set approval_date or completion_deadline ──────────
router.post('/bulk-dates', async (req, res) => {
  try {
    const { ids, field, mode, months, value } = req.body;
    const ALLOWED_FIELDS = ['approval_date', 'completion_deadline'];
    if (!ALLOWED_FIELDS.includes(field)) return res.status(400).json({ error: 'Invalid field' });
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'No ids provided' });

    const safeIds = ids.map(Number).filter(n => Number.isFinite(n) && n > 0);
    const agreements = await ServiceAgreement.findAll({ where: { id: safeIds } });

    let firstSaleDateMap = new Map();
    if (mode === 'months_after_agreement' && safeIds.length > 0) {
      const saleRows = await sequelize.query(
        `SELECT service_agreement_id, MIN(sale_date) AS first_sale_date FROM income WHERE service_agreement_id IN (:ids) GROUP BY service_agreement_id`,
        { replacements: { ids: safeIds }, type: QueryTypes.SELECT }
      );
      for (const row of saleRows) firstSaleDateMap.set(Number(row.service_agreement_id), row.first_sale_date);
    }

    const addMonths = (dateStr, n) => {
      const d = new Date(String(dateStr).replace(/T.*/, '') + 'T00:00:00');
      d.setMonth(d.getMonth() + parseInt(n));
      return d.toISOString().split('T')[0];
    };

    let updated = 0;
    for (const sa of agreements) {
      let dateVal = null;
      if (mode === 'fixed') {
        dateVal = value || null;
      } else if (mode === 'months_after_agreement') {
        const base = firstSaleDateMap.get(sa.id) || sa.createdAt?.toISOString().split('T')[0];
        if (base) dateVal = addMonths(base, months);
      } else if (mode === 'months_after_approval') {
        if (sa.approval_date) dateVal = addMonths(sa.approval_date, months);
      }
      if (dateVal) {
        await sa.update({ [field]: dateVal });
        updated++;
      }
    }

    res.json({ updated, skipped: agreements.length - updated });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id/outstanding', async (req, res) => {
  try {
    const sa = await ServiceAgreement.findByPk(req.params.id);
    if (!sa) return res.status(404).json({ error: 'Δεν βρέθηκε' });
    const [row] = await sequelize.query(
      `SELECT COALESCE(SUM(amount_collected),0) AS total FROM income WHERE service_agreement_id = :id`,
      { replacements: { id: sa.id }, type: QueryTypes.SELECT }
    );
    const collected = parseFloat(row?.total || 0);
    const saTotal = (parseFloat(sa.amount_application) || 0) + (parseFloat(sa.amount_implementation) || 0);
    const outstanding = Math.max(0, saTotal - collected);
    res.json({ outstanding, sa_total: saTotal, collected });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', async (req, res) => {
  try {
    const sa = await ServiceAgreement.create(req.body);
    await applyAutoStatus(sa);
    res.json(sa);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const sa = await ServiceAgreement.findByPk(req.params.id);
    if (!sa) return res.status(404).json({ error: 'Δεν βρέθηκε' });
    res.json(sa);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', async (req, res) => {
  try {
    const sa = await ServiceAgreement.findByPk(req.params.id);
    if (!sa) return res.status(404).json({ error: 'Δεν βρέθηκε' });
    await sa.update(req.body);
    await applyAutoStatus(sa);
    res.json(sa);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', async (req, res) => {
  try {
    await ServiceAgreement.destroy({ where: { id: req.params.id } });
    res.json({ deleted: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /repair-orphans — find income records with no service_agreement_id and link or
// create a ServiceAgreement for each distinct (customer_name, service_type) group.
// Returns a summary of what was created/linked so the caller can verify.
router.post('/repair-orphans', async (req, res) => {
  try {
    // All orphan income records grouped by (customer_name, service_type)
    const orphanGroups = await sequelize.query(`
      SELECT
        TRIM(customer_name)             AS customer_name,
        TRIM(COALESCE(service_type,'')) AS service_type,
        MAX(vat_number)    FILTER (WHERE vat_number IS NOT NULL AND vat_number <> '') AS vat_number,
        MAX(sales_agent)   FILTER (WHERE sales_agent IS NOT NULL AND sales_agent <> '') AS sales_agent,
        MAX(source_referral) FILTER (WHERE source_referral IS NOT NULL)                AS source_referral,
        MAX(targeting_category) FILTER (WHERE targeting_category IS NOT NULL)          AS targeting_category,
        MAX(amount_application)                                                         AS amount_application,
        MAX(amount_implementation)                                                      AS amount_implementation,
        ARRAY_AGG(id ORDER BY id)                                                       AS income_ids
      FROM income
      WHERE service_agreement_id IS NULL
        AND customer_name IS NOT NULL AND TRIM(customer_name) <> ''
      GROUP BY TRIM(customer_name), TRIM(COALESCE(service_type,''))
      ORDER BY customer_name
    `, { type: QueryTypes.SELECT });

    const created = [];
    const linked  = [];
    const errors  = [];

    for (const g of orphanGroups) {
      try {
        // Try to find an existing active SA for this customer
        const findWhere = g.vat_number
          ? { vat_number: g.vat_number, ...(g.service_type ? { service_type: g.service_type } : {}), status: { [Op.notIn]: ['ΟΛΟΚΛΗΡΩΜΕΝΕΣ ΕΠΙΤΥΧΩΣ', 'ΔΕΝ ΠΡΟΧΩΡΗΣΕ'] } }
          : { customer_name: g.customer_name, ...(g.service_type ? { service_type: g.service_type } : {}), status: { [Op.notIn]: ['ΟΛΟΚΛΗΡΩΜΕΝΕΣ ΕΠΙΤΥΧΩΣ', 'ΔΕΝ ΠΡΟΧΩΡΗΣΕ'] } };
        let sa = await ServiceAgreement.findOne({ where: findWhere, order: [['createdAt', 'DESC']] });
        let action = 'linked';
        if (!sa) {
          sa = await ServiceAgreement.create({
            customer_name:         g.customer_name,
            vat_number:            g.vat_number            || null,
            service_type:          g.service_type          || null,
            sales_agent:           g.sales_agent           || null,
            folder_agent:          g.sales_agent           || null,
            source_referral:       g.source_referral       || null,
            targeting_category:    g.targeting_category    || null,
            amount_application:    g.amount_application    || null,
            amount_implementation: g.amount_implementation || null,
            status: 'ΕΝΕΡΓΟ',
          });
          action = 'created';
        }
        // Update all orphan income records to point to this SA
        await sequelize.query(
          `UPDATE income SET service_agreement_id = :saId WHERE id = ANY(:ids)`,
          { replacements: { saId: sa.id, ids: g.income_ids }, type: QueryTypes.UPDATE }
        );
        const entry = { sa_id: sa.id, customer_name: g.customer_name, service_type: g.service_type, income_ids: g.income_ids, action };
        if (action === 'created') created.push(entry); else linked.push(entry);
      } catch (e) {
        errors.push({ customer_name: g.customer_name, error: e.message });
      }
    }

    res.json({ created_count: created.length, linked_count: linked.length, error_count: errors.length, created, linked, errors });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.checkAndAutoStatus = checkAndAutoStatus;
