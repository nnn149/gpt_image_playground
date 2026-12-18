import type { AgentConversation, FavoriteCollection, TaskParams, TaskRecord } from '../types'
import { normalizeAgentConversations } from './agentConversationState'
import { getAgentTaskImageSlots } from './agentImageReferences'
import { normalizeTaskImageMetadata } from './taskState'
import { hashEntity, type SyncFavoriteMeta } from './syncModel'

export type HistoryType = 'task' | 'conversation' | 'favoriteCollection' | 'favoriteMeta'
export type HistoryValue = TaskRecord | AgentConversation | FavoriteCollection | SyncFavoriteMeta
export interface HistoryKey {
  type: HistoryType
  id: string
}

export interface HistoryStamp extends HistoryKey {
  token?: string
  revision: number
  hash: string
  deleted?: boolean
  favorites?: string
  outputs?: string[]
  rounds?: string[]
}

export interface HistoryEntry extends HistoryKey {
  value: HistoryValue
  hash: string
}

export function historyKey(item: HistoryKey) {
  return `${item.type}:${item.id}`
}

const PARAMS = [
  'size', 'aspect_ratio', 'resolution', 'google_search', 'image_search', 'thinking_level', 'quality', 'complexity',
  'output_format', 'output_compression', 'moderation', 'safety_tolerance', 'n', 'transparent_output', 'background',
  'watermark', 'frame_count', 'frame_duration_ms',
] as const

function params(value: Partial<TaskParams>) {
  return Object.fromEntries(PARAMS.filter((key) => value[key] === null || ['string', 'number', 'boolean'].includes(typeof value[key]))
    .map((key) => [key, value[key]])) as Partial<TaskParams>
}

// 只传递历史展示、继续对话和复用提示词需要的字段。服务商原始响应可能含临时下载地址和认证信息。
function portable<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (key, item) => {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) return undefined
    if (typeof item !== 'string') return item
    return item
      .replace(/https?:\/\/[^\s"<>]*(?:[?&](?:x-amz-signature|x-goog-signature|signature|sig|token|api_key|access_token)=)[^\s"<>]*/gi, '[URL]')
      .replace(/data:image\/[^;,\s]+;base64,[a-z0-9+/=]+/gi, '[image]')
      .replace(/\bBearer\s+[\w.\-~+/]+=*/gi, '[credential]')
  }))
}

export function historyTask(task: TaskRecord): TaskRecord {
  const taskParams = params(task.params) as TaskParams
  const mapped = task.actualParamsByImage && Object.fromEntries(Object.entries(task.actualParamsByImage)
    .filter(([id]) => task.outputImages.includes(id)).map(([id, p]) => [id, params(p)]))
  const prompts = task.revisedPromptByImage && Object.fromEntries(Object.entries(task.revisedPromptByImage)
    .filter(([id, text]) => task.outputImages.includes(id) && typeof text === 'string'))
  return portable(normalizeTaskImageMetadata({
    id: task.id,
    prompt: task.prompt,
    params: taskParams,
    searchPreferences: task.searchPreferences && { google_search: task.searchPreferences.google_search, image_search: task.searchPreferences.image_search },
    promptHints: task.promptHints && { prefix: task.promptHints.prefix, suffix: task.promptHints.suffix },
    paramSupport: task.paramSupport && { thinking: task.paramSupport.thinking, complexity: task.paramSupport.complexity, disabled: task.paramSupport.disabled },
    apiProvider: task.apiProvider,
    apiProfileId: task.apiProfileId,
    apiProfileName: task.apiProfileName,
    apiMode: task.apiMode,
    apiModel: task.apiModel,
    actualParams: task.actualParams && params(task.actualParams),
    actualParamsByImage: mapped,
    revisedPromptByImage: prompts,
    transparentOutput: task.transparentOutput,
    transparentPrompt: task.transparentPrompt,
    transparentOriginalImages: task.transparentOriginalImages,
    inputImageIds: task.inputImageIds,
    maskTargetImageId: task.maskTargetImageId,
    maskImageId: task.maskImageId,
    markupImageId: task.markupImageId,
    outputImages: task.outputImages,
    removedOutputImageIndices: task.removedOutputImageIndices,
    outputErrors: task.outputErrors?.map((item) => ({ requestIndex: item.requestIndex, error: item.error })),
    status: task.status,
    error: task.error,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    elapsed: task.elapsed,
    isFavorite: Boolean(task.isFavorite),
    favoriteCollectionIds: task.favoriteCollectionIds ?? [],
    sourceMode: task.sourceMode,
    agentConversationId: task.agentConversationId,
    agentRoundId: task.agentRoundId,
    agentMessageId: task.agentMessageId,
    agentToolAction: task.agentToolAction,
  }))
}

