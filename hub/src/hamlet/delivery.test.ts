import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentConfig, hamletTools, type HamletBatch } from '@hamlet/protocol/hamlet'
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
function send(text: string, minutes: number, priority?: 'low' | 'normal' | 'high' | 'urgent') {
    return db.send(parent, { target: { agent_id: child.id }, text, images: [], request_id: text, priority },
        start + minutes * minute).event_id!
}
function due() { return db.deliveries.deadlines().get(child.id) }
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
    expect(db.claimDue(child.id, now)).toEqual(snapshot)
    send('E', 11, 'low')
    const target = { thread_id: 'thread', turn_id: 'long' }
    expect(db.deliveries.pin(child.id, snapshot.id, target)).toBe(true)
    restart()
    db.release(child.id, snapshot.id)
    expect(db.claimDue(child.id, now + minute)).toEqual({ id: snapshot.id, events: [], reconcile_only: true, uncertain: true, target })
    expect(db.claim(child.id)?.id).toBe(snapshot.id)
    expect(db.confirmInbox(child.id, snapshot.id, now + minute)).toHaveLength(4)
    expect(db.confirmInbox(child.id, snapshot.id, now + 2 * minute)).toHaveLength(0)
    expect(db.batchEvents(child.id, snapshot.id)).toEqual(snapshot.events)
    expect(due()).toBeUndefined()
    expect(db.claim(child.id)?.events.map(e => e.text)).toEqual(['timer', 'E'])
    expect(db.batchEvents(child.id, snapshot.id)).toEqual([])
})

test('chat retains priority after an idle ACK or a confirmed steer, without duplicating history', () => {
    for (const mode of ['idle', 'busy']) {
        const seq = send(mode, 0, 'urgent')
        const at = start + minute
        const batch = mode === 'idle' ? db.claim(child.id)! : db.claimDue(child.id, at)!
        if (mode === 'idle') db.recordInputs(child.id, batch.events)
        db.confirmInbox(child.id, batch.id, at)
        db.confirmInbox(child.id, batch.id, at)
        db.ack(child.id, batch.id)
        restart()
        const rows = hub.messages.getMessages(child.id, 100).filter(row => row.localId === 'hamlet-event:' + seq)
        expect(rows).toHaveLength(1)
        expect(rows[0].content).toMatchObject({ meta: { hamlet: { kind: 'message', priority: 'urgent' } } })
    }
})

test('persistent cooldown constrains normal only, high waits five minutes and urgent bypasses it', () => {
    // Shorten normal globally so the cooldown is observable.
    const shortNormal = () => new HamletStore((hub as unknown as { db: Database }).db,
        deliveryPolicy({ HAMLET_MESSAGE_MAX_WAIT_SECONDS: '60' }))
    db = shortNormal()
    send('one', 0, 'urgent')
    const push = (minutes: number) => {
        const at = start + minutes * minute
        const snapshot = db.claimDue(child.id, at)!
        db.confirmInbox(child.id, snapshot.id, at)
        return snapshot.events.map(e => e.text)
    }
    expect(push(0)).toEqual(['one'])
    expect(db.pending()).toEqual([])
    expect(db.claim(child.id)).toBeNull()
    send('two', 1, 'normal')
    restart()
    db = shortNormal()
    expect(due()).toBe(start + 15 * minute)
    send('three', 2, 'high')
    expect(due()).toBe(start + 7 * minute)
    expect(push(7)).toEqual(['two', 'three'])
    send('four', 8, 'urgent')
    expect(push(8)).toEqual(['four'])
    send('five', 9, 'normal')
    expect(due()).toBe(start + 23 * minute)
    const natural = db.claim(child.id)!
    db.confirmInbox(child.id, natural.id, start + 9 * minute)
    expect(due()).toBeUndefined()
    // Long-running natural input still appears in agent_list, but does not
    // obstruct a subsequent due snapshot before idle ACK.
    send('six', 10, 'normal')
    expect(due()).toBe(start + 23 * minute)
    expect(push(23)).toEqual(['six'])
    expect(db.batchEvents(child.id, natural.id)).toEqual(natural.events)
    db.ack(child.id, natural.id)
    expect(db.claim(child.id)).toBeNull()
})

