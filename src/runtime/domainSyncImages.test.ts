import { beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS, type TaskRecord } from '../types'
import type { HistoryEntry } from '../lib/domainHistory'
import { domainRequest, type DomainSyncState, type RemoteChange } from '../lib/domainSyncApi'
import { getAllImageIds, putImageBytes } from '../lib/db'
import { readLocalImageBytes } from '../lib/exportImages'
import { sha256Hex } from '../lib/syncCrypto'
import { receiveDomainImages, sendDomainImages } from './domainSyncImages'

vi.mock('../lib/domainSyncApi', () => ({ domainRequest: vi.fn() }))
vi.mock('../lib/db', () => ({ getAllImageIds: vi.fn(), putImageBytes: vi.fn() }))
vi.mock('../lib/exportImages', () => ({ readLocalImageBytes: vi.fn() }))

const bytes = new Uint8Array([1, 2, 3, 4])
const hash = sha256Hex(bytes)
const signal = new AbortController().signal
const change: RemoteChange = {
  id: 'test', type: 'task', revision: 1, hlc: '1797400000000-0000-test', deleted: false,
  images: [{ id: 'a', hash, mime: 'image/png', role: 'output' }],
}
const task = { id: 'task', type: 'task', value: { outputImages: ['a', 'b', 'a'] } } as HistoryEntry
const apply = vi.fn<(ready: RemoteChange[], imported: string[]) => Promise<void>>()
let state: DomainSyncState

beforeEach(() => {
  vi.resetAllMocks()
  state = { deviceId: 'test', lastSyncAt: null, lastHlc: null, baseline: {}, images: {} }
  vi.mocked(getAllImageIds).mockResolvedValue([])
  vi.mocked(readLocalImageBytes).mockResolvedValue({ bytes, mime: 'image/png' })
})

it('同账号归档已有的二进制只查重，保留多个客户端图片 ID', async () => {
  vi.mocked(domainRequest).mockResolvedValue(Response.json([{ hash }]))
  expect(await sendDomainImages([task], state, signal)).toEqual([{ a: hash, b: hash }])
  expect(domainRequest).toHaveBeenCalledExactlyOnceWith('images/check', { hashes: [hash] }, signal)
  expect(await sendDomainImages([task], state, signal)).toEqual([{ a: hash, b: hash }])
  expect(domainRequest).toHaveBeenCalledOnce()
})

it('已归档的文件无需打开本机原图，只上传本地独有的图片', async () => {
  const archived = 'sha256-' + sha256Hex('archived')
  const local = 'sha256-' + hash
  const entry = { ...task, value: { outputImages: [archived, local] } } as HistoryEntry
  vi.mocked(domainRequest).mockResolvedValueOnce(Response.json([{ hash: archived.slice(7) }]))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  expect(await sendDomainImages([entry], state, signal)).toEqual([{ [archived]: archived.slice(7), [local]: hash }])
  expect(readLocalImageBytes).toHaveBeenCalledExactlyOnceWith(local)
  expect(domainRequest).toHaveBeenCalledTimes(2)
  expect(domainRequest).toHaveBeenLastCalledWith('images/' + hash, bytes, expect.any(AbortSignal))
})

it('补录复用旧设备同内容的缓存，槽位内容不一致时下载服务器文件', async () => {
  const id = 'sha256-' + hash
  const local: TaskRecord = {
    id: change.id, prompt: '测试', params: DEFAULT_PARAMS, createdAt: 1, finishedAt: 2, elapsed: 1,
    status: 'done', error: null, inputImageIds: [], outputImages: ['legacy'],
  }
  const remote = { ...change, hlc: '1797400000000-0000-archive', value: { ...local, outputImages: [id] }, images: [{ ...change.images[0], id }] }
  vi.mocked(getAllImageIds).mockResolvedValue(['legacy'])
  await receiveDomainImages([remote], state, signal, apply, new Map([[local.id, local]]))
  expect(domainRequest).not.toHaveBeenCalled()
  expect(putImageBytes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }), 'image/png', bytes)
  vi.mocked(readLocalImageBytes).mockResolvedValue({ bytes: new Uint8Array([99]), mime: 'image/png' })
  vi.mocked(domainRequest).mockResolvedValue(new Response(bytes))
  await receiveDomainImages([remote], state, signal, apply, new Map([[local.id, local]]))
  expect(domainRequest).toHaveBeenCalledExactlyOnceWith('images/' + id, undefined, expect.any(AbortSignal))

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    vi.mocked(readLocalImageBytes).mockRejectedValueOnce(new Error('旧缓存损坏'))
    vi.mocked(domainRequest).mockResolvedValueOnce(new Response(bytes))
    const retried = await receiveDomainImages([remote], state, signal, apply, new Map([[local.id, local]]))
    expect(retried.failedTasks.size).toBe(0)
    expect(domainRequest).toHaveBeenCalledTimes(2)
  } finally {
    warn.mockRestore()
  }
})

