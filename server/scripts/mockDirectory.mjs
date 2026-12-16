import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:tls'

// 只处理测试用的短账号绑定和单条用户查询，使用临时自签证书验证 TLS 和域控切换。
export async function mockDirectory(dir) {
  const key = join(dir, 'ldap.key')
  const cert = join(dir, 'ldap.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' })
  const field = (tag, ...values) => {
    const bytes = Buffer.concat(values)
    return Buffer.concat([Buffer.from([tag, bytes.length]), bytes])
  }
  const str = (value) => field(4, Buffer.from(value))
  const binds = []
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => {
    let name
    let pending = Buffer.alloc(0)
    socket.on('error', () => socket.destroy())
    socket.on('data', (data) => {
      pending = Buffer.concat([pending, data])
      while (pending.length >= 2) {
        const size = pending[1] < 128 ? 0 : pending[1] & 127
        const start = 2 + size
        if (pending.length < start) return
        const end = start + (size ? pending.readUIntBE(2, size) : pending[1])
        if (pending.length < end) return
        const msg = pending.subarray(start, end)
        pending = pending.subarray(end)
        const id = msg.subarray(0, 2 + msg[1])
        const reply = (tag, ...fields) => socket.write(field(48, id, field(tag, ...fields)))
        const result = (tag, code) => reply(tag, Buffer.from([10, 1, code, 4, 0, 4, 0]))
        if (msg[id.length] === 0x60) {
          name = ['alice', 'bob', 'absent'].find((user) => msg.includes(str('PORTS\\' + user)))
          binds.push(name)
          result(0x61, name && msg.includes(field(128, Buffer.from('test-password'))) ? 0 : 49)
        } else if (msg[id.length] === 0x63) {
          if (name && name !== 'absent' && msg.includes(str('DC=ports,DC=com')) && msg.includes(str('sAMAccountName')) && msg.includes(str(name))) {
            reply(0x64, str('CN=' + name + ',DC=ports,DC=com'), field(48, field(48, str('sAMAccountName'), field(49, str(name)))))
          }
          result(0x65, 0)
        } else socket.end()
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, binds, env: {
    ActiveDirectory__Hosts: '127.0.0.2,127.0.0.1,127.0.0.1',
    ActiveDirectory__Port: String(server.address().port),
    ActiveDirectory__CaCertificate: cert,
    ActiveDirectory__StartTls: 'false',
    ActiveDirectory__SkipCertificateValidation: 'false',
  } }
}
