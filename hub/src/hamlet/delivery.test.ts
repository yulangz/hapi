import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentConfig, hamletTools } from '@hamlet/protocol/hamlet'
import { Store } from '../store'
import { HamletStore, type Agent } from './store'
import { deliveryPolicy, MessageScheduler } from './delivery'
import { hamletRoutes } from './routes'
import { HamletService } from './service'
import type { SyncEngine } from '../sync/syncEngine'

let directory: string
let hub: Store
let db: HamletStore
let parent: Agent
let child: Agent
const minute = 60_000
const start = Date.UTC(2026, 0, 1, 10)
function create(key: string, owner?: Agent, namespace = 'alpha') {
    const agent = db.register(namespace, owner?.id ?? null, key, AgentConfig.parse({
        directory, machine_id: 'machine', name: key, description: key, prompt: key,
    }))
    hub.sessions.getOrCreateSession('hamlet:' + agent.id, {}, null, namespace, undefined, undefined, undefined, agent.id)
    db.ack(agent.id, db.claim(agent.id)!.id)
    return agent
}
function send(text: string, minutes: number, priority?: 'low' | 'normal' | 'high' | 'urgent', max_wait_seconds?: number) {
    return db.send(parent, { target: { agent_id: child.id }, text, images: [], request_id: text, priority, max_wait_seconds },
        start + minutes * minute).event_id!
}
function due() { return db.deliveries.deadlines().get(child.id) }
function check(request_id: string, now = start) {
    return db.deliveries.status(parent.id, { request_id }, now).recipients[0]
}
function restart() {
    hub.close()
    hub = new Store(join(directory, 'test.db'))
    db = hub.hamlet
}
beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hamlet-deadlines-'))
    hub = new Store(join(directory, 'test.db'))
    db = hub.hamlet
    hub.machines.getOrCreateMachine('machine', {}, null, 'alpha')
    parent = create('parent')
    child = create('child', parent)
})
afterEach(() => {
    hub.close()
    rmSync(directory, { recursive: true, force: true })
})

test('10:10 snapshot includes ABCD exactly once in sequence, excludes reminders and later arrivals', () => {
    send('A', 0)
    expect(due()).toBe(start + 30 * minute)
    send('B', 2, 'low')
    db.addTimer(child.id, 1, null, 'timer')
    db.fire(1)
    send('C', 5, 'high')
    send('D', 8)
    expect(due()).toBe(start + 10 * minute)
    const now = start + 10 * minute
    expect(db.claimDue(child.id, now - 1)).toBeNull()
    const snapshot = db.claimDue(child.id, now)!
    expect(snapshot.events.map(e => e.text)).toEqual(['A', 'B', 'C', 'D'])
    expect(check('A', now)).toMatchObject({ status: 'queued', queued_ms: 10 * minute, timeout_push: false })
    send('E', 11, 'low')
    db.deliveries.uncertain(child.id, snapshot.id)
    restart()
    expect(check('A')).toMatchObject({ status: 'queued', uncertain: true })
    db.release(child.id, snapshot.id)
    expect(db.claimDue(child.id, now + minute)).toEqual({ id: snapshot.id, events: [], reconcile_only: true, uncertain: true })
    expect(db.claim(child.id)?.id).toBe(snapshot.id)
    expect(db.confirmInbox(child.id, snapshot.id, now + minute)).toHaveLength(4)
    expect(db.confirmInbox(child.id, snapshot.id, now + 2 * minute)).toHaveLength(0)
    expect(db.batchEvents(child.id, snapshot.id)).toEqual(snapshot.events)
    expect(check('B', now + 3 * minute)).toMatchObject({
        status: 'delivered', uncertain: false, queued_ms: 9 * minute, timeout_push: true,
    })
    expect(due()).toBeUndefined()
    expect(db.claim(child.id)?.events.map(e => e.text)).toEqual(['timer', 'E'])
})

test('persistent cooldown constrains normal only, high waits five minutes and urgent bypasses it', () => {
    send('one', 0, 'normal', 0)
    const push = (minutes: number) => {
        const at = start + minutes * minute
        const snapshot = db.claimDue(child.id, at)!
        db.confirmInbox(child.id, snapshot.id, at)
        return snapshot.events.map(e => e.text)
    }
    expect(push(0)).toEqual(['one'])
    send('two', 1, 'normal', 1)
    restart()
    expect(due()).toBe(start + 15 * minute)
    send('three', 2, 'high')
    expect(due()).toBe(start + 7 * minute)
    expect(push(7)).toEqual(['two', 'three'])
    send('four', 8, 'urgent')
    expect(push(8)).toEqual(['four'])
    send('five', 9, 'normal', 0)
    expect(due()).toBe(start + 23 * minute)
    const natural = db.claim(child.id)!
    db.confirmInbox(child.id, natural.id, start + 9 * minute)
    expect(check('five')).toMatchObject({ status: 'delivered', queued_ms: 0, timeout_push: false })
    // Long-running natural input still appears in agent_list, but does not
    // obstruct a subsequent due snapshot before idle ACK.
    send('six', 10, 'normal', 0)
    expect(due()).toBe(start + 23 * minute)
    expect(push(23)).toEqual(['six'])
    expect(db.batchEvents(child.id, natural.id)).toEqual(natural.events)
    db.ack(child.id, natural.id)
    expect(db.claim(child.id)).toBeNull()
})

