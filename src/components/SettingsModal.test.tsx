// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as settingsActions from '../lib/settingsActions'
import { useStore } from '../store'
import SettingsModal from './SettingsModal'

it('默认显示习惯配置，隐藏的标签无法通过导航或跳转请求打开', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  const root = createRoot(container)
  const initial = useStore.getState()

  try {
    act(() => {
      initial.setSettings({ language: 'zh-CN' })
      initial.setShowSettings(true)
      root.render(<SettingsModal />)
    })
    const tabs = () => Array.from(container.querySelectorAll('nav button'), (tab) => tab.textContent)
    const selected = () => container.querySelector('nav button.raised')?.textContent
    expect(tabs()).toEqual(['习惯配置', '外观配置', '云同步', '数据管理'])
    expect(selected()).toBe('习惯配置')
    act(() => initial.setSettings({ language: 'en' }))
    expect(tabs()).toEqual(['Preferences', 'Appearance', 'Cloud sync', 'Data management'])
    for (const tab of ['api', 'agent', 'about'] as const) {
      act(() => initial.setShowSettings(true, 'appearance'))
      expect(selected()).toBe('Appearance')
      act(() => initial.setShowSettings(true, tab))
      expect(selected()).toBe('Preferences')
      expect(container.querySelector('[aria-label="API URL"]')).toBeNull()
    }
  } finally {
    act(() => root.unmount())
    initial.setSettings({ language: initial.settings.language })
    useStore.setState(initial, true)
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('switches language and keeps the active profile when API configuration is visible', () => {
  const visible = settingsActions.isSettingsTabVisible
  const visibility = vi.spyOn(settingsActions, 'isSettingsTabVisible').mockImplementation((tab) => tab === 'api' || visible(tab))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  container.id = 'app-dialogs'
  document.body.append(container)
  const root = createRoot(document.createElement('div'))
  const initial = useStore.getState()

  try {
    act(() => {
      useStore.getState().setSettings({ language: 'zh-CN' })
      useStore.getState().setShowSettings(true, 'api')
      root.render(<SettingsModal />)
    })
    const checkTabSizers = () => {
      for (const tab of container.querySelectorAll('nav button')) {
        const sizer = tab.querySelector('[data-sizer]')
        expect(sizer?.getAttribute('data-sizer')).toBe(tab.textContent)
        expect(sizer?.getAttribute('aria-hidden')).toBe('true')
        expect(sizer?.classList.contains('font-medium')).toBe(true)
      }
    }
    const clickTab = (label: string) => {
      const tab = Array.from(container.querySelectorAll('nav button')).find((button) => button.textContent === label) as HTMLButtonElement
      act(() => tab.click())
    }
    const selectLanguage = (language: 'auto' | 'zh-CN' | 'en') => {
      const languageSection = Array.from(container.querySelectorAll('section')).find((section) => {
        const heading = section.querySelector('h4')?.textContent
        return heading === '语言' || heading === 'Language'
      })!
      const trigger = languageSection.querySelector<HTMLElement>('.cursor-pointer')!
      act(() => trigger.click())
      const option = languageSection.querySelector<HTMLElement>(`[data-option-value="${language}"]`)!
      act(() => option.click())
    }
    const clickButton = (label: string) => {
      const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === label)!
      act(() => button.click())
    }
    const activeName = () => useStore.getState().settings.profiles.find((profile) => profile.id === useStore.getState().settings.activeProfileId)?.name
    const stockId = initial.settings.profiles[0].id
    const persistedStock = () => JSON.parse(localStorage.getItem(useStore.persist.getOptions().name!)!).state.settings.profiles.find((profile: { id: string }) => profile.id === stockId)

    expect(container.querySelector<HTMLInputElement>('[aria-label="配置名称"]')?.value).toBe('默认')
    checkTabSizers()
    clickTab('外观配置')
    expect(container.querySelector('select')).toBeNull()
    selectLanguage('en')
    expect(useStore.getState().settings.language).toBe('en')
    expect(container.querySelector('h3')?.textContent).toBe('Settings')
    checkTabSizers()

    clickTab('API configuration')
    const name = container.querySelector<HTMLInputElement>('[aria-label="Configuration name"]')!
    const edit = (input: HTMLInputElement, value: string) => act(() => {
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.blur()
    })
    expect(name.value).toBe('Default')
    act(() => {
      name.focus()
      name.blur()
    })
    expect(activeName()).toBe('默认')
    expect(persistedStock()).toMatchObject({ id: stockId, name: '默认' })
    edit(container.querySelector<HTMLInputElement>('[aria-label="API URL"]')!, 'https://configured.example.com/v1')
    expect(persistedStock()).toMatchObject({ name: '默认', baseUrl: 'https://configured.example.com/v1' })
    expect(name.value).toBe('Default')
    const provider = Array.from(container.querySelectorAll<HTMLElement>('.cursor-pointer')).find((element) => element.textContent === 'OpenAI-compatible API')
    expect(provider).toBeDefined()
    act(() => provider!.click())
    expect(container.querySelector('[data-option-value="bytedance"]')?.textContent).toContain('ByteDance')
    expect(container.querySelector('[data-option-value="sb2api-async"]')?.textContent).toContain('sub2api (async)')

    act(() => container.querySelector<HTMLElement>('[aria-label="Duplicate configuration “Default”"]')!.click())
    expect(activeName()).toBe('Default (Copy)')
    expect(persistedStock()).toMatchObject({ id: stockId, name: '默认' })
    clickButton('Default (Copy)OpenAI')
    clickButton('Create configuration')
    expect(activeName()).toBe('新配置')

    expect(name.value).toBe('New configuration')
    edit(container.querySelector<HTMLInputElement>('input[type="password"]')!, 'test-key')
    expect(name.value).toBe('New configuration')
    expect(useStore.getState().settings.profiles.find((profile) => profile.id === useStore.getState().settings.activeProfileId)).toMatchObject({
      name: '新配置', apiKey: 'test-key',
    })
    edit(name, '我的配置')
    expect(activeName()).toBe('我的配置')
    act(() => container.querySelector<HTMLElement>('[aria-label="Duplicate configuration “我的配置”"]')!.click())
    expect(activeName()).toBe('我的配置 (Copy)')
    edit(name, '')
    expect(activeName()).toBe('新配置')

    clickTab('Appearance')
    selectLanguage('zh-CN')
    expect(useStore.getState().settings.language).toBe('zh-CN')
    expect(container.querySelector('h3')?.textContent).toBe('设置')
    clickTab('API 配置')
    clickButton('新配置OpenAI')
    clickButton('创建新配置')
    expect(activeName()).toBe('新配置')
    act(() => container.querySelector<HTMLElement>('[aria-label="复制一份配置「新配置」"]')!.click())
    expect(activeName()).toBe('新配置（复制）')
    expect(persistedStock()).toMatchObject({ id: stockId, name: '默认' })
  } finally {
    act(() => root.unmount())
    visibility.mockRestore()
    container.remove()
    useStore.setState(initial, true)
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})
