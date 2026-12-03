import axios from 'axios'

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  headers: { 'Content-Type': 'application/json' },
})

// Selected property (κατάλυμα) — per business login; empty = all properties
const propertyKey = () => {
  try { return `istay_property_${JSON.parse(localStorage.getItem('auth') || 'null')?.tenant_id || ''}` } catch { return 'istay_property_' }
}
export const getSelectedProperty = () => { try { return localStorage.getItem(propertyKey()) || '' } catch { return '' } }
export const setSelectedProperty = (id) => {
  try { id ? localStorage.setItem(propertyKey(), String(id)) : localStorage.removeItem(propertyKey()) } catch {}
}
// Lists that follow the property selector
const PROPERTY_SCOPED = ['/units/', '/bookings/', '/reports/occupancy', '/reports/by-channel', '/reports/financial', '/reports/price-analytics', '/pricing/coverage', '/pricing/audit']

// Attach auth token to every request
api.interceptors.request.use((config) => {
  try {
    const auth = JSON.parse(localStorage.getItem('auth') || 'null')
    if (auth?.token) config.headers.Authorization = `Bearer ${auth.token}`
  } catch {}
  const prop = getSelectedProperty()
  if (prop && (config.method || 'get') === 'get' && PROPERTY_SCOPED.includes(config.url)) {
    config.params = { property_id: prop, ...(config.params || {}) }
  }
  return config
})

// Auto-logout on 401
api.interceptors.response.use(
  (r) => r,
  (err) => {
    if (err.response?.status === 401) {
      localStorage.removeItem('auth')
      window.location.reload()
    }
    return Promise.reject(err)
  }
)

// Auth
export const login = (data) => api.post('/auth/login', data)

// Super admin
export const superadminListTenants = () => api.get('/auth/superadmin/tenants')
export const superadminCreateTenant = (data) => api.post('/auth/superadmin/tenants', data)
export const superadminUpdateTenant = (id, data) => api.patch(`/auth/superadmin/tenants/${id}`, data)

// Units
export const getUnits = (params) => api.get('/units/', { params })
export const createUnit = (data) => api.post('/units/', data)
export const updateUnit = (id, data) => api.put(`/units/${id}`, data)
export const deleteUnit = (id) => api.delete(`/units/${id}`)

// Customers
export const getCustomers = (params) => api.get('/customers/', { params })
export const getCustomerBookings = (id) => api.get(`/customers/${id}/bookings`)
export const createCustomer = (data) => api.post('/customers/', data)
export const updateCustomer = (id, data) => api.put(`/customers/${id}`, data)
export const deleteCustomer = (id) => api.delete(`/customers/${id}`)

// Bookings
export const getBookings = (params) => api.get('/bookings/', { params })
export const createBooking = (data) => api.post('/bookings/', data)
export const updateBooking = (id, data) => api.put(`/bookings/${id}`, data)
export const deleteBooking = (id) => api.delete(`/bookings/${id}`)
export const getBookingChannels = () => api.get('/bookings/channels')
export const blockDates = (data) => api.post('/bookings/block', data)
export const saveBookingChannels = (data) => api.put('/bookings/channels', data)
export const bulkMarkBilled = (ids) => api.put('/bookings/bulk-bill', { ids })

// Bookings Excel
export const exportBookings = (params) => api.get('/bookings/export/excel', { params, responseType: 'blob' })
export const downloadTemplate = () => api.get('/bookings/template/excel', { responseType: 'blob' })
export const importBookings = (file) => {
  const fd = new FormData()
  fd.append('file', file)
  return api.post('/bookings/import/excel', fd, { headers: { 'Content-Type': 'multipart/form-data' } })
}

// Reports
export const getDashboard = () => api.get('/reports/dashboard')
export const getOccupancy = (params) => api.get('/reports/occupancy', { params })
export const getByChannel = (params) => api.get('/reports/by-channel', { params })
export const getFinancial = (params) => api.get('/reports/financial', { params })
export const getPriceAnalytics = (params) => api.get('/reports/price-analytics', { params })

// AI Advisor
export const recommendUnit = (data) => api.post('/ai/recommend-unit', data)
export const getGapAlerts = (params) => api.get('/ai/gap-alerts', { params })
export const getBookingAlerts = () => api.get('/ai/booking-alerts')
export const getGapTemplates = () => api.get('/ai/gap-templates')
export const saveGapTemplates = (data) => api.put('/ai/gap-templates', data)

// Cleaning
export const getDailyTasks = (params) => api.get('/cleaning/daily', { params })
export const getCleaningSettings = () => api.get('/cleaning/settings')
export const saveCleaningSettings = (data) => api.put('/cleaning/settings', data)

