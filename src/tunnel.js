'use strict'

const { urlToHttpOptions } = require('node:url')
const { isIP, isIPv6 } = require('node:net')
const https = require('node:https')
const http = require('node:http')
const tls = require('node:tls')

const STATUS_OK = 200
const HTTP_PORT = 80

const authority = ({ host, port }) =>
  `${isIPv6(host) ? `[${host}]` : host}:${port}`

const connectHeaders = (host, authorization) =>
  authorization
    ? { host, 'proxy-authorization': authorization, authorization }
    : { host }

const connectTimeoutError = timeout =>
  Object.assign(new Error(`The proxy did not answer CONNECT in ${timeout}ms`), {
    code: 'ETIMEDOUT'
  })

const originForm = path => {
  if (path === '*') return ''
  return path.startsWith('/') ? path : `/${path}`
}

const watchRequestTimeout = (request, timeout) => {
  const { setTimeout: setSocketTimeout } = request
  let timer
  const arm = delay => {
    clearTimeout(timer)
    if (delay) timer = setTimeout(() => request.emit('timeout'), delay)
  }
  request.setTimeout = (delay, callback) => {
    arm(delay)
    return setSocketTimeout.call(request, delay, callback)
  }
  arm(timeout)
  return () => {
    clearTimeout(timer)
    request.setTimeout = setSocketTimeout
  }
}

const destroyTogether = (request, connectRequest) => {
  if (request.destroyed) return connectRequest.destroy()
  const { destroy } = request
  request.destroy = error => {
    connectRequest.destroy(error)
    return destroy.call(request, error)
  }
}

const openTunnel = (
  { proxy, authorization, connectTimeout },
  options,
  callback
) => {
  const target = authority(options)
  const { request } = proxy.protocol === 'https:' ? https : http
  const { hostname } = urlToHttpOptions(proxy)
  const connectRequest = request(proxy, {
    method: 'CONNECT',
    headers: connectHeaders(target, authorization),
    path: target,
    agent: false,
    lookup: options.lookup,
    servername: isIP(hostname) ? '' : hostname,
    rejectUnauthorized: false
  })
  const timer = setTimeout(
    () => connectRequest.destroy(connectTimeoutError(connectTimeout)),
    connectTimeout
  )
  const unwatchRequestTimeout = watchRequestTimeout(
    options.pendingRequest,
    options.timeout
  )
  const stopTimers = () => {
    clearTimeout(timer)
    unwatchRequestTimeout()
  }
  destroyTogether(options.pendingRequest, connectRequest)

  connectRequest.once(
    'connect',
    ({ statusCode, statusMessage }, socket, head) => {
      stopTimers()
      if (head.length > 0 || statusCode !== STATUS_OK) {
        socket.destroy()
        return callback(
          new Error(
            `The proxy responded with ${statusCode} ${statusMessage}: ${head}`
          )
        )
      }
      callback(
        undefined,
        options.protocol === 'https:'
          ? tls.connect({ ...options, socket })
          : socket
      )
    }
  )
  connectRequest.once('error', error => {
    stopTimers()
    callback(error)
  })
  connectRequest.end()
}

const behindProxy = Agent =>
  class extends Agent {
    constructor ({ proxy, authorization, connectTimeout }) {
      super()
      this.proxy = proxy
      this.authorization = authorization
      this.connectTimeout = connectTimeout
    }
  }

const tunnelThrough = Agent =>
  class extends behindProxy(Agent) {
    addRequest (request, options) {
      super.addRequest(request, { ...options, pendingRequest: request })
    }

    createConnection (options, callback) {
      openTunnel(this, options, callback)
    }
  }

class ForwardAgent extends behindProxy(http.Agent) {
  addRequest (request, options) {
    const { origin } = new URL(`${request.protocol}//${authority(options)}`)
    request.path = `${origin}${originForm(request.path)}`
    if (this.authorization) {
      request.setHeader('proxy-authorization', this.authorization)
    }
    const { hostname, port = HTTP_PORT } = urlToHttpOptions(this.proxy)
    super.addRequest(request, { ...options, host: hostname, port })
  }
}

module.exports = {
  ForwardAgent,
  HttpTunnelAgent: tunnelThrough(http.Agent),
  HttpsTunnelAgent: tunnelThrough(https.Agent)
}
