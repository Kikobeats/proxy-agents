'use strict'

const { ForwardAgent, HttpTunnelAgent, HttpsTunnelAgent } = require('./tunnel')
const sendBrowserHeaders = require('./browser-headers')
const { basicAuth } = require('./proxy-url')

const CONNECT_TIMEOUT = 30_000

module.exports = (proxy, { connectTimeout = CONNECT_TIMEOUT } = {}) => {
  const options = { proxy, authorization: basicAuth(proxy), connectTimeout }
  const HttpAgent = proxy.protocol === 'https:' ? HttpTunnelAgent : ForwardAgent
  return {
    http: sendBrowserHeaders(new HttpAgent(options)),
    https: sendBrowserHeaders(new HttpsTunnelAgent(options))
  }
}