test('pinned deadline survives restart and unlocks later urgent mail and a timer only on matching negative evidence', () => {
    send('first', 0, 'urgent')
    const original = db.claimDue(child.id, start)!
    const target = { thread_id: 'thread', turn_id: 'busy' }
    expect(db.deliveries.pin(child.id, original.id, target)).toBe(true)
    expect(db.deliveries.pin(child.id, original.id, target)).toBe(false)
    expect(db.deliveries.pin(child.id, original.id, { ...target, turn_id: 'other' })).toBe(false)
    db.addTimer(child.id, 1, null, 'timer')
    db.fire(1)
    send('later', 1, 'urgent')
    restart()
    const held: HamletBatch = { id: original.id, target, events: [], uncertain: true, reconcile_only: true }
    for (const stale of [undefined, { ...target, thread_id: 'wrong' }, { ...target, turn_id: 'wrong' }]) {
        db.release(child.id, original.id, stale)
        expect(db.claim(child.id)).toEqual(held)
        expect(db.claimDue(child.id, start + minute)).toEqual(held)
    }
    db.release(child.id, original.id, target)
    const next = db.claim(child.id)!
    expect(next.id).not.toBe(original.id)
    expect(next.events.map(e => e.text)).toEqual(['first', 'timer', 'later'])
    db.release(child.id, original.id, target)
    expect(db.confirmInbox(child.id, original.id, start + minute)).toEqual([])
    expect(db.claim(child.id)).toEqual(next)
    db.ack(child.id, next.id)
    expect(db.pending()).toEqual([])
})

test('confirmed urgent pushes debounce per recipient across restart and include the whole next snapshot', () => {
    send('urgent-1', 0, 'urgent')
    const first = db.claimDue(child.id, start)!
    const target = { thread_id: 'thread', turn_id: 'turn' }
    expect(db.deliveries.pin(child.id, first.id, target)).toBe(true)
    expect(db.confirmInbox(child.id, first.id, start)).toHaveLength(1)
    db.release(child.id, first.id, target)
    send('normal', 0)
    send('urgent-2', 0, 'urgent')
    send('low', 0, 'low')
    restart()
    expect(db.confirmInbox(child.id, first.id, start + 3000)).toHaveLength(0)
    const peer = create('peer', parent)
    db.send(parent, { target: { agent_id: peer.id }, text: 'peer', images: [], priority: 'urgent' }, start)
    expect(db.claimDue(peer.id, start)?.events.map(e => e.text)).toEqual(['peer'])
    send('urgent-3', 0, 'urgent')
    expect(due()).toBe(start + 5000)
    expect(db.claimDue(child.id, start + 4999)).toBeNull()
    const second = db.claimDue(child.id, start + 5000)!
    expect(second.events.map(e => e.text)).toEqual(['normal', 'urgent-2', 'low', 'urgent-3'])
    expect(db.confirmInbox(child.id, second.id, start + 5000)).toHaveLength(4)
    send('urgent-4', 0, 'urgent')
    expect(db.claim(child.id)?.events.map(e => e.text)).toEqual(['urgent-4'])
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
    expect(hamletTools.message_to.safeParse({ target: { agent_id: 'id' }, text: 'ok', priority: 'medium' }).success).toBe(false)
    send('old', 0)
    hub.close()
    const legacy = new Database(join(directory, 'test.db'))
    legacy.exec('DROP TABLE hamlet_message_queue; DROP TABLE hamlet_message_cooldowns')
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

test('group claims preserve attachments, idempotency, membership snapshots and recipient isolation', async () => {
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
    expect(await (await call(parent, 'tool/message_to', { ...msg, priority: 'low' })).json()).toEqual({ duplicate: true })
    expect((await call(outsider, 'tool/message_to', msg)).status).toBe(400)
    db.updateGroup(parent, group, [], [peer.id])
    const [a, b] = await Promise.all([call(child, 'inbox/due'), call(child, 'inbox/due')])
    const batch = await a.json() as { id: string }
    expect(await b.json()).toEqual(batch)
    expect(batch).toMatchObject({ events: [{ seq: out.event_id, files: msg.files }] })
    const target = { thread_id: 'thread', turn_id: 'turn' }
    const pin = 'inbox/pin/' + batch.id
    expect(await (await call(outsider, pin, target)).json()).toEqual({ ok: false })
    const pins = await Promise.all([call(child, pin, target), call(child, pin, target)])
    expect(await Promise.all(pins.map(r => r.json()))).toEqual(expect.arrayContaining([{ ok: true }, { ok: false }]))
    await call(outsider, 'inbox/delivered/' + batch.id)
    expect(await (await call(child, 'inbox/due')).json()).toEqual({ id: batch.id, target, events: [], uncertain: true, reconcile_only: true })
    await call(child, 'inbox/delivered/' + encodeURIComponent(batch.id))
    expect(await (await call(child, 'inbox/due')).json()).toBeNull()
    expect(await (await call(child, 'inbox')).json()).toBeNull()
    expect(await (await call(peer, 'inbox/due')).json()).toMatchObject({ events: [{ seq: out.event_id, files: msg.files }] })
    expect(await (await call(outsider, 'inbox/due')).json()).toBeNull()
})