// Expenses
export const getExpenses = (params) => api.get('/expenses/', { params })
export const createExpense = (data) => api.post('/expenses/', data)
export const updateExpense = (id, data) => api.put(`/expenses/${id}`, data)
export const deleteExpense = (id) => api.delete(`/expenses/${id}`)
export const deleteAllExpenses = () => api.delete('/expenses/all')
export const bulkAssignExpenseUnit = (data) => api.post('/expenses/bulk-assign-unit', data)
export const getExpenseCategories = () => api.get('/expenses/categories')
export const getExpenseUnitTypes = () => api.get('/expenses/unit-types')
export const getExpenseVendors = () => api.get('/expenses/vendors')
export const getExpenseSummary = (params) => api.get('/expenses/summary', { params })
export const downloadExpensesTemplate = () => api.get('/expenses/template/excel', { responseType: 'blob' })
export const importExpenses = (file) => {
  const fd = new FormData(); fd.append('file', file)
  return api.post('/expenses/import/excel', fd, { headers: { 'Content-Type': 'multipart/form-data' } })
}

// Loans
export const getLoans = () => api.get('/loans/')
export const createLoan = (data) => api.post('/loans/', data)
export const updateLoan = (id, data) => api.put(`/loans/${id}`, data)
export const deleteLoan = (id) => api.delete(`/loans/${id}`)
export const getLoanTotal = (params) => api.get('/loans/total', { params })

// Maintenance
export const getMaintenanceIssues = (params) => api.get('/maintenance/', { params })
export const createMaintenanceIssue = (data) => api.post('/maintenance/', data)
export const updateMaintenanceIssue = (id, data) => api.put(`/maintenance/${id}`, data)
export const updateMaintenanceStatus = (id, data) => api.patch(`/maintenance/${id}/status`, data)
export const deleteMaintenanceIssue = (id) => api.delete(`/maintenance/${id}`)
export const getMaintenanceCategories = () => api.get('/maintenance/categories')
export const getMaintenanceStats = () => api.get('/maintenance/stats')
export const getMaintenanceSchedules = () => api.get('/maintenance/schedules')
export const createMaintenanceSchedule = (data) => api.post('/maintenance/schedules', data)
export const updateMaintenanceSchedule = (id, data) => api.put(`/maintenance/schedules/${id}`, data)
export const deleteMaintenanceSchedule = (id) => api.delete(`/maintenance/schedules/${id}`)
export const markMaintenanceDone = (id, data) => api.post(`/maintenance/schedules/${id}/done`, data)
export const getMaintenanceLogs = (id) => api.get(`/maintenance/schedules/${id}/logs`)
export const deleteMaintenanceLog = (logId) => api.delete(`/maintenance/schedules/logs/${logId}`)
export const sendMaintenanceRemindersNow = () => api.post('/maintenance/schedules/remind-now')

// Owners
export const getOwners = () => api.get('/owners/')
export const createOwner = (data) => api.post('/owners/', data)
export const updateOwner = (id, data) => api.put(`/owners/${id}`, data)
export const deleteOwner = (id) => api.delete(`/owners/${id}`)
export const assignOwnerUnits = (id, unitIds) => api.put(`/owners/${id}/units`, unitIds)
export const getOwnerReport = (id, year, month) => api.get(`/owners/${id}/report`, { params: { year, month } })
export const sendOwnerReport = (id, year, month) => api.post(`/owners/${id}/send-report`, null, { params: { year, month } })

// Availability rules
export const getAvailabilityCalendar = (params) => api.get('/availability/calendar', { params })

// Pricing
export const getPricingRates = (params) => api.get('/pricing/rates', { params })
export const createPricingRate = (data) => api.post('/pricing/rates', data)
export const updatePricingRate = (id, data) => api.put(`/pricing/rates/${id}`, data)
export const deletePricingRate = (id) => api.delete(`/pricing/rates/${id}`)
export const checkPrice = (params) => api.get('/pricing/check', { params })
export const getPricingCoverage = (params) => api.get('/pricing/coverage', { params })
export const getPricingAudit = (params) => api.get('/pricing/audit', { params })
export const applyPricingAudit = (bookingId) => api.post(`/pricing/audit/apply/${bookingId}`)

// Discounts
export const getDiscounts = () => api.get('/discounts/')
export const createDiscount = (data) => api.post('/discounts/', data)
export const updateDiscount = (id, data) => api.put(`/discounts/${id}`, data)
export const deleteDiscount = (id) => api.delete(`/discounts/${id}`)

// Channel rates
export const getChannelRates = (unitId) => api.get('/channel-rates/', { params: { unit_id: unitId } })
export const createChannelRate = (data) => api.post('/channel-rates/', data)
export const updateChannelRate = (id, data) => api.put(`/channel-rates/${id}`, data)
export const deleteChannelRate = (id) => api.delete(`/channel-rates/${id}`)

// iCal sync
export const syncIcalAll = () => api.post('/ical/sync')
export const syncIcalUnit = (unitId) => api.post(`/ical/sync/${unitId}`)
export const getIcalUnits = () => api.get('/ical/units')
export const getIcalExportUrl = (unitId) => api.get(`/ical/export-url/${unitId}`)
export const regenerateIcalToken = (unitId) => api.post(`/ical/regenerate-token/${unitId}`)
export const updateIcalImportUrl = (unitId, icalUrl) => api.put(`/ical/import-url/${unitId}`, { ical_url: icalUrl })

