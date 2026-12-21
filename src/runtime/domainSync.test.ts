// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { domainSession } from '../lib/domainSession'
import { historyTask } from '../lib/domainHistory'
import { domainRequest, saveDomainState, SyncHttpError, type RemoteChange } from '../lib/domainSyncApi'
import { getAllImageIds } from '../lib/db'
import { readLocalImageBytes } from '../lib/exportImages'
import { useSyncStatus } from '../lib/syncStateStorage'
import { useStore } from '../store/state'
import { resetStoreTestState, task } from '../test/storeTestHarness'
import { pauseDomainSync, startDomainSync, syncDomainData } from './domainSync'

vi.hoisted(() => vi.stubEnv('VITE_DOMAIN_LOGIN', 'true'))
vi.mock('../lib/db', async () => (await import('../test/storeTestHarness')).dbMock)
vi.mock('../lib/idb', async (original) => ({
  ...await original<typeof import('../lib/idb')>(), dbTransaction: vi.fn(async () => undefined),
}))
vi.mock('../lib/domainSyncApi', async (original) => ({
  ...await original<typeof import('../lib/domainSyncApi')>(),
  domainRequest: vi.fn(), saveDomainState: vi.fn(), readPendingDeletions: vi.fn(async () => []),
}))
vi.mock('../lib/exportImages', () => ({ readLocalImageBytes: vi.fn() }))

const hash = 'a'.repeat(64)
const image = 'sha256-' + hash
const local = task({ runId: 'a9d2727d-8450-4f62-848e-dede0c87f9a5', outputImages: [image], downloadedImageUrls: ['https://example.org/img'] })
const remote: RemoteChange = {
  type: 'task', id: local.id, revision: 3, hlc: '1797400000000-0000-archive', deleted: false,
  value: historyTask({ ...local, sourceMode: 'gallery', finishedAt: 100 }),
  images: [{ role: 'output', id: image, hash, mime: 'image/png' }],
}
const showToast = vi.fn()
const request = vi.mocked(domainRequest)
const pushed = () => request.mock.calls.flatMap(([path, body]) =>
  path === 'push' ? (body as { changes: { id: string, type: string }[] }).changes : [])

beforeAll(() => {
  vi.useFakeTimers()
  domainSession.account = 'alice'
})

beforeEach(async () => {
  await pauseDomainSync(true)
  await resetStoreTestState({ tasks: [local], showToast })
  vi.clearAllMocks()
  request.mockImplementation(async (path, body) => {
    if (path === 'pull') return Response.json({ revision: 1, changes: [] })
    if (path === 'push') {
      const batch = body as { revision: number, changes: unknown[] }
      return Response.json({ revision: batch.revision + 1, saved: batch.changes })
    }
    throw new Error('不应发起请求 ' + path)
  })
})

