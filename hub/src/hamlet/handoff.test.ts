import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handoffFile } from './handoff'
import { expect, it } from 'bun:test'
import { Hono } from 'hono'
import { AgentConfig } from '@hamlet/protocol/hamlet'
import { Store } from '../store'
import { SyncEngine } from '../sync/syncEngine'
import { RpcRegistry } from '../socket/rpcRegistry'
import type { WebAppEnv } from '../web/middleware/auth'
import { hamletOwnerRoutes, hamletRoutes } from './routes'

it('authorizes the owner, archives without deleting history and waits for the successor receipt', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'hamlet-handoff-'))
    const store = new Store(':memory:')
    store.machines.getOrCreateMachine('machine', {}, null, 'alpha')
    const root = store.hamlet.register('alpha', null, 'main', AgentConfig.parse({
        machine_id: 'machine', directory, name: 'secretary', description: 'main', prompt: 'original',
    }))
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    const app = new Hono<WebAppEnv>()
    app.use('/owner/*', async (c, next) => {
        c.set('namespace', c.req.header('namespace') ?? 'alpha')
        await next()
    })
    app.route('/owner', hamletOwnerRoutes(() => engine))
    app.route('/agent', hamletRoutes(() => engine))
    const path = '/owner/hamlet/main/' + root.id + '/handoff'
    const agent = (token: string, route: string, body?: unknown) => app.request('/agent/' + route, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
    try {
        engine.getOrCreateSession('hamlet:' + root.id, { path: directory, host: 'host', hamletAgent: true },
            null, 'alpha', undefined, undefined, undefined, root.id)
        const initial = engine.hamlet.claimInbox(root.id)!
        store.hamlet.ack(root.id, initial.id)
        expect((await app.request(path, { method: 'POST', headers: { namespace: 'beta' } })).status).toBe(409)
        expect((await app.request(path, { method: 'POST' })).status).toBe(200)
        expect(await (await app.request(path)).json()).toEqual({ state: 'preparing' })
        const job = store.hamlet.handoff('alpha', root.id)!
        const request = await (await agent(root.token, 'inbox')).json() as { id: string }
        writeFileSync(join(directory, handoffFile(job.successor)), 'Check release notes.')
        expect((await agent(root.token, 'ack/' + request.id)).status).toBe(200)
        expect(engine.getSession(root.id)?.hamletMain).toBeUndefined()
        expect(engine.getSession(root.id)?.hasConversationContent).toBe(true)
        expect((await agent(root.token, 'inbox')).status).toBe(401)
        expect((await app.request(path, { method: 'DELETE' })).status).toBe(400)
        expect(await (await app.request(path)).json()).toEqual({ state: 'delivering' })
        const next = store.hamlet.agent(job.successor)!
        engine.getOrCreateSession('hamlet:' + next.id, { path: directory, host: 'host', hamletAgent: true },
            null, 'alpha', undefined, undefined, undefined, next.id)
        const batch = await (await agent(next.token, 'inbox')).json() as { id: string }
        expect(engine.getSession(next.id)?.hamletMain).toBe(true)
        expect(await (await app.request(path)).json()).toEqual({ state: 'delivering' })
        expect((await agent(next.token, 'ack/' + batch.id)).status).toBe(200)
        expect(await (await app.request(path)).json()).toEqual({ state: 'received', agent_id: next.id })
        expect(await (await app.request(path, { headers: { namespace: 'beta' } })).json()).toEqual({ state: 'idle' })
    } finally {
        engine.stop()
        store.close()
        rmSync(directory, { recursive: true, force: true })
    }
})
