'use strict'

const { isIPv6 } = require('node:net')
const https = require('node:https')
const http = require('node:http')
const tls = require('node:tls')

const { getPort } = require('./proxy-url')

const STATUS_OK = 200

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

const destroyTogether = (request, connectRequest) => {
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
  const connectRequest = request(proxy, {
    method: 'CONNECT',
    headers: connectHeaders(target, authorization),
    path: target,
    agent: false,
    lookup: options.lookup,
    rejectUnauthorized: false
  })
  const timer = setTimeout(
    () => connectRequest.destroy(connectTimeoutError(connectTimeout)),
    connectTimeout
  )
  destroyTogether(options.pendingRequest, connectRequest)

  connectRequest.once(
    'connect',
    ({ statusCode, statusMessage }, socket, head) => {
      clearTimeout(timer)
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
    clearTimeout(timer)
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
    request.path = new URL(
      `${request.protocol}//${authority(options)}${request.path}`
    ).href
    if (this.authorization) { request.setHeader('proxy-authorization', this.authorization) }
    super.addRequest(request, {
      ...options,
      host: this.proxy.hostname,
      port: getPort(this.proxy)
    })
  }
}

module.exports = {
  ForwardAgent,
  HttpTunnelAgent: tunnelThrough(http.Agent),
  HttpsTunnelAgent: tunnelThrough(https.Agent)
}