// Guest Portal — admin side
export const getPortalSettings = () => api.get('/portal/settings')
export const savePortalSettings = (data) => api.put('/portal/settings', data)
export const getLicense = () => api.get('/portal/license')
export const getPortalGuide = () => api.get('/portal/guide')
export const createGuideItem = (data) => api.post('/portal/guide', data)
export const updateGuideItem = (id, data) => api.put(`/portal/guide/${id}`, data)
export const deleteGuideItem = (id) => api.delete(`/portal/guide/${id}`)
export const getPortalRecommendations = () => api.get('/portal/recommendations')
export const createRecommendation = (data) => api.post('/portal/recommendations', data)
export const updateRecommendation = (id, data) => api.put(`/portal/recommendations/${id}`, data)
export const deleteRecommendation = (id) => api.delete(`/portal/recommendations/${id}`)
export const getMarketplace = () => api.get('/portal/marketplace')
export const createMarketplaceItem = (data) => api.post('/portal/marketplace', data)
export const updateMarketplaceItem = (id, data) => api.put(`/portal/marketplace/${id}`, data)
export const deleteMarketplaceItem = (id) => api.delete(`/portal/marketplace/${id}`)
export const getServiceRequests = () => api.get('/portal/requests')
export const updateServiceRequest = (id, data) => api.put(`/portal/requests/${id}`, data)
export const getConversations = () => api.get('/portal/messages')
export const getConversation = (bookingId) => api.get(`/portal/messages/${bookingId}`)
export const sendManagerMessage = (bookingId, data) => api.post(`/portal/messages/${bookingId}`, data)
export const getPortalLink = (bookingId) => api.get(`/portal/bookings/${bookingId}/portal`)
export const sendPortalEmail = (bookingId, data) => api.post(`/portal/bookings/${bookingId}/send-portal`, data)
export const getPortalAnalytics = () => api.get('/portal/analytics')
export const getAutoEmailSettings = () => api.get('/portal/auto-email-settings')
export const saveAutoEmailSettings = (data) => api.put('/portal/auto-email-settings', data)
export const getAutoEmailLogs = () => api.get('/portal/auto-email-logs')

// Beds24 channel manager
export const testBeds24Connection = (inviteCode, v1ApiKey) => api.post('/beds24/connect', { invite_code: inviteCode, v1_api_key: v1ApiKey })
export const getBeds24Status = () => api.get('/beds24/status')
export const getBeds24Properties = () => api.get('/beds24/properties')
export const getBeds24Rooms = () => api.get('/beds24/rooms')
export const mapUnitToBeds24 = (unitId, data) => api.put(`/beds24/units/${unitId}/mapping`, data)
export const pushRatesToBeds24 = (unitId) => api.post(`/beds24/push-rates/${unitId}`)
export const syncBookingsFromBeds24 = () => api.post('/beds24/sync-bookings')
export const getBeds24Debug = () => api.get('/beds24/debug')

// Backup
export const getBackupDriveStatus = () => api.get('/backup/drive-status')
export const getDriveDiagnostics = () => api.get('/backup/drive-diagnostics')
export const getBackupScheduleStatus = () => api.get('/backup/schedule-status')
export const exportBackup = () => api.get('/backup/export', { responseType: 'blob' })
export const uploadBackupToDrive = () => api.post('/backup/upload-drive')
export const listDriveBackups = () => api.get('/backup/list-drive')
export const downloadFromDrive = (fileId) => api.get(`/backup/download-drive/${fileId}`)
export const restoreBackup = (payload) => api.post('/backup/restore', payload)

// Listing optimizer
export const getListingConfig = () => api.get('/listing-optimizer/config')
export const saveListingConfig = (data) => api.put('/listing-optimizer/config', data)
export const runListingOptimizer = () => api.post('/listing-optimizer/run')
export const getListingRunStatus = () => api.get('/listing-optimizer/status')
export const cancelListingRun = () => api.post('/listing-optimizer/cancel')
export const getListingLatest = () => api.get('/listing-optimizer/latest')
export const getListingHistory = () => api.get('/listing-optimizer/history')
export const getListingRecommendations = (params) => api.get('/listing-optimizer/recommendations', { params })
export const setListingRecommendationStatus = (id, status) => api.patch(`/listing-optimizer/recommendations/${id}`, { status })

// Properties & room types
export const getProperties = () => api.get('/properties')
export const createProperty = (data) => api.post('/properties', data)
export const updateProperty = (id, data) => api.put(`/properties/${id}`, data)
export const deleteProperty = (id) => api.delete(`/properties/${id}`)
export const createRoomType = (data) => api.post('/room-types', data)
export const updateRoomType = (id, data) => api.put(`/room-types/${id}`, data)
export const deleteRoomType = (id) => api.delete(`/room-types/${id}`)
export const addRoomTypeUnits = (id, count) => api.post(`/room-types/${id}/units`, { count })

export default api
