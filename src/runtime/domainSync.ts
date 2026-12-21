import type { AgentConversation, FavoriteCollection, TaskRecord } from '../types'
import { isEmptyAgentConversation } from '../lib/agentConversationState'
import { useSettingsDataTransfer } from '../lib/dataProgress'
import { accountKey, DOMAIN_LOGIN, domainSession } from '../lib/domainSession'
import {
  historyConversation, historyKey, historyStamp, historyTask, mergeArchivedTask, mergeHistoryChanges,
  type HistoryEntry, type HistoryKey, type HistoryStamp,
} from '../lib/domainHistory'
import {
  domainRequest, lookupHistory, readPendingDeletions, saveDomainState, SyncHttpError,
  type DomainSyncState, type RemoteChange,
} from '../lib/domainSyncApi'
import { normalizeFavoriteCollections } from '../lib/favoriteState'
import { dbTransaction, STORE_SYNC_STATE } from '../lib/idb'
import { t } from '../lib/i18n'
import { collectReferencedImageIds } from '../lib/imageReferences'
import { compareHlc, hashEntity, nextHlc, receiveHlc, type SyncFavoriteMeta } from '../lib/syncModel'
import { flushPendingSyncStateWrites, generateSyncId, useSyncStatus } from '../lib/syncStateStorage'
import { isTaskActive } from '../lib/taskState'
import { deleteUnreferencedImageIds } from '../store/helpers'
import { useStore } from '../store/state'
import { applyTaskDomainState, sanitizeIncomingTask } from './dataApply'
import { receiveDomainImages, sendDomainImages } from './domainSyncImages'

let state: DomainSyncState | undefined
let started = false
let timer: ReturnType<typeof setTimeout> | undefined
let inFlight: Promise<void> | null = null
let controller: AbortController | undefined
let failures = 0
const NOTIFY_KEY = accountKey('playground-sync-revision')
class LocalHistoryChanged extends Error {}
let applying = false
const taskCache = new WeakMap<TaskRecord, HistoryEntry>()

function localHistory() {
  const store = useStore.getState()
  const entries = new Map<string, HistoryEntry>()
  const tasks = new Map(store.tasks.map((task) => [task.id, task]))
  for (const task of store.tasks) {
    if (isTaskActive(task)) continue
    let entry = taskCache.get(task)
    if (!entry) {
      const value = historyTask(task)
      entry = { type: 'task', id: task.id, value, hash: hashEntity(value) }
      taskCache.set(task, entry)
    }
    entries.set(historyKey(entry), entry)
  }
  for (const conversation of store.agentConversations) {
    if (isEmptyAgentConversation(conversation) || conversation.rounds.some((round) => round.status === 'running')) continue
    const value = historyConversation(conversation, tasks)
    entries.set('conversation:' + value.id, { type: 'conversation', id: value.id, value, hash: hashEntity(value) })
  }
  for (const value of normalizeFavoriteCollections(store.favoriteCollections)) {
    entries.set('favoriteCollection:' + value.id, { type: 'favoriteCollection', id: value.id, value, hash: hashEntity(value) })
  }
  const value = { defaultFavoriteCollectionId: store.defaultFavoriteCollectionId }
  entries.set('favoriteMeta:default', { type: 'favoriteMeta', id: 'default', value, hash: hashEntity(value) })
  return entries
}

