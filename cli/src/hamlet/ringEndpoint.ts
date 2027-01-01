import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { hubFetch, hubProxyUrl } from '@/api/hubProxy'

function failureKind(error: unknown) {
    const { name, cause } = (error ?? {}) as { name?: string; cause?: { code?: unknown } }
    const code = typeof cause?.code === 'string' ? cause.code : ''
    if (name === 'TimeoutError' || code.includes('TIMEOUT')) return 'timeout'
    if (/CERT|TLS|SSL/.test(code)) return 'tls'
    return 'network'
}

// Keep proxy configuration inside the Runner. A monitor can only post to its
// own endpoint, never choose the upstream URL, headers, or another bell's token.
export async function ringEndpoint(apiUrl: string, token: string) {
    const url = apiUrl + '/hamlet/ring'
    if (!hubProxyUrl(url)) return { url, token, close: () => {} }

    const localToken = randomUUID()
    const server = createServer(async (req, res) => {
        res.setHeader('Connection', 'close')
        if (req.method !== 'POST' || req.url !== '/hamlet/ring' ||
            req.headers.authorization !== 'Bearer ' + localToken) {
            res.writeHead(403).end()
            return
        }
        try {
            const chunks: Buffer[] = []
            let size = 0
            for await (const chunk of req) {
                size += chunk.length
                if (size > 68 * 1024 * 1024) {
                    res.writeHead(413).end()
                    return
                }
                chunks.push(chunk)
            }
            const response = await hubFetch(url, {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
                body: Buffer.concat(chunks).toString('utf8'),
                redirect: 'manual',
                signal: AbortSignal.timeout(30_000),
            })
            // Do not forward Location, proxy headers or error bodies.
            const body = response.ok ? await response.text() : ''
            if (!response.ok) await response.body?.cancel()
            res.writeHead(response.status, { 'Content-Type': 'application/json' }).end(body)
        } catch (error) {
            const kind = failureKind(error)
            res.writeHead(kind === 'timeout' ? 504 : 502, { 'X-Hamlet-Ring-Error': kind }).end()
        }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') {
        server.close()
        throw new Error('Cannot start the doorbell callback')
    }
    return {
        url: 'http://127.0.0.1:' + address.port + '/hamlet/ring',
        token: localToken,
        close: () => server.close(),
    }
}
