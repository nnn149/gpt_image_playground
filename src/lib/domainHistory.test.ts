import { beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS, type AgentConversation, type ExportData, type TaskRecord } from '../types'
import { exportDomainHistory, importDomainHistory } from './domainBackup'
import { historyConversation, historyStamp, historyTask, mergeArchivedTask, mergeHistoryChanges, type HistoryEntry } from './domainHistory'
import { lookupHistory, readPendingDeletions } from './domainSyncApi'
import { getAgentTaskImageSlots } from './agentImageReferences'
import { hashEntity } from './syncModel'

vi.mock('./domainSyncApi', () => ({ lookupHistory: vi.fn(), readPendingDeletions: vi.fn() }))

const task: TaskRecord = {
  id: 'task', prompt: '山谷', params: DEFAULT_PARAMS, inputImageIds: ['a'], outputImages: ['b', 'c'], createdAt: 10,
  finishedAt: 15, elapsed: 5, error: null, status: 'done', startedAt: 10, sourceMode: 'agent',
  agentConversationId: 'chat', agentRoundId: 'r', isFavorite: true, favoriteCollectionIds: ['album'],
}

const chat: AgentConversation = {
  id: 'chat', title: '设计', createdAt: 1, updatedAt: 5, activeRoundId: 'r',
  rounds: [{
    id: 'r', index: 1, prompt: '山谷', userMessageId: 'u', assistantMessageId: 'm', inputImageIds: ['a'],
    outputTaskIds: ['task'], outputTaskPrompts: { task: '山谷' }, status: 'done', error: null, createdAt: 1, finishedAt: 5,
  }],
  messages: [
    { id: 'u', role: 'user', content: '山谷', roundId: 'r', createdAt: 1, inputImageIds: ['a'] },
    { id: 'm', role: 'assistant', content: '已生成', roundId: 'r', createdAt: 5, outputTaskIds: ['task'] },
  ],
}
const album = { id: 'album', name: '方案', createdAt: 1, updatedAt: 5 }
const empty = { tasks: [], agentConversations: [], favoriteCollections: [], defaultFavoriteCollectionId: null }
const data: ExportData = {
  version: 3, exportedAt: new Date().toISOString(), tasks: [task], agentConversations: [chat],
  favoriteCollections: [album], defaultFavoriteCollectionId: album.id,
}
const images = new Map([['a', 'i1'], ['b', 'i2'], ['c', 'i3']])

beforeEach(() => {
  vi.mocked(lookupHistory).mockResolvedValue([])
  vi.mocked(readPendingDeletions).mockResolvedValue([])
})

it('备份只保留领域字段，过滤响应、账号、签名地址与运行编号', () => {
  const source = {
    ...task, userLoginId: 'private', runId: 'private', rawResponsePayload: 'private',
    params: { ...task.params, apiKey: 'private' },
    downloadedImageUrls: ['private'], rawImageUrls: ['private'],
    error: 'https://example.org/image?X-Amz-Signature=private',
    asyncJob: { kind: 'custom' as const, recoverable: true, jobId: 'private' },
  }
  const exported = exportDomainHistory({
    ...empty, tasks: [source], agentConversations: [{
      ...chat, rounds: [{ ...chat.rounds[0], runId: 'private', responseId: 'private', responseOutput: [{ type: 'message', id: 'private' }] }],
    }],
  }, ['a', 'c'])
  expect(JSON.stringify(exported)).not.toContain('private')
  expect(exported.tasks[0].prompt).toBe(task.prompt)
  expect(getAgentTaskImageSlots(exported.tasks[0])).toEqual([null, 'c'])
  expect(exported.agentConversations[0].rounds[0].deletedOutputTaskWidths).toEqual({ task: 2 })
  expect(exported.agentConversations[0].messages[1].content).toBe('已生成')
})

it('分卷导入修正图片、冲突任务、收藏夹及会话的双向引用，重复导入不产生副本', async () => {
  const current = {
    tasks: [{ ...task, prompt: '旧' }], agentConversations: [{ ...chat, title: '旧' }],
    favoriteCollections: [{ ...album, name: '旧' }], defaultFavoriteCollectionId: album.id,
  }
  const parts = [{ ...data, tasks: [] }, { ...data, agentConversations: [], favoriteCollections: [] }]
  const changes = await importDomainHistory(current, parts, images)
  const [saved] = changes.tasks
  const [conversation] = changes.agentConversations
  expect(saved.id).not.toBe(task.id)
  expect(conversation.id).not.toBe(chat.id)
  expect(saved.agentConversationId).toBe(conversation.id)
  expect(saved.favoriteCollectionIds).toEqual([changes.favoriteCollections[0].id])
  expect(changes.defaultFavoriteCollectionId).toBe(changes.favoriteCollections[0].id)
  expect(saved.outputImages).toEqual(['i2', 'i3'])
  expect(conversation.rounds[0]).toMatchObject({
    inputImageIds: ['i1'], outputTaskIds: [saved.id], outputTaskPrompts: { [saved.id]: '山谷' },
    deletedOutputTaskWidths: { [saved.id]: 2 },
  })
  expect(conversation.messages[1].outputTaskIds).toEqual([saved.id])
  const again = await importDomainHistory({
    ...current, tasks: [...current.tasks, ...changes.tasks],
    agentConversations: [...current.agentConversations, ...changes.agentConversations],
    favoriteCollections: [...current.favoriteCollections, ...changes.favoriteCollections],
  }, parts, images)
  expect(again.tasks).toEqual([])
  expect(again.agentConversations).toEqual([])
  expect(again.favoriteCollections).toEqual([])
})

