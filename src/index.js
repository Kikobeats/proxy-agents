'use strict'

const { ForwardAgent, HttpTunnelAgent, HttpsTunnelAgent } = require('./tunnel')
const { sendBrowserHeaders } = require('./browser-headers')
const { basicAuth } = require('./proxy-url')

const CONNECT_TIMEOUT = 30_000
const PROXY_PROTOCOLS = ['http:', 'https:']

module.exports = (proxy, { connectTimeout = CONNECT_TIMEOUT } = {}) => {
  if (!PROXY_PROTOCOLS.includes(proxy.protocol)) {
    throw new Error(`Unexpected protocol: ${proxy.protocol}`)
  }
  const options = { proxy, authorization: basicAuth(proxy), connectTimeout }
  const HttpAgent = proxy.protocol === 'https:' ? HttpTunnelAgent : ForwardAgent
  return {
    http: sendBrowserHeaders(new HttpAgent(options)),
    https: sendBrowserHeaders(new HttpsTunnelAgent(options))
  }
}