afterAll(async () => {
  await pauseDomainSync()
  domainSession.account = ''
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it('等待归档时仅提交其他变更，接收同一任务后不重复上传或下载图片', async () => {
  request.mockResolvedValueOnce(Response.json({ revision: 1, pending: [{ id: local.id }], changes: [] }))
  startDomainSync()
  await syncDomainData()
  expect(request.mock.calls[0][1]).toMatchObject({
    known: expect.arrayContaining([expect.objectContaining({ id: local.id, runId: local.runId })]),
  })
  expect(pushed().some((item) => item.type === 'task')).toBe(false)
  expect(pushed().some((item) => item.type === 'favoriteMeta')).toBe(true)
  expect(useSyncStatus.getState().pending).toBe(true)

  request.mockClear().mockResolvedValueOnce(Response.json({ revision: 3, changes: [remote] }))
  vi.mocked(getAllImageIds).mockResolvedValueOnce([image])
  await syncDomainData()
  expect(request).toHaveBeenCalledOnce()
  expect(readLocalImageBytes).not.toHaveBeenCalled()
  expect(useStore.getState().tasks).toHaveLength(1)
  expect(useStore.getState().tasks[0]).toMatchObject({
    finishedAt: 100, outputImages: [image], runId: local.runId, downloadedImageUrls: local.downloadedImageUrls,
  })
  expect(historyTask(useStore.getState().tasks[0])).toEqual(remote.value)
  expect(useSyncStatus.getState().pending).toBe(false)
})

it('缺失一张本机图片时其他历史仍能上传，静默重试且不标记缺图任务已同步', async () => {
  useStore.setState({ tasks: [task({ id: 'bad', outputImages: ['missing'] }), task({ id: 'ok' })] })
  vi.mocked(readLocalImageBytes).mockResolvedValue(null)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    startDomainSync()
    await syncDomainData()
    await syncDomainData(true)
    expect(pushed().filter((item) => item.type === 'task').map((item) => item.id)).toEqual(['ok'])
    const saved = vi.mocked(saveDomainState).mock.calls
    expect(saved[saved.length - 1][0].baseline['task:bad']).toBeUndefined()
    expect(useSyncStatus.getState().pending).toBe(true)
    expect(showToast).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})

it('拉取后网关先写入时冲突重拉，避免覆盖归档的任务', async () => {
  request.mockResolvedValueOnce(Response.json({ revision: 1, changes: [] }))
    .mockResolvedValueOnce(Response.json([{ hash }]))
    .mockRejectedValueOnce(new SyncHttpError(409))
    .mockResolvedValueOnce(Response.json({ revision: 3, changes: [remote] }))
  vi.mocked(getAllImageIds).mockResolvedValueOnce([image])
  startDomainSync()
  await syncDomainData()
  expect(request.mock.calls.map(([path]) => path)).toEqual(['pull', 'images/check', 'push', 'pull', 'push'])
  expect(pushed().filter((item) => item.type === 'task')).toHaveLength(1)
  expect(useStore.getState().tasks[0].finishedAt).toBe(100)
  expect(useSyncStatus.getState().pending).toBe(false)
})

it('本机仍在处理结果时保留运行状态，结束后再接收同一次归档', async () => {
  useStore.setState({ tasks: [{ ...local, status: 'running', outputImages: [] }] })
  request.mockResolvedValueOnce(Response.json({ revision: 3, changes: [remote] }))
  startDomainSync()
  await syncDomainData()
  expect(useStore.getState().tasks[0].status).toBe('running')
  expect(getAllImageIds).not.toHaveBeenCalled()
  useStore.setState({ tasks: [local] })
  request.mockResolvedValueOnce(Response.json({ revision: 4, changes: [remote] }))
  vi.mocked(getAllImageIds).mockResolvedValueOnce([image])
  await syncDomainData()
  expect(useStore.getState().tasks[0]).toMatchObject({ status: 'done', finishedAt: 100, runId: local.runId })
  expect(pushed().some((item) => item.type === 'task')).toBe(false)
})

it.each([400, 413, 422])('网关拒绝单条记录（HTTP %i）时，单独保存其他任务和收藏', async (status) => {
  useStore.setState({ tasks: [task({ id: 'bad' }), task({ id: 'ok' })] })
  request.mockImplementation(async (path, body) => {
    if (path === 'pull') return Response.json({ revision: 1, changes: [] })
    const batch = body as { revision: number, changes: { id: string }[] }
    if (batch.changes.some((item) => item.id === 'bad')) throw new SyncHttpError(status)
    return Response.json({ revision: batch.revision + 1, saved: batch.changes })
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    startDomainSync()
    await syncDomainData(true)
    const saved = vi.mocked(saveDomainState).mock.calls
    const baseline = saved[saved.length - 1][0].baseline
    expect(baseline['task:ok']).toBeDefined()
    expect(baseline['favoriteMeta:default']).toBeDefined()
    expect(baseline['task:bad']).toBeUndefined()
    expect(useSyncStatus.getState().pending).toBe(true)
    expect(showToast).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})
