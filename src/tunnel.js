'use strict'

const { urlToHttpOptions } = require('node:url')
const { isIP, isIPv6 } = require('node:net')
const https = require('node:https')
const http = require('node:http')
const tls = require('node:tls')

const STATUS_OK = 200
const TIMEOUT_SET = Symbol('timeoutSet')
const OWN_OPTIONS = Symbol('ownOptions')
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

const rememberTimeout = request => {
  const { setTimeout: setSocketTimeout } = request
  request.setTimeout = (delay, callback) => {
    request.timeout = delay
    request.emit(TIMEOUT_SET)
    return setSocketTimeout.call(request, delay, callback)
  }
}

const watchRequestTimeout = request => {
  let timer
  const arm = () => {
    clearTimeout(timer)
    if (request.timeout) {
      timer = setTimeout(() => request.emit('timeout'), request.timeout)
    }
  }
  request.on(TIMEOUT_SET, arm)
  arm()
  return () => {
    clearTimeout(timer)
    request.off(TIMEOUT_SET, arm)
  }
}

const destroyTogether = (request, connectRequest) => {
  const { destroy } = request
  request.destroy = error => {
    connectRequest.destroy(error)
    return destroy.call(request, error)
  }
}

const connectRequestFor = ({ proxy, authorization }, options) => {
  const target = authority(options)
  const { request } = proxy.protocol === 'https:' ? https : http
  const { hostname } = urlToHttpOptions(proxy)
  return request(proxy, {
    method: 'CONNECT',
    headers: connectHeaders(target, authorization),
    path: target,
    agent: false,
    lookup: options.lookup,
    servername: isIP(hostname) ? '' : hostname,
    rejectUnauthorized: false
  })
}

const acceptTunnel =
  (options, callback) =>
    ({ statusCode, statusMessage }, socket, head) => {
      if (head.length > 0 || statusCode !== STATUS_OK) {
        socket.destroy()
        const answer = `${statusCode} ${statusMessage}: ${head}`
        return callback(new Error(`The proxy responded with ${answer}`))
      }
      callback(
        undefined,
        options.protocol === 'https:'
          ? tls.connect({ ...options, socket })
          : socket
      )
    }

const openTunnel = (agent, options, callback) => {
  const { pendingRequest } = options
  const { connectTimeout } = agent
  const connectRequest = connectRequestFor(agent, options)
  const timer = setTimeout(
    () => connectRequest.destroy(connectTimeoutError(connectTimeout)),
    connectTimeout
  )
  const unwatchRequestTimeout = watchRequestTimeout(pendingRequest)
  const stopTimers = () => {
    clearTimeout(timer)
    unwatchRequestTimeout()
  }
  destroyTogether(pendingRequest, connectRequest)
  const accept = acceptTunnel(options, callback)
  connectRequest.once('connect', (response, socket, head) => {
    stopTimers()
    accept(response, socket, head)
  })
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

    addRequest (request, options) {
      request[OWN_OPTIONS] = options
      super.addRequest(request, options)
    }

    createSocket (request, options, callback) {
      super.createSocket(
        request,
        { ...request[OWN_OPTIONS], pendingRequest: request },
        callback
      )
    }
  }

const tunnelThrough = Agent =>
  class extends behindProxy(Agent) {
    addRequest (request, options) {
      rememberTimeout(request)
      super.addRequest(request, options)
    }

    createSocket (request, options, callback) {
      if (request.destroyed) {
        request.onSocket(null)
        return this.serveNextAfter(request, options)
      }
      super.createSocket(request, options, (error, socket) => {
        callback(error, socket)
        if (error) this.serveNextAfter(request, options)
      })
    }

    serveNextAfter (request, options) {
      const name = this.getName(options)
      const queue = this.requests[name]
      if (queue?.[0] !== request) return
      queue.shift()
      if (queue.length === 0) return delete this.requests[name]
      const [next] = queue
      this.createSocket(next, options, (error, socket) =>
        error ? next.onSocket(null, error) : socket.emit('free')
      )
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
