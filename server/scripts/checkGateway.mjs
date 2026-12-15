import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

// 所有渠道只连接本机模拟服务，测试配置与实际部署配置隔离。
const dir = mkdtempSync(join(tmpdir(), 'gateway-'))
const file = join(dir, 'fixture.json')
const requests = []
let stream
const mock = createServer(async (req, res) => {
  const body = await Array.fromAsync(req)
  requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(body) })
  if (req.url === '/images/generations') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end('<!doctype html><html>home</html>')
    return
  }
  if (req.url.includes('streamGenerateContent')) {
    stream = res
    res.setHeader('Content-Type', 'text/event-stream')
    res.write('data: first\n\n')
    return
  }
  res.setHeader('Set-Cookie', 'upstream=test')
  res.setHeader('X-Goog-Api-Key', 'private')
  if (req.url.includes('/tasks/')) res.writeHead(429, { 'Retry-After': '2' })
  res.end('result')
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')

const profiles = [
  { id: 'image', provider: 'openai', apiMode: 'images' },
  { id: 'text', provider: 'openai', apiMode: 'responses' },
  { id: 'google', provider: 'google', apiMode: 'images' },
  { id: 'ark', provider: 'bytedance', apiMode: 'images' },
].map((p) => ({
  ...p, name: p.id, model: 'front',
  upstream: {
    baseUrl: 'http://127.0.0.1:' + mock.address().port + '/v1/',
    apiKey: 'private',
    model: 'upstream-id',
  },
}))
const agent = { apiConfigMode: 'hybrid', textProfileId: 'text', imageProfileId: 'image' }
const save = () => writeFileSync(file, JSON.stringify({ profiles, agent }))
save()

const binary = resolve(import.meta.dirname, '../bin/Debug/net11.0/Playground.Server')
const child = spawn(binary, ['--urls', 'http://127.0.0.1:0'], {
  cwd: dir,
  env: { ...process.env, GatewayTestFixture: file },
  stdio: ['ignore', 'pipe', 'inherit'],
})
try {
  const lines = createInterface({ input: child.stdout })
  let origin
  for await (const line of lines) {
    origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    if (origin) break
  }
  assert.ok(origin, '后端未启动')
  const config = origin + '/api/gateway/config'
  const base = origin + '/api/channels/'
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer client', 'x-goog-api-key': 'client', Cookie: 'user=test' }
  const post = (path, body) => fetch(base + path, { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) })
  const response = await fetch(config)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const preset = await response.json()
  assert.deepEqual(preset.agent, agent)
  assert.equal(preset.profiles.length, 4)
  assert.doesNotMatch(JSON.stringify(preset), /upstream|private|127\.0\.0\.1/)
  for (const p of preset.profiles) {
    const result = await fetch(origin + p.baseUrl + 'models?pageSize=1000', { headers })
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('set-cookie'), null)
    assert.equal(result.headers.get('x-goog-api-key'), null)
    const req = requests.at(-1)
    assert.equal(req.url, '/v1/models?pageSize=1000')
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers.authorization, p.provider === 'google' ? undefined : 'Bearer private')
    assert.equal(req.headers['x-goog-api-key'], p.provider === 'google' ? 'private' : undefined)
  }

  profiles[2].upstream.auth = 'bearer'
  profiles[3].upstream.auth = 'googleApiKey'
  save()
  const sse = await post('google/models/front:streamGenerateContent?alt=sse', '{}')
  const reader = sse.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n')
  assert.equal(requests.at(-1).url, '/v1/models/upstream-id:streamGenerateContent?alt=sse')
  assert.equal(requests.at(-1).headers.authorization, 'Bearer private')
  assert.equal(requests.at(-1).headers['x-goog-api-key'], undefined)
  stream.end('data: last\n\n')
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: last\n\n')
  assert.equal((await reader.read()).done, true)

  const body = ' { "prompt":"中文 front", "model":"front", "svg":{"model":"svg"}, "n":1.00 } '
  await post('ark/images/generations', body)
  assert.equal(requests.at(-1).headers['x-goog-api-key'], 'private')
  assert.equal(requests.at(-1).headers.authorization, undefined)
  assert.equal(requests.at(-1).body.toString(), body.replace('"front"', '"upstream-id"'))
  const tools = [{ type: 'image_generation', model: 'front', svg: { model: 'svg' } }, { type: 'function', model: 'front' }]
  await post('text/responses', JSON.stringify({ tools, input: [{ model: 'front' }], model: 'front' }))
  assert.deepEqual(JSON.parse(requests.at(-1).body), {
    tools: [{ type: 'image_generation', model: 'upstream-id', svg: { model: 'svg' } }, tools[1]],
    input: [{ model: 'front' }], model: 'upstream-id',
  })
  const unknown = '{ "model": "other" }'
  await post('image/images/generations', unknown)
  assert.equal(requests.at(-1).body.toString(), unknown)

  const form = new FormData()
  form.append('model', 'front')
  form.append('svg[model]', 'front')
  for (const name of ['a', 'b']) form.append('image[]', new Blob([name], { type: 'image/png' }), name + '.png')
  form.append('mask', new Blob(['mask']), 'mask.png')
  await fetch(base + 'image/images/edits', { method: 'POST', body: form })
  const upload = requests.at(-1)
  const parsed = await new Response(upload.body, { headers: upload.headers }).formData()
  assert.equal(parsed.get('model'), 'upstream-id')
  assert.equal(parsed.get('svg[model]'), 'upstream-id')
  assert.deepEqual(await Promise.all(parsed.getAll('image[]').map((file) => file.text())), ['a', 'b'])
  assert.equal(await parsed.get('mask').text(), 'mask')

  const error = await fetch(base + 'image/tasks/task-1')
  assert.equal(error.status, 429)
  assert.equal(error.headers.get('retry-after'), '2')
  assert.equal(await error.text(), 'result')
  delete profiles[0].upstream.model
  save()
  await post('image/images/generations', body)
  assert.equal(requests.at(-1).body.toString(), body)
  profiles[0].upstream.baseUrl = new URL(profiles[0].upstream.baseUrl).origin
  save()
  const html = await post('image/images/generations', body)
  assert.equal(html.status, 502)
  assert.match(await html.text(), /BaseUrl/)
  const count = requests.length
  assert.equal((await post('image/responses', '{}')).status, 404)
  assert.equal((await post('ark/images/generations', '{')).status, 400)
  assert.equal((await fetch(base + 'image/models', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
  delete profiles[0].upstream.apiKey
  profiles[1].upstream.apiKey = 'invalid\nkey'
  save()
  assert.equal((await fetch(base + 'image/models')).status, 503)
  assert.equal((await fetch(base + 'text/models')).status, 503)
  profiles[0].enabled = false
  save()
  const updated = await (await fetch(config)).json()
  assert.equal(updated.profiles.length, 3)
  assert.equal(updated.agent, undefined)
  assert.equal((await fetch(base + 'image/models')).status, 404)
  profiles[2].upstream.auth = 'unknown'
  save()
  assert.equal((await fetch(config)).status, 503)
  assert.equal(requests.length, count)
  console.log('网关配置、热更新、鉴权、模型映射、表单、SSE 和错误处理验证通过')
} finally {
  child.kill()
  mock.closeAllConnections()
  mock.close()
  rmSync(dir, { recursive: true, force: true })
}
