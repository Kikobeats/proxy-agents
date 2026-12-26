'use strict'

const { default: got } = require('got')
const { default: test } = require('ava')
const { readFileSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { once } = require('node:events')
const { mock } = require('node:test')
const https = require('node:https')
const http = require('node:http')
const dns = require('node:dns')
const net = require('node:net')
const tls = require('node:tls')

const { toBrowserCase } = require('../src/browser-headers')
const { basicAuth } = require('../src/proxy-url')
const { HttpTunnelAgent } = require('../src/tunnel')
const createAgents = require('../src')
const selfSigned = require('./helpers/self-signed')

const getAgents = proxyUrl => createAgents(new URL(proxyUrl))

const CREDENTIALS = 'user%40mail:p%3Ass'
const BASIC_AUTH = `Basic ${Buffer.from('user@mail:p:ss').toString('base64')}`
const CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

tls.setDefaultCACertificates([
  ...tls.getCACertificates('default'),
  selfSigned.cert
])

const listen = async (t, server, host = '127.0.0.1') => {
  server.listen(0, host)
  await once(server, 'listening')
  t.teardown(() => server.close())
  return server.address().port
}

const runServer = async (t, handler) => {
  const server = http.createServer((req, res) => handler({ req, res }))
  return { url: `http://127.0.0.1:${await listen(t, server)}` }
}

const pipeBoth = (one, other) => {
  one.on('error', () => other.destroy())
  other.on('error', () => one.destroy())
  one.pipe(other).pipe(one)
}

const serveRaw =
  (received, { status = '200 OK' } = {}) =>
    socket => {
      socket.on('error', () => {})
      socket.once('data', data => {
        const text = data.toString()
        received.push(text)
        if (!text.startsWith('CONNECT')) {
          return socket.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok')
        }
        if (status !== '200 OK') return socket.end(`HTTP/1.1 ${status}\r\n\r\n`)
        const upstream = net.connect(
          text.split(' ')[1].split(':')[1],
          '127.0.0.1',
          () => {
            socket.write('HTTP/1.1 200 OK\r\n\r\n')
            pipeBoth(socket, upstream)
          }
        )
        upstream.on('error', () => socket.destroy())
      })
    }

const runProxy = async (
  t,
  protocol,
  { credentials = `${CREDENTIALS}@`, ...options } = {}
) => {
  const received = []
  const handler = serveRaw(received, options)
  const server =
    protocol === 'https'
      ? tls.createServer(selfSigned, handler)
      : net.createServer(handler)
  return {
    received,
    url: `${protocol}://${credentials}127.0.0.1:${await listen(t, server)}`
  }
}

const runSecureSite = async t => {
  const received = []
  const port = await listen(t, tls.createServer(selfSigned, serveRaw(received)))
  return {
    received,
    host: `127.0.0.1:${port}`,
    url: `https://127.0.0.1:${port}/path?q=1`
  }
}

const through = (proxy, url, options) =>
  got(url, {
    agent: getAgents(proxy.url),
    headers: { 'user-agent': CHROME },
    retry: { limit: 0 },
    ...options
  })

const lines = text => text.split('\r\n')

const sendRaw = async (
  t,
  prepare,
  { protocol = 'http', configure = () => {} } = {}
) => {
  const proxy = await runProxy(t, protocol)
  const agent = getAgents(proxy.url).http
  configure(agent)
  const request = http.request('http://example.com/', { agent, method: 'POST' })
  request.on('error', () => {})
  t.teardown(() => request.destroy())
  prepare(request)
  while (!proxy.received.length) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return lines(proxy.received[0])
}

for (const target of ['http', 'https']) {
  test(`the proxy of an ${target} request is named by the lookup of the request`, async t => {
    const proxy = await runProxy(t, 'http')
    const { url } =
      target === 'https'
        ? await runSecureSite(t)
        : { url: 'http://example.com/' }
    const named = proxy.url.replace('127.0.0.1', 'proxy.test')
    const dnsLookup = (hostname, options, callback) =>
      dns.lookup('127.0.0.1', options, callback)
    t.is((await through({ url: named }, url, { dnsLookup })).body, 'ok')
  })
}

const runSilentProxy = async t => {
  const connections = []
  const port = await listen(
    t,
    net.createServer(socket => {
      socket.on('error', () => {})
      socket.resume()
      connections.push(once(socket, 'close'))
      t.teardown(() => socket.destroy())
    })
  )
  return { connections, url: new URL(`http://127.0.0.1:${port}`) }
}

test('a proxy that never answers CONNECT fails the request and is hung up on', async t => {
  const { connections, url } = await runSilentProxy(t)
  const agent = createAgents(url, { connectTimeout: 200 })
  const error = await t.throwsAsync(
    got('https://example.com/', { agent, retry: { limit: 0 } })
  )
  t.is(error.code, 'ETIMEDOUT')
  t.regex(error.message, /The proxy did not answer CONNECT in 200ms/)
  await connections[0]
})

test('a request past its own timeout fails then, and the proxy is hung up on', async t => {
  const { connections, url } = await runSilentProxy(t)
  const agent = createAgents(url)
  const error = await t.throwsAsync(
    got('https://example.com/', {
      agent,
      retry: { limit: 0 },
      timeout: { request: 100 }
    })
  )
  t.is(error.name, 'TimeoutError')
  t.regex(error.message, /Timeout awaiting 'request' for 100ms/)
  await connections[0]
})

test('an aborted request hangs up on a proxy that has not answered CONNECT', async t => {
  const { connections, url } = await runSilentProxy(t)
  const controller = new AbortController()
  const pending = got('https://example.com/', {
    agent: createAgents(url),
    retry: { limit: 0 },
    signal: controller.signal
  })
  setTimeout(() => controller.abort(), 100)
  await t.throwsAsync(pending, { name: 'AbortError' })
  await connections[0]
})

test('a destroyed request hangs up on a proxy that has not answered CONNECT', async t => {
  const { connections, url } = await runSilentProxy(t)
  const request = https.request('https://example.com/', {
    agent: createAgents(url).https
  })
  setTimeout(() => request.destroy(), 100)
  const [error] = await once(request, 'error')
  t.is(error.code, 'ECONNRESET')
  await connections[0]
})

test.serial('an open tunnel outlives the time allowed to open it', async t => {
  mock.timers.enable({ apis: ['setTimeout'] })
  t.teardown(() => mock.timers.reset())
  const proxy = await runProxy(t, 'https')
  let reached
  const arrival = new Promise(resolve => (reached = resolve))
  const site = await runServer(t, ({ res }) => reached(res))
  const request = http.request(`http://127.0.0.1:${new URL(site.url).port}/`, {
    agent: getAgents(proxy.url).http
  })
  request.end()
  const answered = once(request, 'response')
  const response = await arrival
  mock.timers.tick(60_000)
  response.end('late')
  const [received] = await answered
  t.is(Buffer.concat(await received.toArray()).toString(), 'late')
})

test.serial('a proxy is given 30 seconds to answer CONNECT', async t => {
  const { url } = await runSilentProxy(t)
  mock.timers.enable({ apis: ['setTimeout'] })
  t.teardown(() => mock.timers.reset())
  const request = https.request('https://example.com/', {
    agent: createAgents(url).https
  })
  const failures = []
  request.on('error', error => failures.push(error.code))
  const failed = once(request, 'error')
  mock.timers.tick(29_999)
  t.deepEqual(failures, [])
  mock.timers.tick(1)
  await failed
  t.deepEqual(failures, ['ETIMEDOUT'])
})

const pendingTimers = () =>
  process.getActiveResourcesInfo().filter(resource => resource === 'Timeout')
    .length

test.serial('an open tunnel leaves no timer behind', async t => {
  const proxy = await runProxy(t, 'http')
  const site = await runSecureSite(t)
  const before = pendingTimers()
  t.is((await through(proxy, site.url)).body, 'ok')
  t.is(pendingTimers(), before)
})

test.serial('a tunnel the proxy drops leaves no timer behind', async t => {
  const port = await listen(
    t,
    net.createServer(socket => socket.destroy())
  )
  const before = pendingTimers()
  await t.throwsAsync(
    through({ url: `http://127.0.0.1:${port}` }, 'https://example.com/'),
    {
      message: /socket hang up|ECONNRESET/
    }
  )
  t.is(pendingTimers(), before)
})

test('destroying a request over an open tunnel closes the tunnel', async t => {
  const proxy = await runProxy(t, 'http')
  let closed
  const port = await listen(
    t,
    tls.createServer(selfSigned, socket => {
      closed = once(socket, 'close')
      socket.on('error', () => {})
      socket.once('data', () =>
        socket.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n')
      )
      t.teardown(() => socket.destroy())
    })
  )
  const request = https.request(`https://127.0.0.1:${port}/`, {
    agent: getAgents(proxy.url).https
  })
  request.end()
  await once(request, 'response')
  request.destroy()
  await closed
  t.true(request.destroyed)
})

test('building the agents of an https proxy does not dial it', async t => {
  let connections = 0
  const port = await listen(
    t,
    net.createServer(socket => {
      connections++
      socket.destroy()
    })
  )
  await getAgents(`https://localhost:${port}`)
  await new Promise(resolve => setTimeout(resolve, 100))
  t.is(connections, 0)
})

test('an http request is forwarded with its full url and the credentials of the proxy', async t => {
  const proxy = await runProxy(t, 'http')
  const { body } = await through(proxy, 'http://example.com/path?q=1')
  t.is(body, 'ok')
  const [requestLine, ...headers] = lines(proxy.received[0])
  t.is(requestLine, 'GET http://example.com/path?q=1 HTTP/1.1')
  t.true(headers.includes(`Proxy-Authorization: ${BASIC_AUTH}`))
})

for (const protocol of ['http', 'https']) {
  test(`an https request is tunnelled through an ${protocol} proxy`, async t => {
    const [proxy, site] = [await runProxy(t, protocol), await runSecureSite(t)]
    const { body } = await through(proxy, site.url)
    t.is(body, 'ok')
    const [connectLine, ...headers] = lines(proxy.received[0])
    t.is(connectLine, `CONNECT ${site.host} HTTP/1.1`)
    t.true(headers.includes(`proxy-authorization: ${BASIC_AUTH}`))
    t.true(headers.includes(`authorization: ${BASIC_AUTH}`))
    t.true(headers.includes(`host: ${site.host}`))
    t.true(headers.includes('Connection: close'))
    t.is(lines(site.received[0])[0], 'GET /path?q=1 HTTP/1.1')
    t.false(site.received[0].includes(BASIC_AUTH))
  })
}

test('an http request through an https proxy is tunnelled', async t => {
  const proxy = await runProxy(t, 'https')
  const site = await runServer(t, ({ res }) => res.end('site'))
  const { body } = await through(
    proxy,
    `http://127.0.0.1:${new URL(site.url).port}/`
  )
  t.is(body, 'site')
  t.true(proxy.received[0].startsWith('CONNECT 127.0.0.1:'))
})

test('the site receives the header names and order of the browser', async t => {
  const [proxy, site] = [await runProxy(t, 'http'), await runSecureSite(t)]
  await through(proxy, site.url, {
    decompress: false,
    headers: {
      'accept-language': 'es',
      'x-Custom-id': '1',
      'user-agent': CHROME,
      'sec-fetch-mode': 'navigate',
      'upgrade-insecure-requests': '1'
    }
  })
  const names = lines(site.received[0])
    .slice(1)
    .filter(Boolean)
    .map(line => line.split(':')[0])
  t.deepEqual(names, [
    'Host',
    'Connection',
    'Upgrade-Insecure-Requests',
    'User-Agent',
    'Sec-Fetch-Mode',
    'Accept-Language',
    'x-custom-id'
  ])
})

test('a body arrives whole with its length', async t => {
  const proxy = await runProxy(t, 'https')
  const site = await runServer(t, async ({ req, res }) => {
    const chunks = await req.toArray()
    res.end(`${req.headers['content-length']} ${Buffer.concat(chunks)}`)
  })
  const { body } = await through(
    proxy,
    `http://127.0.0.1:${new URL(site.url).port}/`,
    {
      method: 'POST',
      body: 'hello'
    }
  )
  t.is(body, '5 hello')
  t.is(proxy.received.length, 1)
})

test('a proxy that refuses the tunnel fails with its answer', async t => {
  const proxy = await runProxy(t, 'http', {
    status: '407 Proxy Authentication Required'
  })
  const error = await t.throwsAsync(through(proxy, 'https://example.com/'))
  t.regex(
    error.message,
    /The proxy responded with 407 Proxy Authentication Required/
  )
})

test('an https proxy is dialed whatever name its certificate carries', async t => {
  const proxy = await runProxy(t, 'https', { status: '502 Bad Gateway' })
  const error = await t.throwsAsync(through(proxy, 'http://example.com/'))
  t.regex(error.message, /The proxy responded with 502 Bad Gateway/)
})

test('a refused tunnel closes its connection to the proxy', async t => {
  let closed
  const port = await listen(
    t,
    net.createServer({ allowHalfOpen: true }, socket => {
      closed = once(socket, 'end')
      socket.once('data', () =>
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      )
      t.teardown(() => socket.destroy())
    })
  )
  await t.throwsAsync(
    through({ url: `http://127.0.0.1:${port}` }, 'https://example.com/')
  )
  await t.notThrowsAsync(closed)
})

test('a proxy that is down fails the request', async t => {
  const error = await t.throwsAsync(
    through({ url: 'http://127.0.0.1:1' }, 'https://example.com/')
  )
  t.is(error.code, 'ECONNREFUSED')
})

test('every request opens its own connection to the proxy', async t => {
  const proxy = await runProxy(t, 'http')
  const agent = getAgents(proxy.url)
  const ask = () => got('http://example.com/', { agent, retry: { limit: 0 } })
  await ask()
  await ask()
  t.is(proxy.received.length, 2)
})

for (const protocol of ['http', 'https']) {
  test(`an ${protocol} proxy without credentials gets none on a tunnel`, async t => {
    const proxy = await runProxy(t, protocol, { credentials: '' })
    const site = await runSecureSite(t)
    t.is((await through(proxy, site.url)).body, 'ok')
    t.notRegex(JSON.stringify(proxy.received), /authorization/i)
  })
}

test('an https proxy that offers HTTP/2 is tunnelled over HTTP/1.1', async t => {
  const protocols = []
  const connectLines = []
  const server = tls.createServer(
    { ...selfSigned, ALPNProtocols: ['h2', 'http/1.1'] },
    socket => {
      protocols.push(socket.alpnProtocol)
      serveRaw(connectLines)(socket)
    }
  )
  const proxy = { url: `https://127.0.0.1:${await listen(t, server)}` }
  const site = await runSecureSite(t)
  t.is((await through(proxy, site.url)).body, 'ok')
  t.deepEqual(protocols, [false])
  t.is(lines(connectLines[0])[0], `CONNECT ${site.host} HTTP/1.1`)
})

test('a forwarded request to a proxy without credentials gets none', async t => {
  const proxy = await runProxy(t, 'http', { credentials: '' })
  await through(proxy, 'http://example.com/')
  t.notRegex(proxy.received[0], /authorization/i)
})

test('a username or a password on its own is still sent', t => {
  t.is(
    basicAuth(new URL('http://user@proxy')),
    `Basic ${Buffer.from('user:').toString('base64')}`
  )
  t.is(
    basicAuth(new URL('http://:pass@proxy')),
    `Basic ${Buffer.from(':pass').toString('base64')}`
  )
  t.is(basicAuth(new URL('http://proxy')), undefined)
})

for (const protocol of ['socks5://127.0.0.1', 'socks5://127.0.0.1:1080']) {
  test(`${protocol} is refused before any request`, t => {
    t.throws(() => getAgents(protocol), {
      message: 'Unexpected protocol: socks5:'
    })
  })
}

test('credentials that do not decode fail before any request', t => {
  t.throws(() => getAgents('http://user:%zz@127.0.0.1:1'), { name: 'URIError' })
})

test('bytes after the answer to CONNECT fail the tunnel', async t => {
  const proxy = await runProxy(t, 'http', { status: '200 OK\r\n\r\nextra' })
  const error = await t.throwsAsync(through(proxy, 'https://example.com/'))
  t.regex(error.message, /The proxy responded with 200 OK: extra/)
})

test('an IPv6 target is named between brackets', async t => {
  const proxy = await runProxy(t, 'http', { status: '502 Bad Gateway' })
  await t.throwsAsync(through(proxy, 'https://[2001:db8::1]/x'))
  await through(proxy, 'http://[2001:db8::1]:81/x')
  t.is(lines(proxy.received[0])[0], 'CONNECT [2001:db8::1]:443 HTTP/1.1')
  t.is(lines(proxy.received[1])[0], 'GET http://[2001:db8::1]:81/x HTTP/1.1')
})

test('a connection header of the caller is kept', async t => {
  const headers = await sendRaw(t, request => {
    request.setHeader('connection', 'upgrade')
    request.end()
  })
  t.deepEqual(
    headers.filter(line => line.startsWith('Connection:')),
    ['Connection: upgrade']
  )
})

test('a request whose agent keeps no socket asks to close the connection', async t => {
  const headers = await sendRaw(t, request => request.end())
  t.true(headers.includes('Connection: close'))
})

test('a request whose agent keeps sockets asks to keep the connection', async t => {
  const headers = await sendRaw(t, request => request.end(), {
    configure: agent => (agent.maxSockets = 1)
  })
  t.true(headers.includes('Connection: keep-alive'))
})

const bodyHeadersOf = headers =>
  headers.filter(line => /^(content-length|transfer-encoding):/i.test(line))

for (const [name, prepare, expected] of [
  [
    'a declared length is sent once',
    request => {
      request.setHeader('content-length', 2)
      request.end('ab')
    },
    ['Content-Length: 2']
  ],
  [
    'a declared encoding adds no length',
    request => {
      request.setHeader('transfer-encoding', 'chunked')
      request.end('ab')
    },
    ['Transfer-Encoding: chunked']
  ],
  [
    'a body of unknown length is chunked',
    request => request.write('ab'),
    ['Transfer-Encoding: chunked']
  ],
  [
    'a trailer makes the body chunked',
    request => {
      request.setHeader('trailer', 'x-checksum')
      request.end('ab')
    },
    ['Transfer-Encoding: chunked']
  ],
  [
    'a removed length makes the body chunked',
    request => {
      request.removeHeader('content-length')
      request.end('ab')
    },
    ['Transfer-Encoding: chunked']
  ],
  [
    'a removed encoding sends no body header',
    request => {
      request.removeHeader('transfer-encoding')
      request.write('ab')
    },
    []
  ]
]) {
  test(name, async t => {
    t.deepEqual(bodyHeadersOf(await sendRaw(t, prepare)), expected)
  })
}

test('a header name with an empty word between its dashes is still sent', async t => {
  const proxy = await runProxy(t, 'http')
  const headers = { 'a--b': '1', 'trailing-': '2' }
  await through(proxy, 'http://example.com/', { headers })
  t.true(lines(proxy.received[0]).includes('A--B: 1'))
  t.true(lines(proxy.received[0]).includes('Trailing-: 2'))
})

test('every header name browsers send keeps the casing they use', t => {
  const orders = JSON.parse(
    readFileSync(
      join(
        dirname(require.resolve('header-generator')),
        'data_files/headers-order.json'
      )
    )
  )
  const names = Object.values(orders).flatMap(order =>
    order.slice(0, order.indexOf(':method'))
  )
  for (const name of [...names, 'DNT', 'x-custom-id']) {
    t.is(toBrowserCase(name.toLowerCase()), name)
  }
})

test('the client hints of chrome keep their place in its order', async t => {
  const proxy = await runProxy(t, 'http')
  await through(proxy, 'http://example.com/', {
    headers: { 'sec-ch-ua': 'c', 'user-agent': CHROME }
  })
  const names = lines(proxy.received[0]).map(line => line.split(':')[0])
  t.true(names.indexOf('sec-ch-ua') < names.indexOf('User-Agent'))
})

const runRecorder = async (t, host = '127.0.0.1') => {
  const chunks = []
  const server = net.createServer(socket => {
    socket.on('error', () => {})
    t.teardown(() => socket.destroy())
    socket.on('data', data => {
      chunks.push(data.toString())
      socket.write('HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n')
    })
  })
  const port = await listen(t, server, host)
  const name = host.includes(':') ? `[${host}]` : host
  return {
    text: () => chunks.join(''),
    url: `http://${CREDENTIALS}@${name}:${port}`
  }
}

const forward = async (
  t,
  options,
  { send = request => request.end(), url = 'http://example.com/a' } = {}
) => {
  const proxy = await runRecorder(t)
  const request = http.request(url, {
    agent: getAgents(proxy.url).http,
    ...options
  })
  send(request)
  const [response] = await once(request, 'response')
  response.resume()
  return lines(proxy.text())
}

test('a request that expects to continue is forwarded once, with browser headers', async t => {
  const sent = await forward(
    t,
    {
      method: 'POST',
      headers: { expect: '100-continue', 'accept-language': 'es' }
    },
    { send: request => request.end('ab') }
  )
  t.is(sent[0], 'POST http://example.com/a HTTP/1.1')
  t.is(sent.filter(line => line.startsWith('POST ')).length, 1)
  t.true(sent.includes('Expect: 100-continue'))
  t.true(sent.includes('Accept-Language: es'))
  t.true(sent.includes(`Proxy-Authorization: ${BASIC_AUTH}`))
})

test('headers given as an array are forwarded with browser names', async t => {
  const headers = [
    'host',
    'example.com',
    'x-a',
    '1',
    'x-a',
    '2',
    'proxy-authorization',
    'Basic bm9wZQ=='
  ]
  const sent = await forward(t, { headers })
  t.is(sent[0], 'GET http://example.com/a HTTP/1.1')
  t.true(sent.includes('Host: example.com'))
  t.deepEqual(
    sent.filter(line => line.startsWith('Proxy-Authorization:')),
    [`Proxy-Authorization: ${BASIC_AUTH}`]
  )
  t.deepEqual(
    sent.filter(line => line.startsWith('x-a')),
    ['x-a: 1', 'x-a: 2']
  )
})

for (const [name, path, expected] of [
  [
    'dot segments reach the proxy as written',
    '/a/../b',
    'http://example.com/a/../b'
  ],
  [
    'a path without a slash cannot name another host',
    '@evil.test/',
    'http://example.com/@evil.test/'
  ]
]) {
  test(name, async t => {
    const sent = await forward(t, { path }, { url: 'http://example.com' })
    t.is(sent[0], `GET ${expected} HTTP/1.1`)
  })
}

test('OPTIONS * is forwarded for the whole server', async t => {
  const sent = await forward(
    t,
    { method: 'OPTIONS', path: '*' },
    { url: 'http://example.com' }
  )
  t.is(sent[0], 'OPTIONS http://example.com HTTP/1.1')
})

test('a request without a body declares no length unless its method carries one', async t => {
  t.deepEqual(bodyHeadersOf(await forward(t, {})), [])
  t.deepEqual(bodyHeadersOf(await forward(t, { method: 'POST' })), [
    'Content-Length: 0'
  ])
})

test('a removed connection header stays removed', async t => {
  const sent = await forward(
    t,
    {},
    {
      send: request => {
        request.removeHeader('connection')
        request.end()
      }
    }
  )
  t.false(sent.some(line => line.startsWith('Connection:')))
})

test('an IPv6 proxy is forwarded to', async t => {
  const proxy = await runRecorder(t, '::1')
  const { statusCode } = await got('http://example.com/', {
    agent: getAgents(proxy.url),
    retry: { limit: 0 }
  })
  t.is(statusCode, 200)
})

for (const [host, expected] of [
  ['localhost', 'localhost'],
  ['127.0.0.1', false]
]) {
  test(`an https proxy at ${host} is greeted with its own name`, async t => {
    const names = []
    const port = await listen(
      t,
      tls.createServer(selfSigned, socket => {
        names.push(socket.servername)
        socket.on('error', () => {})
        socket.once('data', () =>
          socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        )
      })
    )
    await t.throwsAsync(
      through({ url: `https://${host}:${port}` }, 'http://target.test/')
    )
    t.deepEqual(names, [expected])
  })
}

for (const [name, start] of [
  [
    'its timeout option',
    agent => https.request('https://example.com/', { agent, timeout: 100 })
  ],
  [
    'setTimeout',
    agent => https.request('https://example.com/', { agent }).setTimeout(100)
  ]
]) {
  test(`a request is told of ${name} while the tunnel is opening`, async t => {
    const { url } = await runSilentProxy(t)
    const request = start(createAgents(url).https)
    request.on('error', () => {})
    t.teardown(() => request.destroy())
    await once(request, 'timeout')
    t.pass()
  })
}

const runQueue = async (
  t,
  { refusedDials = [], silentFrom = Infinity, held = {}, early = 0 } = {}
) => {
  let dials = 0
  const port = await listen(
    t,
    net.createServer(socket => {
      const dial = ++dials
      socket.on('error', () => {})
      t.teardown(() => socket.destroy())
      if (dial >= silentFrom) return socket.resume()
      socket.once('data', async () => {
        await held[dial]
        if (refusedDials.includes(dial)) {
          return socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        }
        socket.write('HTTP/1.1 200 OK\r\n\r\n')
        socket.once('data', () =>
          socket.end(
            'HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
          )
        )
      })
    })
  )
  const agent = new HttpTunnelAgent({
    proxy: new URL(`http://127.0.0.1:${port}`),
    connectTimeout: 10_000
  })
  agent.maxSockets = 1
  const open = () => {
    const request = http.request('http://example.com/', { agent })
    const outcome = new Promise(resolve => {
      request.on('error', error => resolve(error.message))
      request.on('response', response => {
        response.resume()
        response.on('end', () => resolve(response.statusCode))
      })
    })
    t.teardown(() => request.destroy())
    return { request, outcome }
  }
  const first = open()
  const opening = Array.from({ length: early }, open)
  await once(first.request, 'socket')
  const release = () => {
    first.request.end()
    return first.outcome
  }
  return { agent, open, opening, release, dials: () => dials }
}

const sendAll = (...queued) =>
  queued.map(({ request, outcome }) => {
    request.end()
    return outcome
  })

test('every queued request gets its own tunnel', async t => {
  const { open, release } = await runQueue(t)
  const outcomes = sendAll(open(), open())
  t.deepEqual(await Promise.all([release(), ...outcomes]), [200, 200, 200])
})

const REFUSED = 'The proxy responded with 502 Bad Gateway: '

test('refused tunnels do not stall the requests queued behind them', async t => {
  const { open, release } = await runQueue(t, { refusedDials: [2, 3] })
  const outcomes = sendAll(open(), open(), open())
  t.deepEqual(await Promise.all([release(), ...outcomes]), [
    200,
    REFUSED,
    REFUSED,
    200
  ])
})

test('a refused tunnel does not stall an https queue', async t => {
  let dials = 0
  const port = await listen(
    t,
    net.createServer(socket => {
      const status = ++dials === 2 ? '502 Bad Gateway' : '200 OK'
      serveRaw([], { status })(socket)
    })
  )
  const sitePort = await listen(
    t,
    tls.createServer(selfSigned, socket => {
      socket.on('error', () => {})
      socket.once('data', () =>
        socket.end(
          'HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
        )
      )
    })
  )
  const agent = createAgents(new URL(`http://127.0.0.1:${port}`)).https
  agent.maxSockets = 1
  const open = () => {
    const request = https.request(`https://127.0.0.1:${sitePort}/`, { agent })
    const outcome = new Promise(resolve => {
      request.on('error', error => resolve(error.message))
      request.on('response', response => {
        response.resume()
        resolve(response.statusCode)
      })
    })
    t.teardown(() => request.destroy())
    return { request, outcome }
  }
  const first = open()
  await once(first.request, 'socket')
  const outcomes = sendAll(open(), open(), first)
  t.deepEqual(await Promise.all(outcomes), [REFUSED, 200, 200])
})

test('a request destroyed while queued never reaches the proxy', async t => {
  const { open, release, dials } = await runQueue(t)
  const [gone, next] = [open(), open()]
  gone.request.destroy()
  const [outcome] = sendAll(next)
  t.deepEqual(await Promise.all([release(), gone.outcome, outcome]), [
    200,
    'socket hang up',
    200
  ])
  t.is(dials(), 2)
})

test('a queued request is told of a timeout set while it waited', async t => {
  const { open, release } = await runQueue(t, { silentFrom: 2 })
  const { request } = open()
  request.setTimeout(100)
  request.end()
  await release()
  await once(request, 'timeout')
  t.pass()
})

for (const [name, headers] of [
  ['that expects to continue', { expect: '100-continue', 'x-a': '1' }],
  ['with its headers in an array', ['host', 'example.com', 'x-a', '1']]
]) {
  test(`a tunnelled request ${name} reaches the site with browser names`, async t => {
    const [proxy, site] = [await runProxy(t, 'http'), await runSecureSite(t)]
    const request = https.request(site.url, {
      agent: getAgents(proxy.url).https,
      headers
    })
    request.end()
    const [response] = await once(request, 'response')
    response.resume()
    const sent = lines(site.received[0])
    t.true(sent.some(line => line.startsWith('Host: ')))
    t.true(sent.includes('x-a: 1'))
    t.is(sent.filter(line => line.startsWith('GET ')).length, 1)
  })
}

test('a request aborted before it starts fails with the abort', async t => {
  const agent = getAgents('http://127.0.0.1:1').https
  const request = https.request('https://example.com/', {
    agent,
    signal: AbortSignal.abort()
  })
  const [error] = await once(request, 'error')
  t.is(error.name, 'AbortError')
})

for (const [name, headers] of [
  ['that expects to continue', { expect: '100-continue' }],
  ['with its headers in an array', ['host', 'example.com']]
]) {
  test(`a request without a body ${name} is not framed as chunked`, async t => {
    t.deepEqual(bodyHeadersOf(await forward(t, { headers })), [])
  })
}

test('a tunnel refused outside the queue leaves the queue alone', async t => {
  let refuse
  const held = { 2: new Promise(resolve => (refuse = resolve)) }
  const { open, opening, release } = await runQueue(t, {
    refusedDials: [2],
    held,
    early: 1
  })
  const [refused] = sendAll(...opening)
  const [queued] = sendAll(open())
  refuse()
  t.is(await refused, REFUSED)
  t.deepEqual(await Promise.all([release(), queued]), [200, 200])
})

test('an emptied queue is forgotten by the agent', async t => {
  const { agent, open, release } = await runQueue(t, { refusedDials: [2] })
  const outcomes = sendAll(open())
  await Promise.all([release(), ...outcomes])
  t.deepEqual(Object.keys(agent.requests), [])
})

test('a proxy without a port is forwarded to on port 80', async t => {
  const { url } = await runRecorder(t)
  const agent = getAgents('http://proxy.test').http
  const ports = []
  agent.createConnection = ({ port }) => {
    ports.push(port)
    return net.connect(new URL(url).port, '127.0.0.1')
  }
  const request = http.request('http://example.com/', { agent })
  request.end()
  const [response] = await once(request, 'response')
  response.resume()
  t.deepEqual(ports, [80])
})

test('a request that may carry a body declares its length in the place of the browser', async t => {
  const post = await forward(t, {
    method: 'POST',
    headers: { 'user-agent': CHROME }
  })
  const names = post.map(line => line.split(':')[0])
  t.true(names.indexOf('Content-Length') < names.indexOf('User-Agent'))
  const get = await forward(t, {}, { send: request => request.end('ab') })
  t.deepEqual(bodyHeadersOf(get), ['Content-Length: 2'])
})

for (const [kind, proxyUrl] of [
  ['forwarded', 'http://proxy.test'],
  ['tunnelled', 'https://proxy.test']
]) {
  test(`a queued ${kind} request resolves the proxy with its own lookup`, async t => {
    const answer = socket => {
      socket.on('error', () => {})
      socket.once('data', data => {
        const ok =
          'HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
        if (!data.toString().startsWith('CONNECT')) return socket.end(ok)
        socket.write('HTTP/1.1 200 OK\r\n\r\n')
        socket.once('data', () => socket.end(ok))
      })
    }
    const port = await listen(
      t,
      kind === 'tunnelled'
        ? tls.createServer(selfSigned, answer)
        : net.createServer(answer)
    )
    const agent = getAgents(`${proxyUrl}:${port}`).http
    agent.maxSockets = 1
    const used = []
    const send = name =>
      new Promise((resolve, reject) => {
        const request = http.request('http://example.com/', {
          agent,
          lookup: (hostname, options, callback) => {
            used.push(name)
            dns.lookup('127.0.0.1', options, callback)
          }
        })
        request.on('error', reject)
        request.on('response', response => {
          response.resume()
          response.on('end', resolve)
        })
        request.end()
      })
    await Promise.all([send('first'), send('second')])
    t.deepEqual(used, ['first', 'second'])
  })
}
