import type { AgentConversation, TaskRecord } from '../types'
import type { HistoryEntry } from '../lib/domainHistory'
import { domainRequest, type DomainSyncState, type RemoteChange, type RemoteImage } from '../lib/domainSyncApi'
import { getAllImageIds, putImageBytes } from '../lib/db'
import { RAW_DATA_URL_MIME } from '../lib/dbTauri'
import { dataUrlToBytes } from '../lib/dataUrl'
import { readLocalImageBytes } from '../lib/exportImages'
import { getAgentTaskImageSlots } from '../lib/agentImageReferences'
import { collectReferencedImageIds } from '../lib/imageReferences'
import { sha256HexAsync } from '../lib/syncCrypto'
import { runWithConcurrency } from './cloudSyncRemote'

const CONTENT_ID = /^sha256-[a-f0-9]{64}$/

async function localBytes(id: string) {
  const file = await readLocalImageBytes(id)
  if (!file) return
  return file.mime === RAW_DATA_URL_MIME
    ? (await dataUrlToBytes(new TextDecoder().decode(file.bytes))).bytes : file.bytes
}

export async function receiveDomainImages(
  changes: RemoteChange[], state: DomainSyncState, signal: AbortSignal,
  apply: (ready: RemoteChange[], imported: string[]) => Promise<void>,
  localTasks?: Map<string, TaskRecord>,
) {
  const metadata: RemoteChange[] = []
  const tasks: RemoteChange[] = []
  const failedTasks = new Set<string>()
  const failedImages = new Set<string>()
  let error: unknown
  for (const change of changes) {
    // 窗口外的 Agent 引用只保留映射，继续会话时无需重新上传原图。
    if (!change.deleted) for (const img of change.images) state.images[img.id] = img.hash
    if (change.type === 'task' && !change.deleted && change.images.length) tasks.push(change)
    else metadata.push(change)
  }
  // 收藏夹和删除标记先应用，图片服务暂不可用时也能隐藏已删记录。
  if (metadata.length) await apply(metadata, [])
  const existing = new Set(tasks.length ? await getAllImageIds() : [])
  for (let i = 0; i < tasks.length; i += 8) {
    const batch = tasks.slice(i, i + 8)
    const missing = new Map<string, RemoteImage>()
    const legacy = new Map<string, string>()
    for (const task of batch) {
      for (const img of task.images) {
        if (!existing.has(img.id) && !failedImages.has(img.id)) missing.set(img.id, img)
      }
      // 补录时旧设备可能已有相同文件。槽位只用于寻找候选，复用前仍需核对文件指纹。
      const local = localTasks?.get(task.id)
      if (!local || !task.value || !task.hlc.endsWith('-archive')) continue
      const value = task.value as TaskRecord
      const before = [...local.inputImageIds, local.maskImageId, local.markupImageId, ...getAgentTaskImageSlots(local)]
      const after = [...value.inputImageIds, value.maskImageId, value.markupImageId, ...value.outputImages]
      after.forEach((id, index) => {
        const candidate = before[index]
        if (id && candidate && missing.has(id) && existing.has(candidate) && !CONTENT_ID.test(candidate)) legacy.set(id, candidate)
      })
    }
    const imported: string[] = []
    await runWithConcurrency([...missing.values()], 4, signal, async (img, workerSignal) => {
      try {
        const candidate = legacy.get(img.id)
        const cached = candidate ? await localBytes(candidate).catch((err) => {
          console.warn('无法读取本机缓存，将下载归档图片', err)
        }) : undefined
        let bytes: Uint8Array<ArrayBuffer>
        if (cached && await sha256HexAsync(cached) === img.hash) {
          bytes = cached.slice()
        } else {
          const response = await domainRequest('images/' + encodeURIComponent(img.id), undefined, workerSignal)
          bytes = new Uint8Array(await response.arrayBuffer())
          if (await sha256HexAsync(bytes) !== img.hash) throw new Error('图片内容校验失败')
        }
        workerSignal.throwIfAborted()
        await putImageBytes({
          id: img.id,
          width: img.width,
          height: img.height,
          source: img.role === 'output' || img.role === 'orig' ? 'generated' : img.role === 'mask' ? 'mask' : 'upload',
        }, img.mime, bytes)
        existing.add(img.id)
        imported.push(img.id)
      } catch (err) {
        workerSignal.throwIfAborted()
        failedImages.add(img.id)
        error ??= err
      }
    })
    const ready = batch.filter((task) => {
      if (task.images.every((img) => existing.has(img.id))) return true
      failedTasks.add(task.id)
      return false
    })
    if (ready.length) await apply(ready, imported)
  }
  return { failedTasks, error }
}

export async function sendDomainImages(entries: HistoryEntry[], state: DomainSyncState, signal: AbortSignal) {
  const groups = entries.map((entry) => collectReferencedImageIds(
    entry.type === 'task' ? [entry.value as TaskRecord] : [],
    entry.type === 'conversation' ? [entry.value as AgentConversation] : [],
  ))
  const unknown = [...new Set(groups.flatMap((group) => [...group]))].filter((id) => !state.images[id])
  const hashes = unknown.filter((id) => CONTENT_ID.test(id)).map((id) => id.slice(7))
  // 新图片 ID 已包含文件指纹，本账号归档过的文件无需再次读取。
  for (let i = 0; i < hashes.length; i += 1000) {
    const response = await domainRequest('images/check', { hashes: hashes.slice(i, i + 1000) }, signal)
    const known: { hash: string }[] = await response.json()
    for (const file of known) state.images['sha256-' + file.hash] = file.hash
  }
  const ids = unknown.filter((id) => !state.images[id])
  for (let i = 0; i < ids.length; i += 4) {
    const files = new Map<string, { hash: string, bytes: Uint8Array }>()
    await runWithConcurrency(ids.slice(i, i + 4), 4, signal, async (id) => {
      const bytes = await localBytes(id)
      if (bytes) files.set(id, { bytes, hash: CONTENT_ID.test(id) ? id.slice(7) : await sha256HexAsync(bytes) })
    })
    if (!files.size) continue
    const byHash = new Map([...files.values()].map((file) => [file.hash, file.bytes]))
    if ([...files.keys()].some((id) => !CONTENT_ID.test(id))) {
      const result = await domainRequest('images/check', { hashes: [...byHash.keys()] }, signal)
      const known: { hash: string }[] = await result.json()
      for (const file of known) byHash.delete(file.hash)
    }
    await runWithConcurrency([...byHash], 4, signal, async ([hash, bytes], workerSignal) => {
      await domainRequest('images/' + hash, bytes, workerSignal)
    })
    for (const [id, file] of files) state.images[id] = file.hash
  }
  return groups.map((group, i) => {
    const hashes: Record<string, string> = {}
    for (const id of group) {
      if (state.images[id]) hashes[id] = state.images[id]
      else if (entries[i].type === 'task') throw new Error('本机缺少待同步的图片')
    }
    return hashes
  })
}