export function historyConversation(conversation: AgentConversation, tasks: Map<string, TaskRecord>): AgentConversation {
  const [normalized] = normalizeAgentConversations([{
    ...conversation,
    rounds: conversation.rounds.map((round) => {
      // 即使另一台设备只取到部分任务，后续图片也必须沿用原来的轮次与图号。
      const widths = { ...round.deletedOutputTaskWidths }
      for (const id of round.outputTaskIds) {
        const task = tasks.get(id)
        if (task) widths[id] = getAgentTaskImageSlots(task).length
      }
      return { ...round, deletedOutputTaskWidths: widths, responseOutput: undefined, responseId: undefined }
    }),
  }])
  return portable(normalized)
}

export function historyStamp(entry: HistoryEntry, revision: number): HistoryStamp {
  const stamp: HistoryStamp = { type: entry.type, id: entry.id, revision, hash: entry.hash }
  if (entry.type === 'task') {
    const task = entry.value as TaskRecord
    stamp.favorites = hashEntity([task.isFavorite, task.favoriteCollectionIds])
    stamp.outputs = task.outputImages
  } else if (entry.type === 'conversation') {
    stamp.rounds = (entry.value as AgentConversation).rounds.map((round) => round.id)
  }
  return stamp
}

/** 旧设备的收藏变更不能恢复已删图片。并发追加的不同回复保留为独立分支。 */
export function mergeHistoryChanges(local: HistoryEntry, remote: HistoryEntry, base: HistoryStamp, localNewer?: boolean): HistoryEntry {
  if (local.type === 'task') {
    const a = local.value as TaskRecord
    const b = remote.value as TaskRecord
    const keepFavorites = base.favorites !== hashEntity([a.isFavorite, a.favoriteCollectionIds])
      && (localNewer !== false || base.favorites === hashEntity([b.isFavorite, b.favoriteCollectionIds]))
    const source = (a.startedAt ?? 0) > (b.startedAt ?? 0) ? a : b
    const task = { ...source, ...(keepFavorites && { isFavorite: a.isFavorite, favoriteCollectionIds: a.favoriteCollectionIds }) }
    if (base.outputs && a.startedAt === b.startedAt && base.outputs.length > a.outputImages.length) {
      const kept = getAgentTaskImageSlots(a)
      const slots = getAgentTaskImageSlots(b)
      const indices = new Set<number>()
      let live = 0
      const removed = slots.flatMap((image, i) => {
        if (image === null) return [i]
        const pos = live++
        if ((kept.length === slots.length ? kept[i] != null : kept.includes(image)) || !base.outputs?.includes(image)) return []
        indices.add(pos)
        return [i]
      })
      task.outputImages = task.outputImages.filter((_, i) => !indices.has(i))
      task.transparentOriginalImages = task.transparentOriginalImages?.filter((_, i) => !indices.has(i))
      if (removed.length) task.removedOutputImageIndices = removed
      if (!task.outputImages.length && a.status === 'error') {
        task.status = 'error'
        task.error = a.error
      }
    }
    const value = historyTask(task)
    return { ...local, value, hash: hashEntity(value) }
  }
  if (local.type === 'conversation') {
    const a = local.value as AgentConversation
    const b = remote.value as AgentConversation
    const known = new Set(base.rounds)
    const latest = (localNewer ?? a.updatedAt > b.updatedAt) ? a : b
    const other = latest === a ? b : a
    const ids = new Set(other.rounds.map((r) => r.id))
    const rounds = latest.rounds.filter((r) => !known.has(r.id) || ids.has(r.id))
    const kept = new Set(rounds.map((r) => r.id))
    for (const r of other.rounds) {
      if (kept.has(r.id) || known.has(r.id) || (r.parentRoundId && !kept.has(r.parentRoundId))) continue
      rounds.push(r)
      kept.add(r.id)
    }
    const messages = new Map([...other.messages, ...latest.messages].filter((m) => kept.has(m.roundId)).map((m) => [m.id, m]))
    const value = historyConversation({ ...latest, rounds, messages: [...messages.values()] }, new Map())
    return { ...local, value, hash: hashEntity(value) }
  }
  if (localNewer != null) return localNewer ? local : remote
  if (local.type === 'favoriteCollection' && (local.value as FavoriteCollection).updatedAt > (remote.value as FavoriteCollection).updatedAt) return local
  return remote
}