it('上传失败不提前记录文件，重试时只传一份相同二进制', async () => {
  vi.mocked(domainRequest)
    .mockResolvedValueOnce(Response.json([])).mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(new Response(null, { status: 204 }))
  await expect(sendDomainImages([task], state, signal)).rejects.toThrow('unavailable')
  expect(state.images).toEqual({})
  await sendDomainImages([task], state, signal)
  expect(domainRequest).toHaveBeenCalledTimes(4)
  expect(domainRequest).toHaveBeenLastCalledWith('images/' + hash, bytes, expect.any(AbortSignal))
})

it('会话只保留图片引用，不下载窗口外的旧图，已有的本机图片不重复下载', async () => {
  const conversation = { ...change, id: 'chat', type: 'conversation' as const }
  await receiveDomainImages([conversation], state, signal, apply)
  expect(apply).toHaveBeenCalledWith([conversation], [])
  expect(state.images.a).toBe(hash)
  vi.mocked(getAllImageIds).mockResolvedValue(['a'])
  await receiveDomainImages([change], state, signal, apply)
  expect(domainRequest).not.toHaveBeenCalled()
  expect(putImageBytes).not.toHaveBeenCalled()
})

it('缺失文件按 ID 去重下载，哈希错误时不写入本机', async () => {
  vi.mocked(domainRequest).mockResolvedValueOnce(new Response('changed')).mockResolvedValueOnce(new Response(bytes))
  const result = await receiveDomainImages([change], state, signal, apply)
  expect(result.failedTasks).toEqual(new Set(['test']))
  expect(result.error).toEqual(new Error('图片内容校验失败'))
  expect(apply).not.toHaveBeenCalled()
  expect(putImageBytes).not.toHaveBeenCalled()
  await receiveDomainImages([change, change], state, signal, apply)
  expect(apply).toHaveBeenCalledWith([change, change], ['a'])
  expect(putImageBytes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'a', source: 'generated' }), 'image/png', bytes)
})

it('优先应用删除标记，分批展示任务，图片失败只影响引用该图的任务', async () => {
  const tasks = Array.from({ length: 19 }, (_, i) => ({
    ...change, id: 'task' + i, images: [{ ...change.images[0], id: 'img' + i }],
  }))
  tasks[16].images.push(tasks[1].images[0])
  tasks[17].images.push(tasks[3].images[0])
  const deleted = { ...change, deleted: true }
  const progress: number[] = []
  apply.mockImplementation(async () => { progress.push(vi.mocked(domainRequest).mock.calls.length) })
  vi.mocked(domainRequest).mockImplementation(async (path) => {
    if (path === 'images/img1') throw new Error('offline')
    return new Response(bytes)
  })
  const result = await receiveDomainImages([...tasks, deleted], state, signal, apply)
  expect(result.failedTasks).toEqual(new Set(['task1', 'task16']))
  expect(progress).toEqual([0, 8, 16, 19])
  expect(apply.mock.calls[0]).toEqual([[deleted], []])
  expect(apply.mock.calls.flatMap(([ready]) => ready)).toEqual([
    deleted, ...tasks.filter((task) => !result.failedTasks.has(task.id)),
  ])
  expect(putImageBytes).toHaveBeenCalledTimes(18)
})

it('切换账号中止下载时不提交尚未就绪的任务', async () => {
  const controller = new AbortController()
  vi.mocked(domainRequest).mockImplementation(async () => {
    controller.abort()
    throw new Error('cancelled')
  })
  await expect(receiveDomainImages([change], state, controller.signal, apply)).rejects.toThrow()
  expect(apply).not.toHaveBeenCalled()
})
