import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configuration } from '@/configuration'
import { ringEndpoint } from './ringEndpoint'
import { Doorbells } from './runner'

const python = process.platform === 'win32' ? 'python' : 'python3'
const hasPython = spawnSync(python, ['--version']).status === 0

async function listen(server: Server) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return (server.address() as AddressInfo).port
}

describe.skipIf(!hasPython)('Python doorbell Hub callback', () => {
    let dir: string
    let bells: Doorbells
    let proxy: Server
    let hub: Server
    let requests: { path?: string; auth?: string; body: string }[]
    let tunnels: string[]
    let statuses: number[]
    let hubPort: number

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'ring-'))
        bells = new Doorbells()
        requests = []
        tunnels = []
        statuses = []
        hub = createServer(async (req, res) => {
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            requests.push({ path: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() })
            res.setHeader('Connection', 'close')
            res.statusCode = statuses.shift() ?? 200
            if (res.statusCode === 307) res.setHeader('Location', '/private-redirect')
            res.end(res.statusCode === 200 ? '{"event_id":42}' : 'sensitive-upstream-body')
        })
        hubPort = await listen(hub)
        proxy = createServer()
        proxy.on('connect', (req, client) => {
            tunnels.push(req.url!)
            if (req.url !== 'hub.invalid:8080' || !req.headers['proxy-authorization']) {
                client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
                return
            }
            const upstream = connect(hubPort, '127.0.0.1', () => {
                client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
                client.pipe(upstream).pipe(client)
            })
            client.on('error', () => upstream.destroy())
            upstream.on('error', () => client.destroy())
        })
        const port = await listen(proxy)
        vi.stubEnv('HAMLET_PROXY', 'http://test:private-password@127.0.0.1:' + port)
        vi.stubEnv('NO_PROXY', '')
        vi.stubEnv('no_proxy', '')
        vi.spyOn(configuration, 'happyHomeDir', 'get').mockReturnValue(dir)
    })

    afterEach(async () => {
        await bells.reconcile({ revision: 'end', bells: [] })
        bells.close()
        proxy.close()
        hub.close()
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    })

    async function start(url: string, code: string) {
        vi.spyOn(configuration, 'apiUrl', 'get').mockReturnValue(url)
        const script = `from doorbell import ring, state
import os, time, urllib.request
from pathlib import Path
assert not any(k.lower().endswith('proxy') for k in os.environ)
assert not any('private-password' in v for v in os.environ.values())
${code}
Path("done").write_text("ok")
time.sleep(30)
`
        await bells.reconcile({ revision: '1', bells: [{
            id: 'test', owner: 'owner', name: 'test', directory: dir, script, token: 'private-token',
        }] })
        await vi.waitFor(async () => {
            expect(await readFile(join(dir, 'done'), 'utf8')).toBe('ok')
        }, { timeout: 4500 })
    }

    it('uses Hub CONNECT only for ring, retries a keyed 503 with identical payload and saves state', async () => {
        statuses = [503, 200]
        await start('http://hub.invalid:8080', `
assert os.environ['DOORBELL_URL'].startswith('http://127.0.0.1:')
assert os.environ['DOORBELL_TOKEN'] != 'private-token'
state.set('checkpoint', 'saved')
ack = ring(prompt='private-prompt', vars={'batch': 34}, dedup_key='stable-key')
assert ack['event_id'] == 42 and state.get('checkpoint') == 'saved'
`)
        expect(tunnels).toEqual(['hub.invalid:8080', 'hub.invalid:8080'])
        expect(requests).toHaveLength(2)
        expect(requests[0]).toEqual(requests[1])
        expect(requests[0]).toMatchObject({ path: '/hamlet/ring', auth: 'Bearer private-token' })
        expect(JSON.parse(requests[0].body)).toEqual({ prompt: 'private-prompt', vars: { batch: 34 }, dedup_key: 'stable-key' })
    })

    it('honors NO_PROXY even if the monitor sets its own proxy', async () => {
        vi.stubEnv('NO_PROXY', '*')
        const direct = await ringEndpoint('https://hub.invalid', 'test')
        expect(direct.url).toBe('https://hub.invalid/hamlet/ring')
        direct.close()
        await start('http://127.0.0.1:' + hubPort, `
os.environ['http_proxy'] = 'http://127.0.0.1:1'
assert ring(prompt='direct')['event_id'] == 42
`)
        expect(tunnels).toEqual([])
        expect(requests).toHaveLength(1)
    })

    it('refuses redirects and does not retry an unkeyed failure or log private contents', async () => {
        statuses = [307, 503]
        await start('http://hub.invalid:8080', `
for status in (307, 503):
    try:
        ring(prompt='private-prompt')
        raise AssertionError('unexpected success')
    except urllib.error.HTTPError as e:
        assert e.code == status
`)
        expect(requests.map(r => r.path)).toEqual(['/hamlet/ring', '/hamlet/ring'])
        const { log } = await bells.log('test')
        expect(log).toContain('503')
        expect(log).not.toMatch(/private-|sensitive-|hub.invalid/)
    })

    it('limits the bridge to its own token, path and method and closes the listener', async () => {
        const endpoint = await ringEndpoint('http://hub.invalid:8080', 'private-token')
        const headers = { Authorization: 'Bearer ' + endpoint.token }
        try {
            expect((await fetch(endpoint.url, { method: 'POST' })).status).toBe(403)
            expect((await fetch(endpoint.url + '/other', { method: 'POST', headers })).status).toBe(403)
            expect((await fetch(endpoint.url, { headers })).status).toBe(403)
            expect(tunnels).toEqual([])
        } finally {
            endpoint.close()
        }
        await expect(fetch(endpoint.url, { method: 'POST', headers })).rejects.toThrow()
    })

    it('reports proxy refusal without falling back to direct or leaking secrets', async () => {
        await start('https://hub.invalid:9443', `
try:
    ring(prompt='private-prompt')
    raise AssertionError('unexpected success')
except urllib.error.HTTPError as e:
    assert e.code == 502
`)
        expect(tunnels).toEqual(['hub.invalid:9443'])
        expect(requests).toEqual([])
        const { log } = await bells.log('test')
        expect(log).toContain('502')
        expect(log).not.toMatch(/private-|sensitive-|hub.invalid/)
    })
})
