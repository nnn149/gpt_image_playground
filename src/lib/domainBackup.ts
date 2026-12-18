import { DEFAULT_PARAMS, type AgentConversation, type ExportData, type FavoriteCollection, type TaskRecord } from '../types'
import { isEmptyAgentConversation, normalizeAgentConversations } from './agentConversationState'
import { getAgentTaskImageSlots } from './agentImageReferences'
import { historyConversation, historyKey, historyTask, type HistoryKey, type HistoryStamp } from './domainHistory'
import { lookupHistory, readPendingDeletions } from './domainSyncApi'
import { DEFAULT_FAVORITE_COLLECTION_ID, normalizeFavoriteCollections, normalizeLoadedFavoriteState } from './favoriteState'
import { t } from './i18n'
import { hashEntity } from './syncModel'

type History = {
  tasks: TaskRecord[]
  agentConversations: AgentConversation[]
  favoriteCollections: FavoriteCollection[]
  defaultFavoriteCollectionId: string | null
}

function mapKeys<T>(source: Record<string, T> | undefined, ids: Map<string, string>) {
  return source && Object.fromEntries(Object.entries(source).map(([id, value]) => [ids.get(id) ?? id, value]))
}

function taskImages(task: TaskRecord, images: Map<string, string>): TaskRecord {
  const removed: number[] = []
  const slots = getAgentTaskImageSlots(task)
  const outputImages = slots.flatMap((id, i) => {
    const image = id && images.get(id)
    if (image) return [image]
    removed.push(i)
    return []
  })
  const inputImageIds = task.inputImageIds.flatMap((id) => images.get(id) ?? [])
  return historyTask({
    ...task,
    inputImageIds,
    outputImages,
    maskTargetImageId: task.maskTargetImageId && images.get(task.maskTargetImageId),
    maskImageId: task.maskImageId && images.get(task.maskImageId),
    markupImageId: task.markupImageId && images.get(task.markupImageId),
    transparentOriginalImages: task.transparentOriginalImages?.flatMap((id, i) =>
      images.has(task.outputImages[i]) ? [images.get(id) ?? ''] : []),
    removedOutputImageIndices: removed.length ? removed : undefined,
    actualParamsByImage: mapKeys(task.actualParamsByImage, images),
    revisedPromptByImage: mapKeys(task.revisedPromptByImage, images),
  })
}

export function exportDomainHistory(source: History, imageIds: string[]): History {
  const images = new Map(imageIds.map((id) => [id, id]))
  const tasks = source.tasks.map((item) => taskImages(item, images))
  const byId = new Map(tasks.map((item) => [item.id, item]))
  const agentConversations = source.agentConversations.filter((item) => !isEmptyAgentConversation(item))
    .map((item) => historyConversation(item, byId))
  return {
    tasks, agentConversations,
    favoriteCollections: normalizeFavoriteCollections(source.favoriteCollections),
    defaultFavoriteCollectionId: source.defaultFavoriteCollectionId,
  }
}

