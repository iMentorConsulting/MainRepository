import axios from 'axios'

// Base URL for client-facing portal links (preview pages sent to clients via Viber/email).
// Set VITE_PORTAL_URL in Railway env to the custom domain (e.g. https://portal.i-mentor.gr).
// Falls back to the current origin so local dev still works.
export const PORTAL_BASE = (import.meta.env.VITE_PORTAL_URL || '').replace(/\/$/, '') || window.location.origin

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  headers: { 'Content-Type': 'application/json' },
})

// Inject Bearer token from localStorage on every request
api.interceptors.request.use(config => {
  try {
    const stored = localStorage.getItem('debt-auth')
    if (stored) {
      const { token } = JSON.parse(stored)
      if (token) config.headers.Authorization = `Bearer ${token}`
    }
  } catch {}
  return config
})

// On 401, clear session and reload to login screen
api.interceptors.response.use(
  res => res,
  err => {
    if (err.response?.status === 401 && !err.config?.url?.includes('/auth/login')) {
      localStorage.removeItem('debt-auth')
      window.location.reload()
    }
    return Promise.reject(err)
  }
)

export const loginUser = (employee, password) => api.post('/auth/login', { employee, password })

// Cases
export const listCases = (params) => api.get('/cases/', { params })
export const getCase = (id) => api.get(`/cases/${id}`)
export const createCase = (data) => api.post('/cases/', data)
export const createBankruptcyCase = (id) => api.post(`/cases/${id}/create-bankruptcy`)
export const updateCase = (id, data) => api.put(`/cases/${id}`, data)
export const deleteCase = (id) => api.delete(`/cases/${id}`)
export const saveActualResults = (id, data) => api.patch(`/cases/${id}/actual`, data)
export const duplicateCase = (id) => api.post(`/cases/${id}/duplicate`)
export const updateContact = (id, data) => api.patch(`/cases/${id}/contact`, data)
export const patchOffer = (id, commercial_offer) => api.patch(`/cases/${id}/offer`, { commercial_offer })
export const notifyPricingApproval = (id, data) => api.post(`/cases/${id}/notify-pricing-approval`, data)
export const approveWinback = (id, approve, overrides = {}) => api.post(`/cases/${id}/approve-winback`, { approve, ...overrides })
export const requestWinback = (id, data) => api.post(`/cases/${id}/request-winback`, data)
export const cancelWinbackRequest = (id) => api.post(`/cases/${id}/cancel-winback-request`)
export const sendWinback = (id, channel, message, subject) => api.post(`/cases/${id}/send-winback`, { channel, message, subject })
export const sendViber = (id, data) => api.post(`/cases/${id}/send-viber`, data)
export const sendEmail = (id, data) => api.post(`/cases/${id}/send-email`, data)

// In-app notifications (toast + sound)
export const getPendingNotifications = () => api.get('/notifications/pending')

// External referrals (LOGISTIS Accountant Portal)
export const listPendingExternalCases = () => api.get('/cases/', { params: { status: 'pending_external' } })
export const acceptExternalCase = (id, employee) => api.post(`/cases/${id}/accept-external`, { employee })
export const pushExternalStatus = (id, data) => api.post(`/cases/${id}/external-status`, data)

// Finance / Payroll
export const getPayrollTargets = () => api.get('/finance/payroll-targets/current')

// Accountant outreach (Logistis)
export const getMyAccountantAssignment = () => api.get('/accountants/my')
export const assignNextAccountant = () => api.post('/accountants/my/assign-next')
export const updateAccountantStatus = (assignmentId, status, notes) => api.patch('/accountants/my/status', { assignment_id: assignmentId, status, notes })
export const getAccountantPool = () => api.get('/accountants/pool')
export const getAccountantAdminOverview = () => api.get('/accountants/admin/overview')
export const adminForceSkip = (employee, assignmentId = null) => api.post(`/accountants/admin/force-skip/${employee}`, assignmentId ? { assignment_id: assignmentId } : {})
export const adminForceAssign = (employee, accountant_id = null) => api.post(`/accountants/admin/force-assign/${employee}`, accountant_id ? { accountant_id } : {})

// Finance intake (payment recording → external Finance system)
export const recordFinancePayment = (payload) => api.post('/finance-intake', payload)
export const getFinancePayments = (caseId) => api.get(`/finance-intake/case/${caseId}`)

