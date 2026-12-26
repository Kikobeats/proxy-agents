'use strict'

const basicAuth = ({ username, password }) => {
  if (!username && !password) return undefined
  const credentials = `${decodeURIComponent(username)}:${decodeURIComponent(
    password
  )}`
  return `Basic ${Buffer.from(credentials).toString('base64')}`
}

module.exports = { basicAuth }
