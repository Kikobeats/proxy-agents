'use strict'

const { HeaderGenerator } = require('header-generator')
const { OutgoingMessage } = require('node:http')

const { _storeHeader: storeHeader } = OutgoingMessage.prototype

const generator = new HeaderGenerator()

const LOWERCASE_PREFIXES = ['x-', 'sec-ch-']
const IRREGULAR_CASES = new Map([['dnt', 'DNT']])

const capitalize = word => word.charAt(0).toUpperCase() + word.slice(1)

const toBrowserCase = name => {
  if (LOWERCASE_PREFIXES.some(prefix => name.startsWith(prefix))) return name
  return IRREGULAR_CASES.get(name) ?? name.split('-').map(capitalize).join('-')
}

const connectionHeader = request =>
  request.hasHeader('connection') || request._removedConnection
    ? {}
    : { Connection: request.shouldKeepAlive ? 'keep-alive' : 'close' }

const bodyHeader = request => {
  if (
    request.hasHeader('content-length') ||
    request.hasHeader('transfer-encoding')
  ) {
    return {}
  }
  if (request._contentLength === 0 && !request.useChunkedEncodingByDefault) {
    return {}
  }
  const isLengthKnown =
    !request.hasHeader('trailer') &&
    !request._removedContLen &&
    typeof request._contentLength === 'number'
  if (isLengthKnown) return { 'Content-Length': request._contentLength }
  return request._removedTE ? {} : { 'Transfer-Encoding': 'chunked' }
}

const rewriteHeaders = request => {
  const names = request.getHeaderNames()
  const headers = {
    ...Object.fromEntries(
      names.map(name => [toBrowserCase(name), request.getHeader(name)])
    ),
    ...connectionHeader(request),
    ...bodyHeader(request)
  }
  names.forEach(name => request.removeHeader(name))
  Object.entries(generator.orderHeaders(headers)).forEach(([name, value]) =>
    request.setHeader(name, value)
  )
}

const takeBackRenderedHeader = request => {
  const rawHeader = request.getHeaderNames().length === 0 ? request._header : ''
  request._header = null
  request._headerSent = false
  request.outputData.length = 0
  request.outputSize = 0
  request._removedTE ||= !request.useChunkedEncodingByDefault
  return () => {
    const agentNames = new Set(request.getHeaderNames())
    for (const line of rawHeader.split('\r\n').slice(1, -2)) {
      const colon = line.indexOf(': ')
      const name = line.slice(0, colon)
      if (!agentNames.has(name.toLowerCase())) {
        request.appendHeader(name, line.slice(colon + 2))
      }
    }
    request._implicitHeader()
  }
}

const sendBrowserHeaders = agent => {
  const addRequest = agent.addRequest.bind(agent)
  agent.addRequest = (request, options) => {
    request._storeHeader = (...args) => {
      rewriteHeaders(request)
      return storeHeader.apply(request, args)
    }
    const renderAgain =
      request._header === null ? undefined : takeBackRenderedHeader(request)
    addRequest(request, options)
    renderAgain?.()
  }
  return agent
}

module.exports = { sendBrowserHeaders, toBrowserCase }
