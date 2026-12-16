import { apiFetch as directFetch } from '../src/lib/platform'

export * from '../src/lib/platform'

const TASKS = '/api/gateway/tasks'

export function checkSession(response: Response) {
  if (response.status === 401 && response.headers.get('X-Gateway-Session') === 'expired') {
    window.dispatchEvent(new Event('gateway-session-expired'))
  }
  return response
}

export async function apiFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input, window.location.href)
  if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/channels/')) return directFetch(input, init)

  if (init.method?.toUpperCase() !== 'POST') return checkSession(await directFetch(input, init))
  const headers = new Headers(init.headers)
  headers.set('X-Gateway-Async', '1')
  const submitted = checkSession(await directFetch(input, { ...init, headers }))
  const id = submitted.headers.get('X-Gateway-Task')
  if (submitted.status !== 202 || !id) return submitted

  const signal = init.signal
  const options: RequestInit = { headers: { 'X-Gateway-Task': id }, cache: 'no-store', redirect: 'error' }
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
