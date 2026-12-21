import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'gallery-'))
const fixture = join(dir, 'fixture.json')
const binary = resolve(import.meta.dirname, '../bin/Debug/net11.0/Playground.Server')
const now = Date.now()
const image = (role, digit) => ({ role, hash: digit.repeat(64), status: 'stored' })
const reference = image('reference', 'a')
const output = image('output', 'b')
const call = {
  prompt: '山谷 🌄\n"测试" Bearer secret https://example.com/?token=secret',
  params: { n: 1, inputCount: 1, requestCount: 1, apiKey: 'secret' },
  status: 'succeeded', receivedAt: now - 1000, finishedAt: now,
  outputCount: 1, images: [reference, output],
}
const failed = { ...call, status: 'failed', errorCode: 'blocked', outputCount: 0, images: [reference] }
const snapshots = {
  multi: { requests: [
    { ...call, params: { ...call.params, requestCount: 3, n: 3 }, images: [{ ...reference, status: 'failed' }, output] }, failed,
    { ...call, images: [reference, { ...image('output', 'c'), actualParams: { quality: 'high' }, revisedPrompt: '改写' }] },
  ] },
  single: { requests: [{ ...call, outputCount: 2, images: [reference, output, output] }] },
  failed: { requests: [failed] },
  missing: { requests: [{ ...call, images: [output] }] },
  incomplete: { requests: [{ ...call, images: [{ ...reference, status: 'failed' }, output] }] },
  running: { requests: [call, { ...call, status: 'running' }] },
  waiting: { requests: [{ ...call, params: { ...call.params, requestCount: 2 } }] },
  pending: { requests: [{ ...call, images: [reference, { ...output, status: 'pending' }] }] },
  removed: { requests: [call], deleted: true },
  edited: { requests: [call], previous: { removedOutputImageIndices: [0] } },
}
const candidates = Object.keys(snapshots).map((task, i) => ({ account: 'alice', cursorId: i + 1, task }))
for (const item of Object.values(snapshots)) item.revision = 1
const run = (mode) => execFileSync(binary, [mode, 'alice'], {
  cwd: dir, encoding: 'utf8',
  env: { ...process.env, GatewayTestFixture: fixture, ConnectionStrings__AIGC: '', ApiRecording__Enabled: 'false' },
})
const changes = () => readFileSync(fixture + '.rows', 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  .flatMap((row) => row.changes ? JSON.parse(row.changes) : [])
try {
  writeFileSync(fixture, JSON.stringify({
    gallery: { page: { lastId: candidates.length, candidates }, ...snapshots },
  }))
  assert.match(run('--preview-gallery'), /任务 3，结果图 4/)
  assert.deepEqual(changes(), [])
  assert.match(run('--backfill-gallery'), /任务 3，结果图 4/)
  const rows = changes()
  assert.deepEqual(rows.map((r) => r.id), ['multi', 'single', 'failed'])
  for (const row of rows) {
    const payload = JSON.parse(row.payload)
    assert.doesNotMatch(row.payload, /secret|apiKey|inputCount|requestCount/)
    assert.equal(row.hash, createHash('sha256').update(JSON.stringify(payload)).digest('hex').toUpperCase())
    assert.deepEqual(payload.inputImageIds, ['sha256-' + reference.hash])
    assert.equal(row.images.filter((i) => i.role === 'input').length, 1)
  }
  const [multi, single, error] = rows.map((row) => JSON.parse(row.payload))
  assert.deepEqual(multi.outputImages, ['sha256-' + output.hash, 'sha256-' + 'c'.repeat(64)])
  assert.equal(multi.actualParamsByImage[multi.outputImages[1]].quality, 'high')
  assert.equal(multi.revisedPromptByImage[multi.outputImages[1]], '改写')
  assert.deepEqual(multi.outputErrors, [{ requestIndex: 1, error: 'blocked' }])
  assert.deepEqual(single.outputImages, Array(2).fill('sha256-' + output.hash))
  assert.equal(error.status, 'error')
  assert.equal(error.error, 'blocked')
  console.log('画廊归档、补录预览、多图与部分失败、内容指纹、删除保护验证通过')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