async function applyChanges(changes: RemoteChange[], sync: DomainSyncState, importedImageIds: string[], oldImages: Set<string>) {
  const store = useStore.getState()
  const tasks = new Map(store.tasks.map((task) => [task.id, task]))
  const conversations = new Map(store.agentConversations.map((item) => [item.id, item]))
  const collections = new Map(store.favoriteCollections.map((item) => [item.id, item]))
  let defaultId = store.defaultFavoriteCollectionId
  const tasksToPut: TaskRecord[] = []
  const updatedConversations: AgentConversation[] = []
  const deletedTaskIds: string[] = []
  const deletedConversationIds: string[] = []
  const stamps: Record<string, HistoryStamp> = {}
  const local = localHistory()
  for (const change of changes) {
    const { type, id, revision } = change
    const key = historyKey(change)
    if (type === 'task' && tasks.has(id) && !local.has(key)) continue
    if (type === 'conversation' && conversations.get(id)?.rounds.some((r) => r.status === 'running')) continue
    sync.lastHlc = receiveHlc(sync.lastHlc, change.hlc, sync.deviceId)
    const a = local.get(key)
    const base = sync.baseline[key]
    let next: HistoryEntry | undefined
    if (change.deleted) {
      stamps[key] = { type, id, revision, hash: '', deleted: true }
    } else {
      if (!change.value) throw new Error('缺少同步记录')
      const remote: HistoryEntry = { type, id, value: change.value, hash: hashEntity(change.value) }
      stamps[key] = { ...historyStamp(remote, revision), token: change.token }
      const edit = sync.edits?.[key]
      next = remote
      if (a && a.hash !== remote.hash && (!base || a.hash !== base.hash)) {
        if (type === 'task' && change.hlc.endsWith('-archive')) {
          const value = mergeArchivedTask(a.value as TaskRecord, remote.value as TaskRecord, base)
          next = { type, id, value, hash: hashEntity(value) }
        } else if (base) {
          next = mergeHistoryChanges(a, remote, base, edit?.hash !== a.hash || compareHlc(edit.hlc, change.hlc) > 0)
        }
      }
      if (next.hash === a?.hash) continue
    }
    if (type === 'task') {
      const before = tasks.get(id)
      if (before) for (const image of collectReferencedImageIds([before])) oldImages.add(image)
      if (next) {
        const task = sanitizeIncomingTask(historyTask(next.value as TaskRecord))
        // 同次生成的本机诊断信息不随历史上传，也不应被网关返回的精简记录清空。
        if (before?.runId && (before.startedAt ?? before.createdAt) === (task.startedAt ?? task.createdAt)) {
          task.runId = before.runId
          task.searchGrounding = before.searchGrounding
          if (task.status === 'error' && before.status === 'error') {
            task.rawResponsePayload = before.rawResponsePayload
            task.streamPartialImageIds = before.streamPartialImageIds
          }
          if (before.outputImages.length === task.outputImages.length && before.outputImages.every((img, i) => img === task.outputImages[i])) {
            task.downloadedImageUrls = before.downloadedImageUrls
            task.rawImageUrls = before.rawImageUrls
          }
        }
        tasks.set(id, task)
        tasksToPut.push(task)
      } else {
        tasks.delete(id)
        deletedTaskIds.push(id)
      }
    }
    if (type === 'conversation') {
      const before = conversations.get(id)
      if (before) for (const image of collectReferencedImageIds([], [before])) oldImages.add(image)
      if (next) {
        const conversation = historyConversation(next.value as AgentConversation, new Map())
        conversations.set(id, conversation)
        updatedConversations.push(conversation)
      } else {
        conversations.delete(id)
        deletedConversationIds.push(id)
      }
    }
    if (type === 'favoriteCollection') {
      if (next) collections.set(id, next.value as FavoriteCollection)
      else collections.delete(id)
    }
    if (type === 'favoriteMeta') defaultId = next ? (next.value as SyncFavoriteMeta).defaultFavoriteCollectionId : null
  }
  // 删除收藏夹时，同时移除窗口外的本机任务对它的引用。
  for (const task of tasks.values()) {
    if (!task.favoriteCollectionIds?.some((id) => stamps['favoriteCollection:' + id]?.deleted)) continue
    const ids = task.favoriteCollectionIds.filter((id) => collections.has(id))
    const updated = { ...task, favoriteCollectionIds: ids, isFavorite: ids.length > 0 }
    tasks.set(task.id, updated)
    tasksToPut.push(updated)
  }
  try {
    await applyTaskDomainState({
      beforeApply: () => {
        const current = useStore.getState()
        if (current.tasks !== store.tasks || current.agentConversations !== store.agentConversations
          || current.favoriteCollections !== store.favoriteCollections || current.defaultFavoriteCollectionId !== store.defaultFavoriteCollectionId) {
          throw new LocalHistoryChanged()
        }
        applying = true
        queueMicrotask(() => { applying = false })
      },
      tasks: [...tasks.values()],
      tasksToPut,
      deletedTaskIds,
      deletedConversationIds,
      favoriteCollections: [...collections.values()],
      defaultFavoriteCollectionId: defaultId,
      agentConversations: [...conversations.values()].sort((a, b) => b.updatedAt - a.updatedAt),
      draftSourceConversations: updatedConversations,
      hiddenTaskIdsToAdd: tasksToPut.filter((task) => !local.has('task:' + task.id)).map((task) => task.id),
      hiddenConversationIdsToAdd: updatedConversations.filter((c) => !local.has('conversation:' + c.id)).map((c) => c.id),
      importedImageIds,
    })
    Object.assign(sync.baseline, stamps)
  } finally {
    applying = false
  }
}

