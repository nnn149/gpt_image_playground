// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS } from '../src/types'
import { apiFetch, setRecordingVersion } from './gatewayFetch'

const path = '/api/channels/image/images/generations'
const post = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
const accepted = () => new Response(null, { status: 202, headers: { 'X-Gateway-Task': 'task' } })

afterEach(() => vi.unstubAllGlobals())

it('只接管同源渠道 POST，保留供应商自己的 202 响应', async () => {
  const response = new Response(null, { status: 202 })
  const fetch = vi.fn().mockResolvedValue(response)
  vi.stubGlobal('fetch', fetch)
  for (const url of ['https://example.org' + path, '/api/other']) {
    expect(await apiFetch(url, post)).toBe(response)
    expect(fetch).toHaveBeenLastCalledWith(url, post)
  }
  await apiFetch('/api/channels/image/models')
  expect(fetch).toHaveBeenLastCalledWith('/api/channels/image/models', {})
  expect(await apiFetch(path, post)).toBe(response)
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('长轮询保留错误正文和状态，不重复提交生成请求', async () => {
  const result = new Response('busy', { status: 429, headers: { 'X-Gateway-State': 'done', 'Retry-After': '2' } })
  const fetch = vi.fn()
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(new Response(null, { status: 202, headers: { 'X-Gateway-State': 'pending' } }))
    .mockResolvedValueOnce(result)
  vi.stubGlobal('fetch', fetch)
  const response = await apiFetch(window.location.origin + path, post)
  expect(response.status).toBe(429)
  expect(await response.text()).toBe('busy')
  expect(response.headers.get('Retry-After')).toBe('2')
  expect(fetch.mock.calls[0][1].headers.get('X-Gateway-Async')).toBe('1')
  expect(fetch.mock.calls[0][1].headers.get('Content-Type')).toBe('application/json')
  expect(fetch.mock.calls.slice(1).map(([url, init]) => [url, init.headers])).toEqual([
    ['/api/gateway/tasks', { 'X-Gateway-Task': 'task' }],
    ['/api/gateway/tasks', { 'X-Gateway-Task': 'task' }],
  ])
})

it('按字节拼接跨分段的 SSE 事件', async () => {
  const data = 'data: 图片\n\n'
  const bytes = new TextEncoder().encode(data)
  const fetch = vi.fn()
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(new Response(bytes.slice(0, 7), {
      headers: { 'X-Gateway-State': 'more', 'Content-Type': 'text/event-stream', 'Content-Length': '7' },
    }))
    .mockResolvedValueOnce(new Response(bytes.slice(7), { headers: { 'X-Gateway-State': 'done' } }))
  vi.stubGlobal('fetch', fetch)
  const response = await apiFetch(path, post)
  expect(response.headers.get('content-type')).toBe('text/event-stream')
  expect(response.headers.has('content-length')).toBe(false)
  expect(await response.text()).toBe(data)
})

it('取消等待时通知后端，保留前端中止原因', async () => {
  const controller = new AbortController()
  const fetch = vi.fn()
    .mockResolvedValueOnce(accepted())
    .mockImplementationOnce(() => {
      controller.abort()
      throw controller.signal.reason
    })
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  await expect(apiFetch(path, { ...post, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(fetch).toHaveBeenLastCalledWith('/api/gateway/tasks', expect.objectContaining({
    method: 'DELETE', headers: { 'X-Gateway-Task': 'task' },
  }))
})

it('仅网关会话失效时返回登录页，上游 401 保留给供应商处理', async () => {
  const expired = vi.fn()
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(new Response(null, { status: 401, headers: { 'X-Gateway-Session': 'expired' } }))
  vi.stubGlobal('fetch', fetch)
  window.addEventListener('gateway-session-expired', expired)
  try {
    await apiFetch(path, post)
    expect(expired).not.toHaveBeenCalled()
    await apiFetch(path, post)
    expect(expired).toHaveBeenCalledOnce()
  } finally {
    window.removeEventListener('gateway-session-expired', expired)
  }
})

it('仅在同源网关声明支持记录时发送原始上下文并关联父请求', async () => {
  const onRequestId = vi.fn()
  const context = { sourceMode: 'gallery' as const, runId: 'run', params: DEFAULT_PARAMS, userPrompt: '原词', onRequestId }
  const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response(null, { headers: { 'X-Gateway-Request-Id': 'rid' } })))
  vi.stubGlobal('fetch', fetch)
  await apiFetch(path, post, context)
  expect(fetch.mock.calls[0][1].body).toBe('{}')
  setRecordingVersion(1)
  try {
    await apiFetch(path, { ...post, body: '{"prompt":"实发"}' }, context)
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ prompt: '实发', _gatewayContext: { userPrompt: '原词', runId: 'run' } })
    expect(onRequestId).toHaveBeenCalledWith('rid')
    const body = new FormData()
    body.append('prompt', '实发')
    await apiFetch(path, { method: 'POST', body }, context)
    expect(JSON.parse(fetch.mock.calls[2][1].body.get('_gatewayContext')).userPrompt).toBe('原词')
    expect(body.has('_gatewayContext')).toBe(false)
    await apiFetch('https://example.org' + path, post, context)
    expect(fetch.mock.calls[3][1]).toBe(post)
  } finally {
    setRecordingVersion(undefined)
  }
})