// Config
export const getPricingConfig = () => api.get('/config/pricing')
export const putPricingConfig = (data) => api.put('/config/pricing', data)
export const getLeadTemplates = () => api.get('/config/lead-templates')
export const putLeadTemplates = (data) => api.put('/config/lead-templates', data)
export const getLeadDistribution = () => api.get('/config/lead-distribution')
export const saveLeadDistribution = (data) => api.put('/config/lead-distribution', data)
export const getLeadLinks = () => api.get('/config/lead-links')
export const putLeadLinks = (data) => api.put('/config/lead-links', data)

// Statistics
export const getOverview = () => api.get('/statistics/overview')
export const getEmployeeStats = (employee) => api.get(`/statistics/employee/${employee}`)
export const getComparison = () => api.get('/statistics/comparison')

// Analytics
export const getAnalyticsPipelineStats = (employee, dateFrom, dateTo) => {
  const params = {}
  if (employee) params.employee = employee
  if (dateFrom) params.date_from = dateFrom
  if (dateTo) params.date_to = dateTo
  return api.get('/analytics/pipeline-stats', { params })
}
export const getAnalyticsPipelineStatsByEmployee = (dateFrom, dateTo, service) => {
  const params = {}
  if (dateFrom) params.date_from = dateFrom
  if (dateTo) params.date_to = dateTo
  if (service) params.service = service
  return api.get('/analytics/pipeline-stats-by-employee', { params })
}

// Leads
export const listLeads = (params) => api.get('/leads/', { params, paramsSerializer: p => {
  const sp = new URLSearchParams()
  Object.entries(p).forEach(([k, v]) => {
    if (Array.isArray(v)) v.forEach(val => sp.append(k, val))
    else if (v !== undefined && v !== null && v !== '') sp.append(k, v)
  })
  return sp.toString()
}})
export const getLead = (id) => api.get(`/leads/${id}`)
export const patchLead = (id, data) => api.patch(`/leads/${id}`, data)
export const deleteLead = (id) => api.delete(`/leads/${id}`)
export const addLeadComment = (id, text, author) => api.post(`/leads/${id}/comment`, { text, author })
export const editLeadComment = (id, idx, text) => api.patch(`/leads/${id}/comment/${idx}`, { text })
export const deleteLeadComment = (id, idx) => api.delete(`/leads/${id}/comment/${idx}`)
export const syncLeads = (full = false) => api.post(`/leads/sync${full ? '?full=true' : ''}`)
export const getLeadSheetHeaders = () => api.get('/leads/sheet-headers')
export const normalizeLeadStatuses = () => api.post('/leads/normalize-statuses')
export const sendLeadViber = (id, message) => api.post(`/leads/${id}/send-viber`, { message })
export const sendLeadEmail = (id, to, subject, body) => api.post(`/leads/${id}/send-email`, { to, subject, body })
export const logCallAttempt = (id, answered, durationSeconds, notes) => api.post(`/leads/${id}/call-attempt`, { answered, duration_seconds: durationSeconds, notes })
export const getCallStatsByConsultant = (dateFrom, dateTo) => {
  const params = {}
  if (dateFrom) params.date_from = dateFrom
  if (dateTo) params.date_to = dateTo
  return api.get('/leads/calls/stats-by-consultant', { params })
}
export const getViberStatsByConsultant = (dateFrom, dateTo) => {
  const params = {}
  if (dateFrom) params.date_from = dateFrom
  if (dateTo) params.date_to = dateTo
  return api.get('/leads/viber/stats-by-consultant', { params })
}
export const getConsultantPerformanceMetrics = (dateFrom, dateTo) => {
  const params = {}
  if (dateFrom) params.date_from = dateFrom
  if (dateTo) params.date_to = dateTo
  return api.get('/leads/performance/consultant-metrics', { params })
}
export const bulkImportCallsAndVibers = (data) => api.post('/leads/admin/import-bulk', data)
export const getLeadsReporting = () => api.get('/leads/reporting')
export const getLeadsDailyVolume = () => api.get('/leads/daily-volume')
export const getLeadsConversion = () => api.get('/leads/conversion')
export const getLeadsCountByConsultant = (dateFrom, dateTo) => {
  const params = {}
  if (dateFrom) params.date_from = dateFrom
  if (dateTo) params.date_to = dateTo
  return api.get('/leads/count-by-consultant', { params })
}
export const getLeadsDebugRaw = () => api.get('/leads/debug-raw')
export const getLeadsTestSimple = () => api.get('/leads/test-simple')

// Health / diagnostics
export const getHealth = () => api.get('/health')