async function exchange(sync: DomainSyncState, signal: AbortSignal) {
  await flushPendingSyncStateWrites()
  const pending = await readPendingDeletions()
  const deleting = new Set(pending.map(historyKey))
  const local = localHistory()
  const clock = () => (sync.lastHlc = nextHlc(sync.lastHlc, sync.deviceId))
  // 断网期间记录本地修改的时钟。重连和版本冲突重试时沿用，避免旧修改覆盖新操作。
  const edits = sync.edits ??= {}
  let dirty = false
  for (const [key, entry] of local) {
    const base = sync.baseline[key]
    if (!base || base.deleted || base.hash === entry.hash || edits[key]?.hash === entry.hash) continue
    edits[key] = { hash: entry.hash, hlc: clock() }
    dirty = true
  }
  if (dirty) await saveDomainState(sync)
  const localTasks = new Map(useStore.getState().tasks.map((task) => [task.id, task]))
  const known = [...local].map(([key, entry]) => ({
    type: entry.type, id: entry.id, token: sync.baseline[key]?.token,
    revision: sync.baseline[key]?.deleted ? 0 : sync.baseline[key]?.revision ?? 0,
    runId: entry.type === 'task' && sync.baseline[key]?.hash !== entry.hash ? localTasks.get(entry.id)?.runId : undefined,
  }))
  const response = await domainRequest('pull', { known }, signal)
  const pull: { revision: number, changes: RemoteChange[], pending?: { id: string }[] } = await response.json()
  const archiving = new Set(pull.pending?.map((item) => item.id))
  let revision = pull.revision
  const push = async (changes: unknown[]) => {
    const result = await domainRequest('push', { revision, changes }, signal)
    const saved: { revision: number, saved: (HistoryKey & { token: string })[] } = await result.json()
    revision = saved.revision
    return new Map(saved.saved.map((item) => [historyKey(item), item.token]))
  }
  // 删除独立提交，即使 MinIO 不可用也能跨设备隐藏历史。
  for (let i = 0; i < pending.length; i += 100) {
    const batch = pending.slice(i, i + 100)
    await push(batch.map((key) => ({ ...key, deleted: true, hlc: clock() })))
    for (const item of batch) sync.baseline[historyKey(item)] = { ...item, revision, deleted: true, hash: '' }
    await dbTransaction(STORE_SYNC_STATE, 'readwrite', (s) => {
      for (const item of batch) s.delete('delete:' + historyKey(item))
      return s.put(sync, 'domain')
    })
  }

  const changes = pull.changes.filter((item) => {
    const key = historyKey(item)
    if (deleting.has(key)) return false
    if (item.type !== 'task' || item.deleted) return true
    return !archiving.has(item.id) && (!localTasks.has(item.id) || local.has(key))
  })
  const oldImages = new Set<string>()
  const result = await receiveDomainImages(changes, sync, signal, async (batch, imported) => {
    await flushPendingSyncStateWrites()
    const removed = new Set((await readPendingDeletions()).map(historyKey))
    signal.throwIfAborted()
    const current = useStore.getState()
    const currentKeys = new Set([
      ...current.tasks.map((item) => 'task:' + item.id),
      ...current.agentConversations.map((item) => 'conversation:' + item.id),
      ...current.favoriteCollections.map((item) => 'favoriteCollection:' + item.id),
      'favoriteMeta:default',
    ])
    await applyChanges(batch.filter((item) => {
      const key = historyKey(item)
      return !removed.has(key) && (!local.has(key) || currentKeys.has(key))
    }), sync, imported, oldImages)
    await saveDomainState(sync)
  }, localTasks)
  // 一个批次移除的图片仍可能被后面的任务引用，待整轮拉取结束再清理本机缓存。
  if (oldImages.size) await deleteUnreferencedImageIds(oldImages, { onError: () => console.warn('清理本机图片缓存失败') })

  const entries = [...localHistory()].filter(([key, item]) => {
    // 拉取期间刚结束的任务留到下一轮，先确认网关是否已在处理该次生成。
    if (item.type === 'task' && (result.failedTasks.has(item.id) || archiving.has(item.id) || !local.has(key))) return false
    const stamp = sync.baseline[key]
    return !stamp?.deleted && !deleting.has(key) && stamp?.hash !== item.hash
  }).map(([, item]) => item)
  let uploadError: unknown
  const upload = async (batch: HistoryEntry[]) => {
    try {
      const images = await sendDomainImages(batch, sync, signal)
      const tokens = await push(batch.map((entry, idx) => {
        const edit = edits[historyKey(entry)]
        return {
          type: entry.type, id: entry.id, value: entry.value, hashes: images[idx],
          hlc: edit?.hash === entry.hash ? edit.hlc : clock(),
        }
      }))
      for (const entry of batch) {
        const key = historyKey(entry)
        sync.baseline[key] = { ...historyStamp(entry, revision), token: tokens.get(key) }
      }
    } catch (err) {
      signal.throwIfAborted()
      if (err instanceof SyncHttpError && ![400, 413, 422].includes(err.status)) throw err
      if (err instanceof TypeError || err instanceof DOMException && err.name === 'TimeoutError') throw err
      // 仅拆分异常批次，缺图或格式错误的单条记录不阻挡其他任务和收藏。
      if (batch.length === 1) {
        uploadError ??= err
        return
      }
      const mid = Math.floor(batch.length / 2)
      await upload(batch.slice(0, mid))
      await upload(batch.slice(mid))
      return
    }
    await saveDomainState(sync)
  }
  for (let i = 0; i < entries.length; i += 50) await upload(entries.slice(i, i + 50))

  const store = useStore.getState()
  const available = new Set(store.tasks.map((task) => task.id))
  const referenced = new Set(store.agentConversations.flatMap((c) => c.rounds.flatMap((r) => r.outputTaskIds)))
  const missing = [...referenced].filter((id) => !available.has(id)).map((id): HistoryKey => ({ type: 'task', id }))
  const refs = await lookupHistory(missing, signal)
  signal.throwIfAborted()
  if (revision !== pull.revision) {
    try {
      localStorage.setItem(NOTIFY_KEY, String(revision))
    } catch (err) {
      console.warn('通知其他标签页同步失败', err)
    }
  }
  useSyncStatus.setState({ unavailableTasks: new Set(refs.filter((item) => !item.deleted).map((item) => item.id)) })
  if (result.failedTasks.size) throw result.error
  if (uploadError) throw uploadError
  if (archiving.size) {
    useSyncStatus.setState({ pending: true })
    return
  }
  sync.edits = {}
  sync.revision = revision
  sync.lastSyncAt = Date.now()
  await saveDomainState(sync)
  useSyncStatus.setState({ lastSyncAt: sync.lastSyncAt, failed: false })
}

