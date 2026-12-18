import type { ApiRecordingContext } from '../src/types'
import { domainSession } from '../src/lib/domainSession'
import { apiFetch as directFetch } from '../src/lib/platform'

export * from '../src/lib/platform'

let recordingEnabled = false

export function setRecordingVersion(version: unknown) {
  recordingEnabled = version === 1
}

const TASKS = '/api/gateway/tasks'

export function checkSession(response: Response) {
  if (response.status === 401 && response.headers.get('X-Gateway-Session') === 'expired') {
    window.dispatchEvent(new Event('gateway-session-expired'))
  }
  return response
}

export async function apiFetch(input: string | URL, init: RequestInit = {}, recording?: ApiRecordingContext): Promise<Response> {
  const url = new URL(input, window.location.href)
  if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/channels/')) return directFetch(input, init)

  const headers = new Headers(init.headers)
  if (domainSession.binding) headers.set('X-Gateway-Binding', domainSession.binding)
  if (init.method?.toUpperCase() !== 'POST') return checkSession(await directFetch(input, domainSession.binding ? { ...init, headers } : init))
  headers.set('X-Gateway-Async', '1')
  let body = init.body
  if (recordingEnabled && recording) {
    const value = JSON.stringify(recording)
    if (body instanceof FormData) {
      const form = new FormData()
      body.forEach((item, key) => form.append(key, item))
      form.set('_gatewayContext', value)
      body = form
    } else if (typeof body === 'string' && body.startsWith('{')) {
      // 供应商已序列化 JSON，避免重新解析含有大图的请求。
      body = '{"_gatewayContext":' + value + (body === '{}' ? '}' : ',' + body.slice(1))
    }
    headers.set('X-Gateway-Context', '1')
  }
  const submitted = checkSession(await directFetch(input, { ...init, body, headers }))
  const requestId = submitted.headers.get('X-Gateway-Request-Id')
  if (requestId) recording?.onRequestId?.(requestId)
  const id = submitted.headers.get('X-Gateway-Task')
  if (submitted.status !== 202 || !id) return submitted

  const signal = init.signal
  const options: RequestInit = { headers: { 'X-Gateway-Task': id, ...(domainSession.binding ? { 'X-Gateway-Binding': domainSession.binding } : {}) }, cache: 'no-store', redirect: 'error' }
  let active = true
  const cancel = () => {
    if (!active) return
    active = false
    signal?.removeEventListener('abort', cancel)
    void fetch(TASKS, { ...options, method: 'DELETE', keepalive: true }).catch((err) => console.warn('取消网关任务失败', err))
  }
  signal?.addEventListener('abort', cancel, { once: true })

  const next = async () => {
    try {
      for (;;) {
        const part = checkSession(await fetch(TASKS, { ...options, signal }))
        const state = part.headers.get('X-Gateway-State')
        if (part.status === 202 && state === 'pending') continue
        if (state !== 'more') {
          active = false
          signal?.removeEventListener('abort', cancel)
        }
        return part
      }
    } catch (err) {
      cancel()
      throw err
    }
  }

  const first = await next()
  if (!active) return first

  // 按字节拼接，SSE 事件、UTF-8 字符和图片数据都可能跨越分段。
  let part: Response | undefined = first
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        part ??= await next()
        const state = part.headers.get('X-Gateway-State')
        if (state !== 'more' && state !== 'done') throw new TypeError(`HTTP ${part.status}`)
        const bytes = new Uint8Array(await part.arrayBuffer())
        if (bytes.length) controller.enqueue(bytes)
        if (state === 'done') controller.close()
        part = undefined
      } catch (err) {
        cancel()
        controller.error(err)
      }
    },
    cancel,
  })
  const resultHeaders = new Headers(first.headers)
  resultHeaders.delete('Content-Length')
  resultHeaders.delete('Content-Encoding')
  resultHeaders.delete('X-Gateway-State')
  return new Response(stream, { status: first.status, statusText: first.statusText, headers: resultHeaders })
}