it('已在云端或本机删除的记录只有主动导入时才分配新 ID', async () => {
  vi.mocked(lookupHistory).mockResolvedValue([{ type: 'task', id: 'task', revision: 7, deleted: true, hash: '' }])
  vi.mocked(readPendingDeletions).mockResolvedValue([{ type: 'conversation', id: 'chat' }])
  const restored = await importDomainHistory(empty, [data], images)
  expect(restored.tasks[0].id).not.toBe('task')
  expect(restored.agentConversations[0].id).not.toBe('chat')
  expect(restored.agentConversations[0].rounds[0].outputTaskIds).toEqual([restored.tasks[0].id])
})

it('收藏和单图删除发生冲突时保留两个操作，重复图按槽位删除', () => {
  const entry = (patch: Partial<TaskRecord>): HistoryEntry => {
    const value = historyTask({ ...task, outputImages: ['b', 'b', 'c'], ...patch })
    return { id: task.id, type: 'task', value, hash: hashEntity(value) }
  }
  const before = historyStamp(entry({}), 1)
  const local = entry({ outputImages: ['b', 'c'], removedOutputImageIndices: [1] })
  const remote = entry({ isFavorite: false, favoriteCollectionIds: [] })
  const result = mergeHistoryChanges(local, remote, before).value as TaskRecord
  expect(getAgentTaskImageSlots(result)).toEqual(['b', null, 'c'])
  expect(result.isFavorite).toBe(false)
  expect(mergeHistoryChanges(remote, local, before).value).toEqual(result)
})

it('首次补录保留原设备的收藏、单图删除与标注层，归档结果按原图号对齐', () => {
  const local = historyTask({ ...task, outputImages: ['c'], removedOutputImageIndices: [0], markupImageId: 'layer' })
  const remote = historyTask({ ...task, outputImages: ['B', 'C'], inputImageIds: ['composed'], isFavorite: false, favoriteCollectionIds: [] })
  expect(mergeArchivedTask(local, remote)).toMatchObject({
    outputImages: ['C'], removedOutputImageIndices: [0], inputImageIds: ['a'], markupImageId: 'layer',
    isFavorite: true, favoriteCollectionIds: ['album'],
  })
})

it('本地抠图结果保留，其他设备覆盖重试后不会把旧结果写回', () => {
  const local = historyTask({ ...task, transparentOriginalImages: ['raw', ''], outputImages: ['cutout', 'c'] })
  expect(mergeArchivedTask(local, task).outputImages).toEqual(['cutout', 'c'])
  const before = historyStamp({ id: task.id, type: 'task', value: task, hash: hashEntity(task) }, 1)
  const retry = { ...task, outputImages: ['retry'], startedAt: 51 }
  expect(mergeArchivedTask(local, retry, before)).toEqual(retry)
  expect(mergeArchivedTask(local, retry)).toEqual(retry)
  expect(mergeArchivedTask(retry, local, before)).toEqual(retry)
})

it('并发续写会话保留两个分支，已从另一端删掉的会话轮次不会复活', () => {
  const entry = (id?: string): HistoryEntry => {
    const value = historyConversation(id ? {
      ...chat, rounds: [...chat.rounds, { ...chat.rounds[0], id, index: 2, parentRoundId: 'r', userMessageId: id }],
    } : chat, new Map())
    return { type: 'conversation', id: chat.id, value, hash: hashEntity(value) }
  }
  const merged = mergeHistoryChanges(entry('left'), entry('right'), historyStamp(entry(), 1)).value as AgentConversation
  expect(merged.rounds.map((r) => r.id).sort()).toEqual(['left', 'r', 'right'])
  const removed = mergeHistoryChanges(entry('left'), entry(), historyStamp(entry('left'), 1)).value as AgentConversation
  expect(removed.rounds.map((r) => r.id)).toEqual(['r'])
})

it('同一收藏被两端修改时依据逻辑时钟，单图删除仍然保留', () => {
  const entry = (folder: string, removed = false): HistoryEntry => {
    const value = historyTask({
      ...task, favoriteCollectionIds: [folder],
      ...(removed && { outputImages: ['c'], removedOutputImageIndices: [0] }),
    })
    return { id: task.id, type: 'task', value, hash: hashEntity(value) }
  }
  const base = historyStamp(entry('base'), 1)
  const old = entry('offline', true)
  const recent = entry('recent')
  const result = mergeHistoryChanges(old, recent, base, false).value as TaskRecord
  expect(result.favoriteCollectionIds).toEqual(['recent'])
  expect(result.outputImages).toEqual(['c'])
  expect(mergeHistoryChanges(recent, old, base, true).value).toEqual(result)
})
