# @kikobeats/proxy-agents

> HTTP and HTTPS agents that send a request through a proxy with the header names and order of a browser.

## Install

```bash
npm install @kikobeats/proxy-agents
```

## Usage

```js
const createAgents = require('@kikobeats/proxy-agents')
const { default: got } = require('got')

const agent = createAgents(new URL('http://user:pass@proxy.example.com:8080'))

got('https://example.com', { agent }).then(({ statusCode }) => console.log(statusCode))
```

It works with anything that takes a Node.js agent:

```js
const createAgents = require('@kikobeats/proxy-agents')
const https = require('https')

const agents = createAgents(new URL('http://proxy.example.com:8080'))

https.get('https://example.com', { agent: agents.https })
```

## API

### createAgents(proxy, [options])

Returns `{ http, https }`, one agent for each protocol of the target.

#### proxy

*Required*<br>
Type: `URL`

The proxy, `http:` or `https:`, with its credentials if it needs them. Any other protocol throws.

#### options.connectTimeout

Type: `number`<br>
Default: `30000`

How long the proxy has to answer `CONNECT`, in milliseconds. Past it, the request fails with an `ETIMEDOUT` error.

## Behavior

- An `https:` target goes through a tunnel (`CONNECT`). An `http:` target is forwarded, or tunnelled when the proxy is `https:`.
- A request that is destroyed or aborted also closes a proxy connection that is still opening.
- The `timeout` of a request is reported while the proxy connection is still opening.
- A `GET` or any other request that carries no body by default is sent without `Content-Length: 0`.
- The `lookup` of the request resolves the host of the proxy too, so a guarded lookup covers both.
- The certificate of an `https:` proxy is **not** checked. The certificate of the target is, unless you turn it off.

## License

**@kikobeats/proxy-agents** © [Kiko Beats](https://kikobeats.com), released under the [MIT](https://github.com/Kikobeats/proxy-agents/blob/master/LICENSE.md) License.<br>
Authored and maintained by [Kiko Beats](https://kikobeats.com) with help from [contributors](https://github.com/Kikobeats/proxy-agents/contributors).

> [kikobeats.com](https://kikobeats.com) · GitHub [Kiko Beats](https://github.com/Kikobeats) · X [@Kikobeats](https://x.com/Kikobeats)
