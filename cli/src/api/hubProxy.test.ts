import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import axios from 'axios'
import { io } from 'socket.io-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hubAxiosOptions, hubFetch, hubProxyUrl, hubTransports } from './hubProxy'

const hub = 'https://hub.example.org'
const socks = 'socks5h://127.0.0.1:1080'

describe('Hub proxy', () => {
    afterEach(() => vi.unstubAllEnvs())

    it('prefers the Hub override and preserves remote DNS for SOCKS5H', () => {
        const env = { HTTPS_PROXY: 'http://secure:80', http_proxy: 'http://plain:80', ALL_PROXY: socks }
        expect(hubProxyUrl(hub, { ...env, HAMLET_PROXY: socks })).toBe('socks5://127.0.0.1:1080')
        expect(hubProxyUrl(hub, env)).toBe('http://secure/')
        expect(hubProxyUrl('http://hub.example.org', env)).toBe('http://plain/')
        expect(hubProxyUrl(hub, { all_proxy: socks })).toBe('socks5://127.0.0.1:1080')
        expect(hubProxyUrl(hub, {})).toBeUndefined()
    })

    it('keeps loopback and NO_PROXY destinations direct', () => {
        const env = { HAMLET_PROXY: socks, NO_PROXY: 'other, .example.org:443' }
        for (const url of [hub, 'http://localhost:80', 'http://127.0.0.2', 'http://[::1]']) {
            expect(hubProxyUrl(url, env)).toBeUndefined()
        }
        expect(hubProxyUrl(hub + ':444', env)).toBeDefined()
        expect(hubProxyUrl(hub, { ...env, no_proxy: '*' })).toBeUndefined()
        expect(hubTransports('http://localhost')).toEqual(['websocket'])
    })

    it('rejects unsupported proxies without printing credentials', () => {
        expect(() => hubProxyUrl(hub, { HAMLET_PROXY: 'ftp://secret@example.org' }))
            .toThrow(/^Invalid Hub proxy\. Expected an HTTP, HTTPS, SOCKS5 or SOCKS5H URL\.$/)
    })

    it('sends the unresolved Hub hostname in the SOCKS5 request', async () => {
        const expected = Buffer.concat([
            Buffer.from([5, 1, 0, 3, 11]), Buffer.from('hub.invalid'), Buffer.from([1, 187])
        ])
        const requests: Buffer[] = []
        const proxy = createTcpServer(socket => {
            socket.once('data', () => {
                socket.write(Buffer.from([5, 0])) // No authentication required
                let request = Buffer.alloc(0)
                socket.on('data', packet => {
                    request = Buffer.concat([request, Buffer.from(packet)])
                    if (request.length < expected.length) return
                    requests.push(request)
                    socket.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])) // Refused
                })
            })
        })
        proxy.listen(0, '127.0.0.1')
        await once(proxy, 'listening')
        vi.stubEnv('HAMLET_PROXY', 'socks5h://127.0.0.1:' + (proxy.address() as AddressInfo).port)
        vi.stubEnv('NO_PROXY', '')
        vi.stubEnv('no_proxy', '')
        try {
            await expect(hubFetch('https://hub.invalid', {})).rejects.toThrow()
            expect(requests).toEqual([expected])
        } finally {
            proxy.close()
        }
    })

    it('routes Axios, fetch and Socket.IO to the proxy and propagates refusal', async () => {
        const targets: string[] = []
        const proxy = createServer()
        proxy.on('connect', (req, socket) => {
            targets.push(req.url!)
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        })
        proxy.listen(0, '127.0.0.1')
        await once(proxy, 'listening')
        vi.stubEnv('HAMLET_PROXY', 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port)
        vi.stubEnv('NO_PROXY', '')
        vi.stubEnv('no_proxy', '')
        const url = 'https://hub.invalid:21760'
        const socket = io(url + '/cli', {
            autoConnect: false, reconnection: false, transports: hubTransports(url)
        })
        try {
            await expect(axios.post(url, {}, hubAxiosOptions(url))).rejects.toThrow()
            await expect(hubFetch(url, {})).rejects.toThrow()
            await new Promise<void>(resolve => {
                socket.once('connect_error', () => resolve())
                socket.connect()
            })
            expect(targets).toEqual(Array(3).fill('hub.invalid:21760'))
        } finally {
            socket.disconnect()
            proxy.close()
        }
    })
})