// Phone — hang up the active call in the user's softphone.
// Tries two mechanisms:
//  1. PhoneLite's local HTTP API via Image() (bypasses CORS/mixed-content for localhost)
//     PhoneLite must have HTTP interface enabled; default port 7070
//  2. MicroSIP's registered "msip:" URI scheme — MicroSIP parses "msip:hangupall"
//     and hangs up all non-incoming calls (works if MicroSIP is installed and
//     registered as the msip: protocol handler, the default on install)
export const hangupCall = () => {
  // Fire the msip: navigation synchronously so it stays within the click's
  // user-activation window — browsers silently block custom-protocol
  // navigations triggered from async callbacks (e.g. after a Promise/setTimeout).
  try {
    window.location.href = 'msip:hangupall'
  } catch {}

  return new Promise(resolve => {
    const img = new Image()
    img.onload = img.onerror = resolve
    img.src = `http://127.0.0.1:7070/hangup?_=${Date.now()}`
    setTimeout(resolve, 500)
  })
}

// Leads — manual create
export const createLead = (data) => api.post('/leads/create', data)

// Admin / backup
export const triggerBackup = () => api.post('/admin/backup-now')
export const getBackupStatus = () => api.get('/admin/backup-status')
export const verifyBackup = () => api.post('/admin/backup-verify')
export const exportData = async () => {
  const res = await api.get('/admin/export', { responseType: 'blob' })
  const url = URL.createObjectURL(res.data)
  const a = document.createElement('a')
  const date = new Date().toISOString().slice(0, 10)
  a.href = url
  a.download = `Exodikastikos-backup_${date}.json.gz`
  a.click()
  URL.revokeObjectURL(url)
}

// Incoming-call pop-up (softphone script)
export const getCallKey = () => api.get('/calls/my-key')
export const regenerateCallKey = () => api.post('/calls/my-key/regenerate')
export const lookupCallNumber = (number) => api.get('/calls/lookup', { params: { number } })
export const getRecentCalls = () => api.get('/calls/recent')

// Unified Inbox (Viber + email)
export const getInboxSummary = (afterId) => api.get('/inbox/summary', { params: afterId != null ? { after_id: afterId } : {} })
export const getInboxConversations = (params) => api.get('/inbox/conversations', { params })
export const getInboxThread = (ref) => api.get('/inbox/thread', { params: ref })
export const markInboxRead = (ref) => api.post('/inbox/read', ref)
export const markInboxUnread = (ref) => api.post('/inbox/unread', ref)
export const sendInboxMessage = (data) => api.post('/inbox/send', data)
export const sendInboxMedia = (leadId, file, text = '') => {
  const fd = new FormData()
  fd.append('lead_id', leadId)
  fd.append('text', text)
  fd.append('file', file)
  return api.post('/inbox/send-media', fd, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 90000 })
}
export const getInboxClientLeads = (leadId) => api.get(`/inbox/client-leads/${leadId}`)
export const getInboxStatus = () => api.get('/inbox/status')
export const startInboxBackfill = () => api.post('/inbox/backfill')

// Public (no auth)
export const getPublicCase = (token, vat, notrack = false) => {
  const params = {}
  if (vat) params.vat = vat
  if (notrack) params.notrack = '1'
  return api.get(`/public/case/${token}`, Object.keys(params).length ? { params } : {})
}
export const markPortalInterested = (token) => api.post(`/public/case/${token}/interested`)
export const getPublicStats = () => api.get('/public/stats')

// Θέμις — AI lead-screening chat agent
export const getThemisSettings = () => api.get('/config/themis-settings')
export const putThemisSettings = (data) => api.put('/config/themis-settings', data)
export const themisGetSession = (token) => api.get(`/themis/${token}`)
export const themisSendMessage = (token, text) => api.post(`/themis/${token}/message`, { text })
export const getThemisTranscript = (leadId) => api.get(`/themis/lead/${leadId}/transcript`)
export const getThemisSessions = () => api.get('/themis/sessions')

// IRIS payments (DIAS Request to Pay)
export const createIrisPayment = (data) => api.post('/payments/iris/create', data)
export const listIrisPayments = () => api.get('/payments/iris')
export const getIrisPayment = (paymentId) => api.get(`/payments/iris/${paymentId}`)
export const recheckIrisPayment = (paymentId) => api.post(`/payments/iris/${paymentId}/recheck`)

// ΛΟΓΙΣΤΗΣ Integration — External Lead Creation
// Direct redirect flow: creates a lead and returns themis_url for immediate redirect
// No authentication required (public endpoint for external systems)
export const createLeadExternal = (data) => {
  // Create a special axios instance without Bearer token for this external endpoint
  const externalApi = axios.create({
    baseURL: import.meta.env.VITE_API_URL || '/api',
    headers: { 'Content-Type': 'application/json' },
  })
  return externalApi.post('/external/create-lead', data)
}

export default api
