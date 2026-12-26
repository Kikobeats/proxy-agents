'use strict'

const HTTP_PORT = 80

const getPort = ({ port, protocol }) => {
  if (port !== '') return Number(port)
  if (protocol !== 'http:') throw new Error(`Unexpected protocol: ${protocol}`)
  return HTTP_PORT
}

const basicAuth = ({ username, password }) => {
  if (!username && !password) return undefined
  const credentials = `${decodeURIComponent(username)}:${decodeURIComponent(
    password
  )}`
  return `Basic ${Buffer.from(credentials).toString('base64')}`
}

module.exports = { basicAuth, getPort }
