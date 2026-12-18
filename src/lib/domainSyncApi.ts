import type { HistoryKey, HistoryStamp, HistoryValue } from './domainHistory'
import { domainSession, reloadDomainSession } from './domainSession'
import { stableStringify } from './syncModel'
import { dbTransaction, STORE_SYNC_STATE } from './idb'

export interface DomainSyncState {
  deviceId: string
  lastHlc: string | null
  lastSyncAt: number | null
  revision?: number
  baseline: Record<string, HistoryStamp>
  edits?: Record<string, { hlc: string, hash: string }>
  images: Record<string, string>
}

export interface RemoteImage {
  id: string
  hash: string
  mime: string
  width?: number
  height?: number
  role: string
}

export interface RemoteChange extends HistoryKey {
  token?: string
  revision: number
  hlc: string
  deleted: boolean
  value?: HistoryValue
  images: RemoteImage[]
}

export class SyncHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

export async function domainRequest(path: string, data?: unknown, signal = domainSession.controller.signal) {
  if (!domainSession.account || !domainSession.binding) throw new Error('未登录')
  const binary = data instanceof Uint8Array
  const response = await fetch(`/api/sync/${path}`, {
    method: data === undefined ? 'GET' : binary ? 'PUT' : 'POST',
    headers: {
      'X-Gateway-Binding': domainSession.binding,
      'Content-Type': binary ? 'application/octet-stream' : 'application/json',
    },
    body: data === undefined ? undefined : binary ? data as Uint8Array<ArrayBuffer> : stableStringify(data),
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
    cache: 'no-store',
    redirect: 'error',
  })
  if (response.status === 401) reloadDomainSession(false)
  if (!response.ok) throw new SyncHttpError(response.status)
  return response
}

export async function lookupHistory(keys: HistoryKey[], signal?: AbortSignal): Promise<HistoryStamp[]> {
  if (!keys.length) return []
  const result = await domainRequest('lookup', { keys }, signal)
  return result.json()
}

export async function readPendingDeletions(): Promise<HistoryKey[]> {
  return dbTransaction(STORE_SYNC_STATE, 'readonly', (s) => s.getAll(IDBKeyRange.bound('delete:', 'delete;')))
}

export function saveDomainState(state: DomainSyncState) {
  return dbTransaction(STORE_SYNC_STATE, 'readwrite', (s) => s.put(state, 'domain'))
}