export async function importDomainHistory(
  current: History, manifests: ExportData[], images: Map<string, string>,
): Promise<History> {
  const favoriteCollections = normalizeFavoriteCollections(manifests.flatMap((m) => m.favoriteCollections ?? []))
  const defaults = manifests.find((m) => m.defaultFavoriteCollectionId !== undefined)?.defaultFavoriteCollectionId
  const imported = manifests.flatMap((m) => m.tasks ?? []).map((task) => {
    if (!task || typeof task.id !== 'string' || typeof task.prompt !== 'string' || !Number.isSafeInteger(task.createdAt)
      || !Array.isArray(task.outputImages) || !Array.isArray(task.inputImageIds)) throw new Error(t('domainSync.invalid'))
    return taskImages({
      ...task, params: { ...DEFAULT_PARAMS, ...task.params },
      status: task.status === 'done' ? 'done' : 'error',
    }, images)
  })
  const normalized = normalizeLoadedFavoriteState(imported, favoriteCollections, defaults)
  const originalTasks = new Map(normalized.tasks.map((task) => [task.id, task]))
  const conversations = normalizeAgentConversations(manifests.flatMap((m) => m.agentConversations ?? []))
    .filter((c) => !isEmptyAgentConversation(c))
  const source = {
    task: normalized.tasks, conversation: conversations, favoriteCollection: favoriteCollections,
  }
  const ids = { task: new Map<string, string>(), conversation: new Map<string, string>(), favoriteCollection: new Map<string, string>() }
  const occupied = new Map<string, string>()
  const localTasks = new Map(current.tasks.map((task) => [task.id, task]))
  for (const task of current.tasks) occupied.set('task:' + task.id, hashEntity(historyTask(task)))
  for (const c of current.agentConversations) occupied.set('conversation:' + c.id, hashEntity(historyConversation(c, localTasks)))
  for (const f of current.favoriteCollections) occupied.set('favoriteCollection:' + f.id, hashEntity(f))
  for (const key of await readPendingDeletions()) occupied.set(historyKey(key), '')
  const remote = new Map<string, HistoryStamp>()
  const checked = new Set<string>()
  const attempts = new Map<string, number>()
  const types = ['task', 'conversation', 'favoriteCollection'] as const
  const validId = (id: string) => /^[a-zA-Z0-9_:.-]{1,128}$/.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id)
  for (const type of types) {
    for (const item of source[type]) {
      if (ids[type].has(item.id)) throw new Error(t('domainSync.invalid'))
      ids[type].set(item.id, validId(item.id) ? item.id : 'import-' + hashEntity([type, item]))
    }
  }

  const taskId = (id: string) => ids.task.get(id) ?? id
  const imageId = (id: string) => images.get(id) ?? id
  // 冲突时以来源内容生成稳定 ID。任务和会话相互引用，重映射后重新校验两端，保证重复导入幂等。
  for (;;) {
    const keys: HistoryKey[] = []
    for (const type of types) {
      for (const id of ids[type].values()) {
        if (checked.has(type + ':' + id)) continue
        checked.add(type + ':' + id)
        keys.push({ type, id })
      }
    }
    try {
      for (const stamp of await lookupHistory(keys)) remote.set(historyKey(stamp), stamp)
    } catch (err) {
      console.warn('核对云端历史失败', err)
      throw new Error(t('domainSync.lookupFailed'))
    }
    const mapped = {
      favoriteCollection: favoriteCollections.map((f) => ({ ...f, id: ids.favoriteCollection.get(f.id)! })),
      task: normalized.tasks.map((task) => ({
        ...task,
        id: taskId(task.id),
        agentConversationId: task.agentConversationId && (ids.conversation.get(task.agentConversationId) ?? task.agentConversationId),
        favoriteCollectionIds: task.favoriteCollectionIds?.map((id) => ids.favoriteCollection.get(id) ?? id),
      })),
      conversation: conversations.map((conversation) => {
        const c = historyConversation(conversation, originalTasks)
        return {
          ...c,
          id: ids.conversation.get(c.id)!,
          rounds: c.rounds.map((round) => ({
            ...round,
            inputImageIds: round.inputImageIds.map(imageId),
            maskTargetImageId: round.maskTargetImageId && imageId(round.maskTargetImageId),
            maskImageId: round.maskImageId && imageId(round.maskImageId),
            outputTaskIds: round.outputTaskIds.map(taskId),
            deletedOutputTaskWidths: mapKeys(round.deletedOutputTaskWidths, ids.task),
            outputTaskPrompts: mapKeys(round.outputTaskPrompts, ids.task),
          })),
          messages: c.messages.map((msg) => ({
            ...msg,
            inputImageIds: msg.inputImageIds?.map(imageId),
            maskTargetImageId: msg.maskTargetImageId && imageId(msg.maskTargetImageId),
            maskImageId: msg.maskImageId && imageId(msg.maskImageId),
            outputTaskIds: msg.outputTaskIds?.map(taskId),
          })),
        }
      }),
    }

    let changed = false
    for (const type of types) {
      for (const [index, item] of mapped[type].entries()) {
        const key = type + ':' + item.id
        const other = remote.get(key)
        const local = occupied.get(key)
        if (!other && local == null) continue
        const hash = hashEntity(item)
        if (!other?.deleted && local !== '' && (local == null || local === hash) && (!other || other.hash === hash)) continue
        if (type === 'favoriteCollection' && item.id === DEFAULT_FAVORITE_COLLECTION_ID && !other?.deleted && local !== ''
          && current.favoriteCollections.some((f) => f.id === item.id && f.name === mapped.favoriteCollection[index].name)) continue
        const original = source[type][index]
        const originalKey = type + ':' + original.id
        const attempt = (attempts.get(originalKey) ?? 0) + 1
        attempts.set(originalKey, attempt)
        ids[type].set(original.id, 'import-' + hashEntity([type, original, attempt]))
        changed = true
      }
    }
    if (changed) continue
    return {
      tasks: mapped.task.filter((item) => !occupied.has('task:' + item.id)),
      agentConversations: mapped.conversation.filter((item) => !occupied.has('conversation:' + item.id)),
      favoriteCollections: mapped.favoriteCollection.filter((item) => !occupied.has('favoriteCollection:' + item.id)),
      defaultFavoriteCollectionId: defaults ? ids.favoriteCollection.get(defaults) ?? defaults : defaults ?? null,
    }
  }
}
