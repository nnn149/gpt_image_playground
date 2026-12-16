// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from './App'
import * as store from './store'
import * as importLinks from './hooks/useImportLinks'
import * as policy from './lib/presetConfig'
import { normalizeSettings } from './store/settingsSchema'

const provider = vi.hoisted(() => {
  vi.stubEnv('VITE_DOMAIN_LOGIN', 'true')
  const provider = { id: 'example', name: '部署服务商', submit: { path: 'generate' } }
  const config = { customProviders: [provider], profiles: [{ id: 'next', provider: provider.id }] }
  vi.stubEnv('VITE_DEFAULT_API_URL', '?' + new URLSearchParams({ settings: JSON.stringify(config) }))
  vi.stubEnv('VITE_SHOW_PRESET_CONFIG_ONLY', 'true')
  vi.stubEnv('VITE_LOCK_PRESET_CONFIG_PARAMS', 'true')
  return provider
})

it('启动合并遇到本地服务商 ID 冲突时恢复上次预置及其限制', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('fetch', async (url: string) => url === '/api/auth/session' ? new Response('alice') : Response.json([]))
  const settings = normalizeSettings({
    autoCheckUpdate: false,
    customProviders: [{ ...provider, name: '本地服务商' }],
    profiles: [{ id: 'previous', provider: 'openai' }],
  })
  const previous = { profiles: settings.profiles, customProviders: [] }
  const initial = store.useStore.getState()
  store.useStore.setState({ settings, previousPresetConfig: previous })
  vi.spyOn(store, 'initStore').mockImplementation(async (apply) => { await apply?.() })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const promptImportLink = vi.spyOn(importLinks, 'promptImportLink')
  const url = window.location.href
  window.history.replaceState(null, '', '?provider=new-api')
  const layer = document.createElement('div')
  layer.id = 'confirm-dialogs'
  document.body.append(layer)
  const root = createRoot(document.createElement('div'))
  try {
    await act(async () => root.render(<App />))
    expect(warn).toHaveBeenCalledWith('启动时加载配置失败', expect.objectContaining({ message: expect.stringContaining('ID「example」已被本地服务商使用') }))
    expect(promptImportLink).not.toHaveBeenCalled()
    expect(store.useStore.getState().confirmDialog).toMatchObject({
      title: '预置配置加载失败', icon: 'error', confirmText: '我知道了', showCancel: false,
      message: '预置服务商 ID「example」已被本地服务商使用，请修改预置服务商 ID 及其引用。',
    })
    expect(layer.querySelector('[data-selectable-text]')?.textContent).toBe(store.useStore.getState().confirmDialog?.message)
    expect(policy.getPresetConfig()).toEqual(previous)
    expect(policy.isPresetProfileLocked('previous')).toBe(true)
    expect(policy.isPresetConfigOnlyEnabled()).toBe(true)
  } finally {
    act(() => root.unmount())
    layer.remove()
    window.history.replaceState(null, '', url)
    store.useStore.setState(initial, true)
    policy.setPresetConfig(null)
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
})

it('HTTP 登录前隐藏工作区并清理链接，登录后只初始化一次，退出后需要重新登录', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('isSecureContext', false)
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/session') return new Response(null, { status: 401 })
    if (url === '/api/auth/logout') return new Response(null, { status: 204 })
    if (url !== '/api/auth/login') return Response.json([])
    const input = JSON.parse(String(init?.body))
    if (input.userName === 'guest') return new Response('accountNotFound', { status: 401 })
    if (input.userName === 'inactive') return new Response('accountInactive', { status: 401 })
    return input.userName === 'alice' && input.password === 'test-password'
      ? new Response('alice')
      : new Response(null, { status: 401 })
  })
  vi.stubGlobal('fetch', fetch)
  const initial = store.useStore.getState()
  const init = vi.spyOn(store, 'initStore').mockResolvedValue(undefined)
  const prompt = vi.spyOn(importLinks, 'promptImportLink').mockImplementation(() => {})
  const url = window.location.href
  window.history.replaceState(null, '', '?apiKey=example&lang=zh#gallery')
  const container = document.createElement('div')
  const layer = document.createElement('div')
  layer.id = 'confirm-dialogs'
  document.body.append(container, layer)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<App />))
    expect(window.location.search + window.location.hash).toBe('?lang=zh#gallery')
    expect(container.querySelector('header')).toBeNull()
    const username = container.querySelector<HTMLInputElement>('#username')!
    const password = container.querySelector<HTMLInputElement>('#password')!
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!
    await act(async () => submit.click())
    expect(document.activeElement).toBe(username)
    username.value = 'alice'
    await act(async () => submit.click())
    expect(document.activeElement).toBe(password)
    password.value = 'wrong'
    await act(async () => submit.click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('用户名或密码错误')
    expect(init).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()

    password.value = 'test-password'
    username.value = 'guest'
    await act(async () => submit.click())
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('账号不存在')
    username.value = 'inactive'
    await act(async () => submit.click())
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('账号状态异常')
    expect(init).not.toHaveBeenCalled()
    username.value = 'alice'
    await act(async () => submit.click())
    expect(init).toHaveBeenCalledOnce()
    expect(prompt).toHaveBeenCalledWith(new URLSearchParams('apiKey=example&lang=zh'), true)
    expect(fetch).toHaveBeenCalledWith('/api/auth/login', expect.objectContaining({ method: 'POST' }))
    const logout = container.querySelector<HTMLButtonElement>('header button[aria-label="退出登录"]')!
    act(() => logout.click())
    expect(layer.textContent).toContain('alice')
    await act(async () => layer.querySelector<HTMLButtonElement>('.btn-primary')!.click())
    expect(container.querySelector('header')).toBeNull()
    expect(fetch).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({ method: 'POST' }))
    const nextPassword = container.querySelector<HTMLInputElement>('#password')!
    expect(nextPassword.value).toBe('')
    container.querySelector<HTMLInputElement>('#username')!.value = 'alice'
    nextPassword.value = 'test-password'
    await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())
    expect(container.querySelector('header')).not.toBeNull()
    expect(init).toHaveBeenCalledOnce()
    expect(prompt).toHaveBeenCalledOnce()
  } finally {
    act(() => root.unmount())
    layer.remove()
    container.remove()
    window.history.replaceState(null, '', url)
    store.useStore.setState(initial, true)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
