import { expect, it } from 'bun:test'
import { Hono } from 'hono'
import { AgentConfig } from '@hamlet/protocol/hamlet'
import { Store } from '../store'
import { SyncEngine } from '../sync/syncEngine'
import { RpcRegistry } from '../socket/rpcRegistry'
import type { WebAppEnv } from '../web/middleware/auth'
import { hamletOwnerRoutes, hamletRoutes } from './routes'

it('authorizes the owner, archives without deleting history and waits for the successor receipt', async () => {
    const store = new Store(':memory:')
    store.machines.getOrCreateMachine('machine', {}, null, 'alpha')
    const root = store.hamlet.register('alpha', null, 'main', AgentConfig.parse({
        machine_id: 'machine', directory: '/work', name: 'secretary', description: 'main', prompt: 'original',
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
        engine.getOrCreateSession('hamlet:' + root.id, { path: '/work', host: 'host', hamletAgent: true },
            null, 'alpha', undefined, undefined, undefined, root.id)
        const initial = engine.hamlet.claimInbox(root.id)!
        store.hamlet.ack(root.id, initial.id)
        expect((await app.request(path, { method: 'POST', headers: { namespace: 'beta' } })).status).toBe(409)
        expect((await app.request(path, { method: 'POST' })).status).toBe(200)
        expect(await (await app.request(path)).json()).toEqual({ state: 'preparing' })
        const job = store.hamlet.handoff('alpha', root.id)!
        expect((await agent(root.token, 'inbox')).status).toBe(200)
        const result = await agent(root.token, 'tool/message_to', {
            target: { agent_id: job.successor }, text: 'Check release notes.',
        })
        expect(await result.json()).toEqual({ status: 'transferred', agent_id: job.successor })
        expect(engine.getSession(root.id)?.hamletMain).toBeUndefined()
        expect(engine.getSession(root.id)?.hasConversationContent).toBe(true)
        expect((await agent(root.token, 'inbox')).status).toBe(401)
        expect((await app.request(path, { method: 'DELETE' })).status).toBe(400)
        expect(await (await app.request(path)).json()).toEqual({ state: 'delivering' })
        const next = store.hamlet.agent(job.successor)!
        engine.getOrCreateSession('hamlet:' + next.id, { path: '/work', host: 'host', hamletAgent: true },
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
    }
})
