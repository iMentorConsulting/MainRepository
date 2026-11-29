import { useSyncExternalStore } from 'react'

// Tiny shared store so the sidebar badge, the Leads list and the Inbox page all see the same counters.
let state = { loaded: false, unread_total: 0, unread_by_lead: {}, unread_nolead: 0, latest: [] }
const listeners = new Set()

export const setInboxSummary = (s) => { state = { loaded: true, ...s }; listeners.forEach(l => l()) }
export const getInboxState = () => state
const subscribe = (cb) => { listeners.add(cb); return () => listeners.delete(cb) }
export const useInbox = () => useSyncExternalStore(subscribe, getInboxState)
