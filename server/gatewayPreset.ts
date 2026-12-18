import { getCustomProviderConfigUrl as getConfigUrl, loadCustomProviderSettingsFromUrl as loadConfig } from '../src/lib/customProviderConfigUrl'
import { t } from '../src/i18n'
import { isRecord } from '../src/lib/isRecord'
import { importCustomProviderSettingsFromJson } from '../src/providers/providerImport'
import { domainSession } from '../src/lib/domainSession'
import { checkSession, setRecordingVersion } from './gatewayFetch'

export * from '../src/lib/customProviderConfigUrl'

const GATEWAY_CONFIG = '/api/gateway/config'

// 仅接管启动时的默认预置，显式指定的导入链接仍交给上游。
export function getCustomProviderConfigUrl(defaultApiUrl?: string) {
  return defaultApiUrl === undefined ? GATEWAY_CONFIG : getConfigUrl(defaultApiUrl)
}

export async function loadCustomProviderSettingsFromUrl(configUrl: string) {
  if (configUrl !== GATEWAY_CONFIG) return loadConfig(configUrl)

  const response = checkSession(await fetch(GATEWAY_CONFIG, { cache: 'no-store', redirect: 'error', ...(domainSession.binding ? { headers: { 'X-Gateway-Binding': domainSession.binding } } : {}) }))
  if (!response.ok) throw new Error(`GET ${GATEWAY_CONFIG} (HTTP ${response.status})`)

  const preset: unknown = await response.json()
  if (!isRecord(preset) || !Array.isArray(preset.profiles)) throw new Error(t('settingsMessages.profilesMustBeAnArray'))
  setRecordingVersion(preset.recordingVersion)
  const profiles = preset.profiles.map((profile: unknown) => {
    if (!isRecord(profile) || typeof profile.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(profile.id)
      || profile.baseUrl !== `/api/channels/${profile.id}/`) {
      throw new Error(t('appMessages.invalidApiUrl'))
    }
    return { ...profile, baseUrl: window.location.origin + profile.baseUrl }
  })
  return importCustomProviderSettingsFromJson(JSON.stringify({ profiles, agent: preset.agent }), [], { deploymentConfig: true })
}
