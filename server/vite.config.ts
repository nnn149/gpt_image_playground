import { resolve } from 'node:path'
import { defineConfig, loadConfigFromFile, mergeConfig, normalizePath } from 'vite'

export default defineConfig(async (env) => {
  const enabled = !process.env.TAURI_ENV_PLATFORM && process.env.VITE_GATEWAY_PRESETS !== 'false'
  // 上游会在构建时读取并内嵌预置，网关模式只从同源接口读取。
  if (enabled) {
    process.env.VITE_DEFAULT_API_URL = ''
    process.env.VITE_SHOW_PRESET_CONFIG_ONLY = 'true'
    process.env.VITE_LOCK_PRESET_CONFIG_PARAMS = 'true'
    process.env.VITE_PREVENT_PRESET_CONFIG_DELETION = 'true'
  }
  const frontend = await loadConfigFromFile(env, resolve('vite.config.ts'))
  if (!frontend) throw new Error('未找到上游 vite.config.ts')
  if (process.env.TAURI_ENV_PLATFORM) return frontend.config
  const config = mergeConfig(frontend.config, defineConfig({
    define: { 'import.meta.env.VITE_DOMAIN_LOGIN': JSON.stringify('true') },
    server: {
      host: '127.0.0.1',
      proxy: { '^/api/(auth|gateway|channels|sync)/': 'http://127.0.0.1:8080' },
      fs: {
        deny: ['**/server/*/**', '**/server/!(gatewayPreset.ts|gatewayFetch.ts)'],
      },
    },
  }))
  if (!enabled) return config

  const preset = normalizePath(resolve('server/gatewayPreset.ts'))
  const gatewayFetch = normalizePath(resolve('server/gatewayFetch.ts'))
  return mergeConfig(config, defineConfig({
    resolve: {
      alias: {
        './lib/customProviderConfigUrl': preset,
        '../lib/platform': gatewayFetch,
        './platform': gatewayFetch,
      },
    },
    plugins: [{
      name: 'gateway-presets',
      apply: 'build',
      generateBundle() {
        if (!this.getModuleInfo(gatewayFetch)?.isIncluded) {
          this.error('网关异步请求未接入，请检查 apiFetch 的导入路径')
        }
        if (!this.getModuleInfo(preset)?.isIncluded) {
          this.error('网关预置未接入，请检查上游的预置加载入口和 server/vite.config.ts')
        }
      },
    }],
  }))
})
