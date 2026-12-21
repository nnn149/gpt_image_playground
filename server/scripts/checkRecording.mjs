import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { crc32, deflateSync } from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'
import { mockDirectory } from './mockDirectory.mjs'

const dir = mkdtempSync(join(tmpdir(), 'recording-'))
const fixture = join(dir, 'fixture.json')
const spool = join(dir, 'archive')
const directory = await mockDirectory(dir)
const requests = []
const uploads = []
function chunk(type, data) {
  const bytes = Buffer.alloc(data.length + 12)
  bytes.writeUInt32BE(data.length)
  bytes.write(type, 4)
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  chunk('IDAT', deflateSync(Buffer.from([0, 99, 66, 33]))),
  chunk('IEND', Buffer.alloc(0)),
])
const large = Buffer.concat([png.subarray(0, -12), chunk('tEXt', Buffer.alloc(3 * 1024 * 1024, 255)), png.subarray(-12)])
const b64 = png.toString('base64')
let offline = false
let answer
const mock = createServer(async (req, res) => {
  const data = Buffer.concat(await Array.fromAsync(req))
  if (req.method === 'HEAD') return res.writeHead(404).end()
  if (req.method === 'PUT') {
    assert.match(req.headers.authorization, /^AWS4-HMAC-SHA256 Credential=test-access\//)
    assert.equal(req.headers['x-amz-content-sha256'], createHash('sha256').update(data).digest('hex'))
    assert.match(req.url, /^\/aigc\/gpt-image-playground\/images\//)
    if (offline) return res.writeHead(503).end()
    uploads.push(data)
    return res.end()
  }
  requests.push({ headers: req.headers, data })
  if (typeof answer === 'function') return answer(res)
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(answer))
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')
const endpoint = 'http://127.0.0.1:' + mock.address().port
const profiles = ['openai', 'google', 'bytedance', 'responses'].map((id) => ({
  id, name: id, model: 'front', apiMode: id === 'responses' ? 'responses' : 'images',
  provider: id === 'responses' ? 'openai' : id,
  upstream: { baseUrl: endpoint, apiKey: 'dummy', model: id === 'bytedance' ? undefined : 'mapped' },
}))
writeFileSync(fixture, JSON.stringify({ profiles, employees: { alice: 'A', bob: 'A' } }))
const rows = () => readFileSync(fixture + '.rows', 'utf8').trim().split('\n').filter(Boolean).map((s) => JSON.parse(s))
const until = async (fn) => {
  for (let i = 0; i < 200; i++) {
    const found = fn()
    if (found) return found
    await delay(50)
  }
  throw Error('等待验证超时 ' + fn)
}
const runId = randomUUID()
const context = { runId, clientTaskId: 'task-a', createdAt: 1234, startedAt: 5678, userPrompt: '原词', sourceMode: 'gallery', params: { n: 4 }, userLoginId: 'bob' }
let child, origin, cookie
async function login(userName) {
  const auth = await fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userName, password: 'test-password' }),
  })
  cookie = auth.headers.get('set-cookie').split(';')[0]
}
async function start(maxBytes = 10737418240) {
  child = spawn(resolve(import.meta.dirname, '../bin/Debug/net11.0/Playground.Server'), ['--urls', 'http://127.0.0.1:0'], {
    cwd: dir,
    env: {
      ...process.env, ...directory.env, GatewayTestFixture: fixture, ApiRecording__Enabled: 'true',
      ApiRecording__SpoolPath: spool, ApiRecording__MaxSpoolBytes: String(maxBytes), ApiRecording__Minio__Endpoint: endpoint,
      ApiRecording__Minio__AccessKey: 'test-access', ApiRecording__Minio__SecretKey: 'test-secret', ApiRecording__Minio__Bucket: 'aigc',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const lines = createInterface({ input: child.stdout })
  for await (const line of lines) {
    origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    if (origin) break
  }
  assert.ok(origin)
  child.stdout.resume()
  await login('alice')
}
const submit = (path, body, async = false) => fetch(origin + '/api/channels/' + path, {
  method: 'POST', headers: { cookie, ...(async && { 'X-Gateway-Async': '1' }),
    ...(!(body instanceof FormData) && { 'Content-Type': 'application/json' }) },
  body: body instanceof FormData ? body : JSON.stringify({ _gatewayContext: context, model: 'front', ...body }),
})
const poll = (id, method = 'GET') => fetch(origin + '/api/gateway/tasks', { method, headers: { cookie, 'X-Gateway-Task': id } })
const requestId = (res) => res.headers.get('x-gateway-request-id')
const finished = (res) => until(() => rows().find((r) => r.id === requestId(res) && r.status))
const image = 'openai/images/generations'
try {
  await start()
  assert.equal((await (await fetch(origin + '/api/gateway/config', { headers: { cookie } })).json()).recordingVersion, 1)
  writeFileSync(fixture + '.fail', '')
  assert.equal((await submit(image, {})).status, 503)
  assert.equal(requests.length, 0)
  rmSync(fixture + '.fail')
  answer = { data: Array.from({ length: 4 }, () => ({ b64_json: b64, revised_prompt: '改写' })), usage: { total_tokens: 42 } }
  const res = await submit(image, { prompt: '实发', n: 4, size: '1024x1024' }, true)
  assert.equal(res.status, 202)
  assert.deepEqual(await (await poll(res.headers.get('x-gateway-task'))).json(), answer)
  const row = rows().find((item) => item.id === requestId(res) && item.run)
  assert.deepEqual([row.owner, row.run, row.userPrompt, row.prompt, row.sent], ['alice', runId, '原词', '实发', 'mapped'])
  assert.deepEqual(JSON.parse(row.client), { schemaVersion: 1, n: 4, requestCount: 1, inputCount: 0, createdAt: 1234, startedAt: 5678 })
  assert.equal((await finished(res)).outputs, '4')
  assert.deepEqual(JSON.parse(requests.at(-1).data), { model: 'mapped', prompt: '实发', n: 4, size: '1024x1024' })
  await until(() => rows().filter((r) => r.state === 'stored').length === 4)
  assert.equal(uploads.length, 1)
  const form = new FormData()
  form.append('model', 'front')
  form.append('_gatewayContext', JSON.stringify(context))
  for (const field of ['image[]', 'image[]', 'mask', 'markup']) form.append(field, new Blob([png]), 'pic.png')
  answer = { data: [{ b64_json: b64 }] }
  const edit = await submit('openai/images/edits', form)
  assert.equal((await finished(edit)).status, 'succeeded')
  assert.equal(JSON.parse(rows().find((r) => r.id === requestId(edit) && r.run).client).inputCount, 4)
  const upload = requests.at(-1)
  const fields = await new Response(upload.data, { headers: upload.headers }).formData()
  assert.equal(fields.has('_gatewayContext'), false)
  assert.equal(fields.getAll('image[]').length, 2)
  await until(() => rows().filter((r) => r.id === requestId(edit) && r.state === 'stored').length === 5)
  const tool = { id: 'tool-1', type: 'image_generation_call', result: large.toString('base64') }
  const events = [
    { type: 'response.image_generation_call.partial_image', partial_image_b64: tool.result },
    { type: 'response.output_item.done', item: tool },
    { type: 'response.completed', response: { output: [tool] } },
  ].map((e) => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join('')
  answer = (out) => {
    out.setHeader('Content-Type', 'text/event-stream')
    out.write(events.slice(0, 151))
    out.end(events.slice(151))
  }
  const agent = await submit('responses/responses', {
    _gatewayContext: { ...context, sourceMode: 'agent' },
    input: [{ role: 'user', content: [{ type: 'input_text', text: '提示' }] }],
    tools: [{ type: 'image_generation', model: 'front' }],
  })
  assert.equal(await agent.text(), events)
  assert.equal((await finished(agent)).outputs, '1')
  await until(() => uploads.some((data) => data.equals(large)))
  answer = { output: [{ type: 'message', content: [] }] }
  assert.equal((await finished(await submit('responses/responses', { _gatewayContext: { ...context, sourceMode: 'agent' } }))).status, 'succeeded')
  const part = { inlineData: { data: b64, mimeType: 'image/png' } }
  answer = { candidates: [{ content: { parts: [{ ...part, thought: true }, part] } }] }
  const google = await submit('google/models/front:generateContent', {
    contents: [{ role: 'user', parts: [{ text: '谷歌' }, part] }],
    generationConfig: { imageConfig: { imageSize: '2K', aspectRatio: '3:2' } },
  })
  assert.equal((await finished(google)).outputs, '1')
  assert.equal(rows().find((r) => r.id === requestId(google) && r.run).resolution, '2K')
  answer = { error: { code: 'moderation_blocked', message: 'private' } }
  const blocked = await submit('bytedance/images/generations', { image: ['data:image/png;base64,' + b64] })
  assert.equal((await finished(blocked)).status, 'failed')
  assert.equal(JSON.parse(requests.at(-1).data)._gatewayContext, undefined)
  answer = { data: [{ task_id: 'job1' }] }
  const job = await submit(image, {})
  assert.equal((await finished(job)).status, 'waiting_provider')
  const jobUrl = origin + '/api/channels/openai/tasks/job1'
  await login('bob')
  assert.equal((await fetch(jobUrl, { headers: { cookie } })).status, 404)
  await login('alice')
  answer = { data: { status: 'completed', result: { images: [{ url: 'https://127.0.0.1/private?signature=dummy' }] } } }
  await (await fetch(jobUrl, { headers: { cookie } })).text()
  await until(() => rows().some((r) => r.id === requestId(job) && r.status === 'succeeded'))
  await until(() => rows().some((r) => r.id === requestId(job) && r.state === 'failed'))
  answer = (out) => {
    out.setHeader('Content-Type', 'text/event-stream')
    out.write(': ping\n\n')
  }
  const cancelled = await submit(image, {}, true)
  await (await poll(cancelled.headers.get('x-gateway-task'))).text()
  await poll(cancelled.headers.get('x-gateway-task'), 'DELETE')
  assert.equal((await finished(cancelled)).status, 'cancelled')
  assert.doesNotMatch(readFileSync(fixture + '.rows', 'utf8'), /private|signature=|base64,|iVBOR/)
  offline = true
  await login('bob')
  writeFileSync(fixture + '.offline', '')
  answer = { data: [{ b64_json: b64 }] }
  const retry = await submit(image, { n: 2 })
  assert.deepEqual(await retry.json(), answer)
  await until(() => rows().some((r) => r.id === requestId(retry) && r.retry === '1'))
  await until(() => readdirSync(spool).some((f) => f.endsWith('.result')))
  child.kill()
  await once(child, 'exit')
  offline = false
  rmSync(fixture + '.offline')
  for (const name of readdirSync(spool).filter((f) => f.endsWith('.image'))) {
    const path = join(spool, name)
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path)), Next: null }))
  }
  await start()
  assert.equal((await finished(retry)).status, 'partial')
  await until(() => rows().some((r) => r.id === requestId(retry) && r.state === 'stored'))
  await until(() => readdirSync(spool).length === 0)
  assert.equal(uploads.length, 3)
  child.kill()
  await once(child, 'exit')
  await start(1024 * 1024)
  answer = { data: [{ b64_json: large.toString('base64') }] }
  const full = await submit(image, {})
  assert.deepEqual(await full.json(), answer)
  assert.equal((await finished(full)).status, 'succeeded')
  await until(() => rows().some((r) => r.id === requestId(full) && r.state === 'failed'))
  await until(() => readdirSync(spool).length === 0)
  if (process.argv.includes('--public-image')) {
    const url = 'https://www.w3.org/assets/logos/w3c-2025-transitional/w3c-72x48.png'
    const http = 'http://httpbin.org/image/png'
    const result = { type: 'image_generation_call', id: 'url-call', result: { url } }
    for (const [path, payload] of [
      [image, { data: [{ b64_json: '', url }] }],
      ['openai/images/edits', { data: [{ url: http }] }],
      ['bytedance/images/generations', { data: [{ url }] }],
      ['responses/responses', { output: [result] }],
      ['responses/responses', { output: [{ ...result, result: http }] }],
      ['google/models/front:generateContent', { candidates: [{ content: { parts: [
        { text: 'https://example.org/not-an-image' },
        { fileData: { mimeType: 'image/png', fileUri: url } },
      ] } }] }],
      ['google/models/front:streamGenerateContent', (out) => {
        out.setHeader('Content-Type', 'text/event-stream')
        const part = { file_data: { mime_type: 'image/png', file_uri: http } }
        out.end('data: ' + JSON.stringify({ candidates: [{ content: { parts: [part] } }] }) + '\n\n')
      }],
    ]) {
      answer = payload
      const remote = await submit(path, {})
      assert.equal((await finished(remote)).outputs, '1', path)
      await until(() => rows().some((r) => r.id === requestId(remote) && r.state === 'stored'))
    }
    assert.ok(uploads.some((data) => data.readUInt32BE(16) === 72 && data.readUInt32BE(20) === 48))
    answer = { data: [{ task_id: 'url-job' }] }
    const queued = await submit(image, {})
    assert.equal((await finished(queued)).status, 'waiting_provider')
    answer = { data: { status: 'completed', result: { images: [{ url }] } } }
    await (await fetch(origin + '/api/channels/openai/tasks/url-job', { headers: { cookie } })).text()
    await until(() => rows().some((r) => r.id === requestId(queued) && r.state === 'stored'))
    console.log('公网 HTTP、HTTPS 图片在 Images、Responses、Gemini、Seedream 和异步查询下均已归档')
  }
  console.log('请求记录、模型映射、多图、表单、Agent、流式大图、任务归属、取消、存储故障和重启补偿验证通过')
} finally {
  if (child?.exitCode === null) child.kill()
  directory.server.close()
  mock.closeAllConnections()
  mock.close()
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
}
