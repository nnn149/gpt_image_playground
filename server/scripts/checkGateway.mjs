import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { mockDirectory } from './mockDirectory.mjs'

// 所有渠道只连接本机模拟服务，测试配置与实际部署配置隔离。
const dir = mkdtempSync(join(tmpdir(), 'gateway-'))
const file = join(dir, 'fixture.json')
const requests = []
let stream
const mock = createServer(async (req, res) => {
  const body = await Array.fromAsync(req)
  requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(body) })
  if (req.url.endsWith('?slow')) {
    setTimeout(() => res.end('slow result'), 65000).unref()
    return
  }
  if (req.url.endsWith('?large')) {
    res.end(Buffer.alloc(6 * 1024 * 1024, 97))
    return
  }
  if (req.url.endsWith('?error')) {
    res.writeHead(429, { 'Retry-After': '2', 'X-Gateway-State': 'pending' })
    res.end('busy')
    return
  }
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
const employees = { alice: 'A', bob: 'A', absent: 'A' }
const save = () => writeFileSync(file, JSON.stringify({ profiles, agent, employees }))
save()

const binary = resolve(import.meta.dirname, '../bin/Debug/net11.0/Playground.Server')
const directory = await mockDirectory(dir)
const child = spawn(binary, ['--urls', 'http://127.0.0.1:0'], {
  cwd: dir,
  env: { ...process.env, ...directory.env, GatewayTestFixture: file, ApiRecording__Enabled: 'false' },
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
  const session = origin + '/api/auth/session'
  const login = (userName, password = 'test-password') => globalThis.fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userName, password }),
  })
  assert.equal((await globalThis.fetch(session)).status, 401)
  assert.equal((await globalThis.fetch(config)).status, 401)
  assert.equal((await globalThis.fetch(base + 'image/models')).status, 401)
  assert.equal((await globalThis.fetch(origin + '/api/gateway/tasks')).status, 401)
  assert.equal((await login('alice', '')).status, 401)
  assert.equal((await login('alice*')).status, 401)
  // 员工不存在、状态不符或视图不可用时，不能将凭据提交给域控。
  for (const status of [undefined, null, 'D', 'a']) {
    employees.alice = status
    save()
    const denied = await login('alice')
    assert.equal(denied.status, 401)
    assert.equal(await denied.text(), status === undefined ? 'accountNotFound' : 'accountInactive')
    assert.equal(denied.headers.get('set-cookie'), null)
  }
  writeFileSync(file, '{}')
  const unavailable = await login('alice')
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.headers.get('set-cookie'), null)
  assert.deepEqual(directory.binds, [])
  employees.alice = 'A'
  save()
  assert.equal((await login('alice', 'wrong')).status, 401)
  assert.deepEqual(directory.binds, ['alice'])
  assert.equal((await login('absent')).status, 401)
  assert.deepEqual(directory.binds, ['alice', 'absent'])
  const signedIn = await login('PORTS\\alice')
  assert.equal(signedIn.status, 200)
  assert.equal(await signedIn.text(), 'alice')
  const cookie = signedIn.headers.get('set-cookie')
  assert.match(cookie, /httponly/i)
  assert.match(cookie, /samesite=strict/i)
  const fetch = (url, init) => globalThis.fetch(url, { ...init, headers: { ...init?.headers, Cookie: cookie.split(';')[0] } })
  const active = await fetch(session)
  assert.equal(await active.text(), 'alice')
  const binding = active.headers.get('X-Gateway-Binding')
  assert.ok(binding)
  assert.equal((await fetch(origin + '/api/sync/status')).status, 401)
  assert.equal((await fetch(origin + '/api/sync/status', { headers: { 'X-Gateway-Binding': 'stale' } })).status, 401)
  const headers = { 'X-Gateway-Binding': binding, 'Content-Type': 'application/json', Authorization: 'Bearer client', 'x-goog-api-key': 'client', Cookie: 'user=test' }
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
    assert.equal(req.headers['x-gateway-binding'], undefined)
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

  const submit = async (path, body = '{}') => {
    const response = await fetch(base + path, {
      method: 'POST', body, headers: { ...(body instanceof FormData ? {} : headers), 'X-Gateway-Async': '1' },
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, 202)
    const id = response.headers.get('x-gateway-task')
    assert.match(id, /^[a-f0-9]{32}$/)
    return id
  }
  const poll = (id, method = 'GET') => fetch(origin + '/api/gateway/tasks', {
    method, headers: { 'X-Gateway-Task': id }, signal: AbortSignal.timeout(25000),
  })
  if (process.argv.includes('--slow')) {
    const start = Date.now()
    const idle = await submit('text/responses')
    const id = await submit('text/responses?slow')
    let pending = 0
    for (;;) {
      const response = await poll(id)
      if (response.headers.get('x-gateway-state') !== 'pending') {
        assert.equal(await response.text(), 'slow result')
        break
      }
      assert.equal(response.status, 202)
      pending++
    }
    assert.ok(pending >= 3)
    console.log('慢请求通过，耗时', Date.now() - start, 'ms，等待轮次', pending)
    await new Promise((resolve) => setTimeout(resolve, 122000 - (Date.now() - start)))
    assert.equal((await poll(idle)).status, 404)
    console.log('闲置任务已清理')
  }
  const edit = await submit('image/images/edits', form)
  const bob = await login('bob@ports.com')
  assert.equal(bob.status, 200)
  for (const method of ['GET', 'DELETE']) {
    const denied = await globalThis.fetch(origin + '/api/gateway/tasks', {
      method, headers: { 'X-Gateway-Task': edit, Cookie: bob.headers.get('set-cookie').split(';')[0] },
    })
    assert.equal(denied.status, 404)
  }
  const edited = await poll(edit)
  assert.equal(await edited.text(), 'result')
  assert.equal(edited.headers.get('set-cookie'), null)
  assert.equal(edited.headers.get('x-goog-api-key'), null)
  assert.equal(edited.headers.get('cache-control'), 'no-store')
  const uploadTask = requests.at(-1)
  assert.equal(uploadTask.headers['x-gateway-async'], undefined)
  const editedForm = await new Response(uploadTask.body, { headers: uploadTask.headers }).formData()
  assert.equal(editedForm.get('model'), 'upstream-id')
  assert.equal(await editedForm.get('mask').text(), 'mask')
  assert.equal((await poll(edit)).status, 404)

  const failed = await poll(await submit('text/responses?error'))
  assert.equal(failed.status, 429)
  assert.equal(failed.headers.get('retry-after'), '2')
  assert.equal(failed.headers.get('x-gateway-state'), 'done')
  assert.equal(await failed.text(), 'busy')

  const large = await submit('image/images/generations?large', body)
  const chunks = []
  for (;;) {
    const part = await poll(large)
    chunks.push(Buffer.from(await part.arrayBuffer()))
    if (part.headers.get('x-gateway-state') === 'done') break
    assert.equal(part.headers.get('x-gateway-state'), 'more')
  }
  assert.ok(chunks.length > 1)
  assert.ok(Buffer.concat(chunks).equals(Buffer.alloc(6 * 1024 * 1024, 97)))
  assert.equal(requests.at(-1).body.toString(), body.replace('"front"', '"upstream-id"'))

  const streamPath = 'google/models/front:streamGenerateContent?alt=sse'
  const streaming = await submit(streamPath)
  const first = await poll(streaming)
  assert.equal(first.headers.get('x-gateway-state'), 'more')
  assert.equal(await first.text(), 'data: first\n\n')
  stream.end('data: last\n\n')
  const last = await poll(streaming)
  assert.equal(last.headers.get('x-gateway-state'), 'done')
  assert.equal(await last.text(), 'data: last\n\n')

  const cancelled = await submit(streamPath)
  await (await poll(cancelled)).text()
  const closed = once(stream, 'close', { signal: AbortSignal.timeout(5000) })
  assert.equal((await poll(cancelled, 'DELETE')).status, 204)
  await closed
  assert.equal((await poll(cancelled)).status, 404)

  const badRequest = await fetch(base + 'ark/images/generations', {
    method: 'POST', headers: { ...headers, 'X-Gateway-Async': '1' }, body: '{',
  })
  assert.equal(badRequest.status, 400)
  const jobs = await Promise.all(Array.from({ length: 16 }, () => submit('text/responses')))
  const busy = await fetch(base + 'text/responses', {
    method: 'POST', headers: { ...headers, 'X-Gateway-Async': '1' }, body: '{}',
  })
  assert.equal(busy.status, 429)
  for (const id of jobs) assert.equal(await (await poll(id)).text(), 'result')
  assert.equal(await (await poll(await submit('text/responses'))).text(), 'result')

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
  const logout = origin + '/api/auth/logout'
  assert.equal((await fetch(logout, { method: 'POST' })).status, 403)
  assert.equal((await fetch(logout, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
  assert.equal((await fetch(session)).status, 200)
  assert.equal((await fetch(logout, { method: 'POST', headers: { 'Content-Type': 'application/json' } })).status, 204)
  assert.equal((await fetch(session)).status, 401)
  assert.equal((await fetch(config)).status, 401)
  console.log('员工状态预检、域登录、会话撤销、任务隔离、网关配置、热更新、鉴权、模型映射、表单、SSE、异步任务、并发限制和错误处理验证通过')
} finally {
  child.kill()
  directory.server.close()
  mock.closeAllConnections()
  mock.close()
  rmSync(dir, { recursive: true, force: true })
}
