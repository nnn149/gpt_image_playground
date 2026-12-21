import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: vi.fn() }))

import { DEFAULT_PARAMS, type TaskRecord } from '../types'
import * as db from './db'
import * as indexedDbBackend from './dbIndexedDb'
import { sha256Hex } from './syncCrypto'

describe('db 门面（网页版）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('底层存取全部使用 IndexedDB 实现', () => {
    for (const [name, fn] of Object.entries(indexedDbBackend)) {
      // 任务读写包含参数清洗，单独测试
      if (name === 'getAllTasks' || name === 'putTask') continue
      expect(db[name as keyof typeof db], name).toBe(fn)
    }
  })

  it('网关版按原始文件去重，导入时只沿用与数据匹配的旧版 ID', async () => {
    vi.stubEnv('VITE_DOMAIN_LOGIN', 'true')
    vi.resetModules()
    try {
      const { hashDataUrl } = await import('./db')
      const url = 'data:image/png;base64,AQIDBA=='
      const binary = 'sha256-' + sha256Hex(new Uint8Array([1, 2, 3, 4]))
      const legacy = sha256Hex(url)
      expect(await hashDataUrl(url)).toBe(binary)
      expect(await hashDataUrl(url.replace('png', 'jpeg'))).toBe(binary)
      expect(await hashDataUrl(url, legacy)).toBe(legacy)
      expect(await hashDataUrl(url, 'a'.repeat(64))).toBe(binary)
      expect(await hashDataUrl(url, 'sha256-' + 'a'.repeat(64))).toBe(binary)
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('读取任务时补全旧记录缺少的 GPT Image 2.6 参数', async () => {
    const oldParams = { ...DEFAULT_PARAMS, complexity: undefined, frame_count: null, frame_duration_ms: 120 }
    vi.spyOn(indexedDbBackend, 'getAllTasks').mockResolvedValue([{ id: 'old', params: oldParams } as unknown as TaskRecord])
    const [task] = await db.getAllTasks()
    expect(task.params).toMatchObject({ complexity: 'auto', frame_count: 9, frame_duration_ms: 120 })
  })

  it('写入任务时清理尺寸类响应参数，保留请求和其他响应属性', async () => {
    const put = vi.spyOn(indexedDbBackend, 'putTask').mockResolvedValue('old')
    const source: TaskRecord = {
      id: 'old', params: DEFAULT_PARAMS,
      prompt: '', inputImageIds: [], outputImages: ['image'], status: 'done', error: null, createdAt: 0, finishedAt: 1, elapsed: 1,
      actualParams: { size: '2K', resolution: '2K', quality: 'high' },
      actualParamsByImage: { image: { size: '1024x1024', aspect_ratio: '1:1', output_format: 'png' } },
    }
    await db.putTask(source)
    expect(put).toHaveBeenCalledWith({
      ...source,
      actualParams: { quality: 'high' },
      actualParamsByImage: { image: { output_format: 'png' } },
    })
    expect(source.actualParams?.size).toBe('2K')
  })
})