function schedule(delay = 2000) {
  clearTimeout(timer)
  timer = setTimeout(() => void syncDomainData(), delay)
}

export function syncDomainData(manual = false): Promise<void> {
  if (inFlight) return inFlight
  if (!started || useSettingsDataTransfer.getState().mode || domainSession.controller.signal.aborted) return Promise.resolve()
  clearTimeout(timer)
  controller = new AbortController()
  const signal = AbortSignal.any([domainSession.controller.signal, controller.signal])
  useSyncStatus.setState({ syncing: true, pending: false })
  inFlight = (async () => {
    try {
      if (!state) {
        state = await dbTransaction<DomainSyncState | undefined>(STORE_SYNC_STATE, 'readonly', (s) => s.get('domain'))
          ?? { deviceId: generateSyncId(), lastSyncAt: null, lastHlc: null, baseline: {}, images: {} }
        useSyncStatus.setState({ lastSyncAt: state.lastSyncAt })
      }
      const sync = state
      const run = async () => {
        for (let i = 0; ; i++) {
          try {
            await exchange(sync, signal)
            return
          } catch (err) {
            if (i >= 2 || (!(err instanceof LocalHistoryChanged) && !(err instanceof SyncHttpError && err.status === 409))) throw err
          }
        }
      }
      if (navigator.locks?.request) await navigator.locks.request(accountKey('playground-sync'), { signal }, run)
      else await run()
      failures = 0
      if (manual && !useSyncStatus.getState().pending) useStore.getState().showToast(t('domainSync.success'), 'success')
    } catch (err) {
      if (signal.aborted) return
      console.warn('云同步失败', err)
      useSyncStatus.setState({ failed: true, pending: true })
      failures++
    } finally {
      useSyncStatus.setState({ syncing: false })
      inFlight = null
      controller = undefined
      if (!signal.aborted && useSyncStatus.getState().pending) schedule(failures ? Math.min(300_000, 5000 * 2 ** (failures - 1)) : 2000)
    }
  })()
  return inFlight
}

