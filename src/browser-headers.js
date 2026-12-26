'use strict'

const { HeaderGenerator } = require('header-generator')
const { OutgoingMessage } = require('node:http')

const { _storeHeader: storeHeader } = OutgoingMessage.prototype

const generator = new HeaderGenerator()

const capitalize = word => word.charAt(0).toUpperCase() + word.slice(1)

const toBrowserCase = name =>
  name.startsWith('x-') ? name : name.split('-').map(capitalize).join('-')

const connectionHeader = request =>
  request.hasHeader('connection')
    ? {}
    : { Connection: request.shouldKeepAlive ? 'keep-alive' : 'close' }

const bodyHeader = request => {
  if (
    request.hasHeader('content-length') ||
    request.hasHeader('transfer-encoding')
  ) { return {} }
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

const sendBrowserHeaders = agent => {
  const addRequest = agent.addRequest.bind(agent)
  agent.addRequest = (request, options) => {
    request._storeHeader = (...args) => {
      rewriteHeaders(request)
      return storeHeader.apply(request, args)
    }
    return addRequest(request, options)
  }
  return agent
}

module.exports = sendBrowserHeaders
