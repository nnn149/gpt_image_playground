// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { getCustomProviderConfigUrl, loadCustomProviderSettingsFromUrl } from './gatewayPreset'

const profile = {
  id: 'image', name: 'A', provider: 'openai', apiMode: 'images', model: 'gpt-image-2.6-sunburst',
  baseUrl: '/api/channels/image/', apiKey: 'gateway-managed',
}

afterEach(() => vi.unstubAllGlobals())

it('从同源网关刷新预置，保留同一模型的两个渠道及 Agent 引用', async () => {
  const second = { ...profile, id: 'backup', name: 'B', baseUrl: '/api/channels/backup/' }
  const agent = { apiConfigMode: 'hybrid', imageProfileId: 'backup' }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ profiles: [{ ...profile, isDefault: true }, second], agent }))
    .mockResolvedValueOnce(Response.json({ profiles: [] }))
  vi.stubGlobal('fetch', fetch)
  const url = getCustomProviderConfigUrl()
  const result = await loadCustomProviderSettingsFromUrl(url)
  expect(fetch).toHaveBeenCalledWith('/api/gateway/config', { cache: 'no-store', redirect: 'error' })
  expect(result?.profiles.map((p) => p.baseUrl)).toEqual([profile, second].map((p) => window.location.origin + p.baseUrl))
  expect(result?.agent).toEqual(agent)
  expect((await loadCustomProviderSettingsFromUrl(url))?.profiles).toEqual([])
})

it('将加载失败交给上游处理，拒绝跨域及错配的渠道地址', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  const url = getCustomProviderConfigUrl()
  await expect(loadCustomProviderSettingsFromUrl(url)).rejects.toThrow('503')
  for (const baseUrl of ['https://example.com/api/channels/image/', '/api/channels/other/']) {
    fetch.mockResolvedValueOnce(Response.json({ profiles: [{ ...profile, baseUrl }] }))
    await expect(loadCustomProviderSettingsFromUrl(url)).rejects.toThrow()
  }
})

it('显式导入链接继续由上游解析', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const url = '?settings=' + encodeURIComponent(JSON.stringify({ profiles: [] }))
  expect(await loadCustomProviderSettingsFromUrl(getCustomProviderConfigUrl(url))).toMatchObject({ profiles: [] })
  expect(fetch).not.toHaveBeenCalled()
})