export async function pauseDomainSync(clear = false) {
  clearTimeout(timer)
  controller?.abort()
  await inFlight
  if (!clear) return
  await flushPendingSyncStateWrites()
  await dbTransaction(STORE_SYNC_STATE, 'readwrite', (s) => s.delete('domain'))
  state = undefined
  useSyncStatus.setState({ lastSyncAt: null, pending: false, failed: false, unavailableTasks: undefined })
}

export function startDomainSync() {
  if (started || !DOMAIN_LOGIN || !domainSession.account) return
  started = true
  const changed = () => {
    useSyncStatus.setState({ pending: true })
    schedule()
  }
  useStore.subscribe((s, prev) => {
    if (applying || useSettingsDataTransfer.getState().mode === 'clear') return
    if (s.tasks !== prev.tasks || s.agentConversations !== prev.agentConversations ||
        s.favoriteCollections !== prev.favoriteCollections || s.defaultFavoriteCollectionId !== prev.defaultFavoriteCollectionId) changed()
  })
  useSettingsDataTransfer.subscribe((s, prev) => {
    if (!s.mode && prev.mode && prev.mode !== 'clear') changed()
  })
  window.addEventListener('domain-sync-delete', changed)
  window.addEventListener('storage', (event) => {
    if (event.key === NOTIFY_KEY && event.newValue !== String(state?.revision)) schedule(200)
  })
  // 停留在画廊时仅查询版本，避免重复传输历史列表。
  setInterval(async () => {
    if (document.hidden || inFlight || useSettingsDataTransfer.getState().mode || useSyncStatus.getState().pending) return
    try {
      const response = await domainRequest('status')
      const status = await response.json()
      if (state && status.revision !== state.revision) schedule(200)
    } catch (err) {
      console.warn('检查同步版本失败', err)
    }
  }, 60_000)
  window.addEventListener('focus', () => schedule(200))
  window.addEventListener('online', () => schedule(200))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') schedule(200)
  })
  void syncDomainData()
}
