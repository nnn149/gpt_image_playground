export const DOMAIN_LOGIN = import.meta.env?.VITE_DOMAIN_LOGIN === 'true'

const SESSION_EVENT = 'playground-session-change'
export const domainSession = {
  account: '',
  binding: '',
  controller: new AbortController(),
}

export function accountKey(key: string) {
  if (!DOMAIN_LOGIN) return key
  return `${key}:domain:${encodeURIComponent(domainSession.account.toLowerCase())}`
}

export function reloadDomainSession(notify = true) {
  if (domainSession.controller.signal.aborted) return
  domainSession.controller.abort()
  document.documentElement.style.visibility = 'hidden'
  if (notify) {
    try {
      localStorage.setItem(SESSION_EVENT, String(Date.now()))
    } catch (err) {
      console.warn('无法通知其他标签页刷新登录状态', err)
    }
  }
  window.location.reload()
}

// 每个页面只绑定一个账号，先确定存储空间，再加载会立即恢复持久状态的 store。
export async function initDomainSession() {
  window.addEventListener('gateway-session-expired', () => reloadDomainSession(false))
  window.addEventListener('storage', (event) => {
    if (event.key === SESSION_EVENT) reloadDomainSession(false)
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) reloadDomainSession(false)
  })
  try {
    const response = await fetch('/api/auth/session', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000) })
    if (!response.ok || !response.headers.get('content-type')?.startsWith('text/plain')) return
    domainSession.binding = response.headers.get('X-Gateway-Binding') ?? ''
    domainSession.account = await response.text()
  } catch (err) {
    console.warn('无法读取登录状态', err)
  }
}
