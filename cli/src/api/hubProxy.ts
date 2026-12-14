import type { AxiosRequestConfig } from 'axios'
import { WebSocket as WebSocketTransport } from 'socket.io-client'
// The explicit entry point avoids Bun's built-in undici shim, which ignores dispatchers.
import { ProxyAgent, WebSocket, fetch as proxyFetch, Request, Response } from 'undici/index.js'

export function hubProxyUrl(apiUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const { hostname, port, protocol } = new URL(apiUrl)
    const host = hostname.toLowerCase()
    if (host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host)) return

    const targetPort = port || (protocol === 'https:' ? '443' : '80')
    const bypass = env.no_proxy || env.NO_PROXY || ''
    for (const entry of bypass.toLowerCase().split(/[,\s]+/)) {
        if (!entry) continue
        const portMatch = entry.match(/:(\d+)$/)
        if (portMatch && portMatch[1] !== targetPort) continue
        const name = entry.slice(0, portMatch?.index ?? entry.length)
        if (name === '*' || name === host) return
        if (name.startsWith('*.') || name.startsWith('.')) {
            if (host.endsWith(name.replace(/^\*/, ''))) return
        }
    }

    const raw = env.HAMLET_PROXY || (protocol === 'https:' && (env.https_proxy || env.HTTPS_PROXY))
        || env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY
    if (!raw) return
    // Undici's SOCKS5 implementation sends the destination hostname to the proxy.
    const url = URL.parse(raw.replace(/^socks5h:/i, 'socks5:'))
    if (!url || !['http:', 'https:', 'socks5:'].includes(url.protocol) || !url.hostname) {
        throw new Error('Invalid Hub proxy. Expected an HTTP, HTTPS, SOCKS5 or SOCKS5H URL.')
    }
    return url.href
}

const agents = new Map<string, ProxyAgent>()
function hubDispatcher(apiUrl: string) {
    const proxy = hubProxyUrl(apiUrl)
    if (!proxy) return
    let agent = agents.get(proxy)
    if (!agent) {
        agent = new ProxyAgent({ uri: proxy, proxyTunnel: true })
        agents.set(proxy, agent)
    }
    return agent
}

export function hubAxiosOptions(apiUrl: string): Pick<AxiosRequestConfig, 'adapter' | 'env' | 'fetchOptions'> {
    const dispatcher = hubDispatcher(apiUrl)
    if (!dispatcher) return {}
    return {
        adapter: 'fetch',
        env: { fetch: proxyFetch, Request, Response } as unknown as AxiosRequestConfig['env'],
        fetchOptions: { dispatcher }
    }
}

export function hubFetch(url: string, init: RequestInit) {
    const dispatcher = hubDispatcher(url)
    if (!dispatcher) return fetch(url, init)
    return proxyFetch(url, { ...init, dispatcher } as Parameters<typeof proxyFetch>[1])
}

export function hubTransports(apiUrl: string): ['websocket'] | [typeof WebSocketTransport] {
    const dispatcher = hubDispatcher(apiUrl)
    if (!dispatcher) return ['websocket']
    return [class HubWebSocket extends WebSocketTransport {
        override createSocket(uri: string, protocols: string | string[] | undefined, opts: Record<string, unknown>) {
            return new WebSocket(uri, { protocols, headers: opts.headers as Record<string, string>, dispatcher })
        }
    }]
}