test('only proven failure releases a claim, retry re-snapshots and stale ACK cannot clear it', () => {
    send('one', 0, 'urgent')
    const first = db.claim(child.id)!
    expect(db.claimDue(child.id, start)).toEqual({ id: first.id, events: [], reconcile_only: true })
    db.release(child.id, first.id)
    const second = db.claimDue(child.id, start)!
    expect(second.id).not.toBe(first.id)
    send('two', 1, 'normal')
    db.release(child.id, second.id)
    const retry = db.claimDue(child.id, start + minute)!
    db.confirmInbox(child.id, second.id, start + minute)
    db.ack(child.id, first.id)
    expect(db.claimDue(child.id, start + minute)).toEqual(retry)
    expect(retry.events.map(e => e.text)).toEqual(['one', 'two'])
    db.confirmInbox(child.id, retry.id, start + minute)
    expect(db.claim(child.id)).toBeNull()
})

test('Hub policy, validation and legacy pending inbox migration', () => {
    expect(deliveryPolicy({})).toEqual({ enabled: true, normal: 1800, high: 300, cooldown: 900 })
    expect(() => deliveryPolicy({ HAMLET_MESSAGE_TIMEOUT_ENABLED: 'maybe' })).toThrow()
    expect(() => deliveryPolicy({ HAMLET_MESSAGE_MAX_WAIT_SECONDS: '5.5' })).toThrow()
    for (const max_wait_seconds of [-1, 0.1, Infinity]) {
        expect(hamletTools.message_to.safeParse({ target: { agent_id: 'id' }, text: 'ok', max_wait_seconds }).success).toBe(false)
    }
    send('old', 0)
    hub.close()
    const legacy = new Database(join(directory, 'test.db'))
    legacy.exec('DROP TABLE hamlet_message_deliveries')
    legacy.close()
    restart()
    expect(due()).toBe(start + 30 * minute)
    const shared = (db as unknown as { db: Database }).db
    db = new HamletStore(shared, deliveryPolicy({ HAMLET_MESSAGE_MAX_WAIT_SECONDS: '17' }))
    expect(due()).toBe(start + 17_000)
    db = new HamletStore(shared, deliveryPolicy({ HAMLET_MESSAGE_TIMEOUT_ENABLED: '0' }))
    send('urgent', 1, 'urgent')
    expect(due()).toBeUndefined()
    expect(db.claimDue(child.id, start + 60 * minute)).toBeNull()
    expect(db.claim(child.id)?.events.map(e => e.text)).toEqual(['old', 'urgent'])
})

test('scheduler advances the wake-up, skips offline agents and backs off unresolved work', async () => {
    let now = start
    let active = false
    let resume!: () => void
    const nudge = mock(() => new Promise<void>(resolve => { resume = resolve }))
    const scheduler = new MessageScheduler(db.deliveries, () => active, nudge, () => now)
    try {
        send('normal', 0)
        scheduler.start()
        send('high', 5, 'high')
        now += 10 * minute
        scheduler.schedule()
        expect(nudge).not.toHaveBeenCalled()
        active = true
        scheduler.schedule()
        scheduler.schedule()
        expect(nudge).toHaveBeenCalledTimes(1)
        resume()
        await Bun.sleep(0)
        now += 1999
        scheduler.schedule()
        expect(nudge).toHaveBeenCalledTimes(1)
        now++
        scheduler.schedule()
        expect(nudge).toHaveBeenCalledTimes(2)
        resume()
    } finally { scheduler.stop() }
})

test('authenticated group receipts are per recipient and sender-only, ack is explicit and idempotent', async () => {
    const peer = create('peer', parent)
    const outsider = create('outsider', undefined, 'beta')
    const group = db.createGroup(parent, 'group', [child.id, peer.id], true).id
    const service = new HamletService(db, { handleRealtimeEvent() {} } as unknown as SyncEngine, {} as never)
    const app = hamletRoutes(() => ({ hamlet: service }) as SyncEngine)
    const call = (actor: Agent, path: string, body: unknown = {}) => app.request('/' + path, {
        method: 'POST', headers: { Authorization: 'Bearer ' + actor.token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
    db.addAttachment('file', parent.id, 'file.txt', 'text/plain', 42)
    const msg = { target: { group_id: group }, request_id: 'first', priority: 'urgent', files: [{ attachment_id: 'file' }] }
    const out = await (await call(parent, 'tool/message_to', msg)).json() as { event_id: number }
    expect((await call(parent, 'tool/message_to', { ...msg, priority: 'low' })).status).toBe(200)
    expect((await call(child, 'tool/message_ack', out)).status).toBe(400)
    for (const actor of [child, peer, outsider]) expect((await call(actor, 'tool/message_status', out)).status).toBe(400)
    db.updateGroup(parent, group, [], [peer.id])
    const [a, b] = await Promise.all([call(child, 'inbox/due'), call(child, 'inbox/due')])
    const batch = await a.json() as { id: string }
    expect(await b.json()).toEqual(batch)
    expect(batch).toMatchObject({ events: [{ seq: out.event_id, files: msg.files }] })
    await call(outsider, 'inbox/delivered/' + batch.id)
    expect((await call(child, 'tool/message_ack', out)).status).toBe(400)
    await call(child, 'inbox/delivered/' + encodeURIComponent(batch.id))
    expect((await call(child, 'tool/message_ack', out)).status).toBe(200)
    expect((await call(child, 'tool/message_ack', out)).status).toBe(200)
    expect((await call(peer, 'tool/message_ack', out)).status).toBe(400)
    expect(await (await call(parent, 'tool/message_status', out)).json()).toMatchObject({
        event_id: out.event_id, recipients: expect.arrayContaining([
            expect.objectContaining({ agent_id: child.id, status: 'acknowledged', timeout_push: true }),
            expect.objectContaining({ agent_id: peer.id, status: 'queued', priority: 'urgent' }),
        ]),
    })
})
