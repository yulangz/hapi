import type { Database } from 'bun:sqlite'
import type { OutgoingMessage } from '@hamlet/protocol/hamlet'
import type { z } from 'zod'

type Timing = Pick<z.output<typeof OutgoingMessage>, 'priority' | 'max_wait_seconds'>

export function deliveryPolicy(env: NodeJS.ProcessEnv = process.env) {
    function seconds(key: string, fallback: number) {
        const value = env[key]
        if (value === undefined) return fallback
        if (!/^\d+$/.test(value) || Number(value) > 2_147_483_647) throw new Error('Invalid seconds for ' + key)
        return Number(value)
    }
    const enabled = env.HAMLET_MESSAGE_TIMEOUT_ENABLED ?? 'true'
    if (!/^(true|false|1|0)$/i.test(enabled)) throw new Error('Invalid HAMLET_MESSAGE_TIMEOUT_ENABLED')
    return {
        enabled: /^(1|true)$/i.test(enabled),
        normal: seconds('HAMLET_MESSAGE_MAX_WAIT_SECONDS', 1800),
        high: seconds('HAMLET_MESSAGE_HIGH_WAIT_SECONDS', 300),
        cooldown: seconds('HAMLET_MESSAGE_COOLDOWN_SECONDS', 900),
    }
}

// Additive, like the handoff tables. Only pending mail can be backfilled:
// a historical transcript row alone is not evidence of native consumption.
export const deliverySchema = `
CREATE TABLE IF NOT EXISTS hamlet_message_deliveries (
    agent TEXT NOT NULL REFERENCES hamlet_agents ON DELETE CASCADE,
    event INTEGER NOT NULL REFERENCES hamlet_events ON DELETE CASCADE,
    priority TEXT NOT NULL DEFAULT 'normal', wait_seconds INTEGER,
    batch TEXT, delivered_at INTEGER, acknowledged_at INTEGER, uncertain INTEGER NOT NULL DEFAULT 0,
    timeout_push INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent,event)
);
CREATE INDEX IF NOT EXISTS hamlet_delivery_pending ON hamlet_message_deliveries(agent,event)
    WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS hamlet_delivery_event ON hamlet_message_deliveries(event);
CREATE INDEX IF NOT EXISTS hamlet_delivery_batch ON hamlet_message_deliveries(agent,batch);
CREATE INDEX IF NOT EXISTS hamlet_delivery_cooldown ON hamlet_message_deliveries(agent,delivered_at)
    WHERE timeout_push=1;
INSERT OR IGNORE INTO hamlet_message_deliveries(agent,event)
    SELECT i.agent,i.event FROM hamlet_inbox i JOIN hamlet_events e ON e.seq=i.event WHERE e.kind='message';
`

type Pending = { agent: string; event: number; priority: NonNullable<Timing['priority']>; wait_seconds: number | null
    created_at: number; last_push: number | null }

export class MessageDeliveries {
    constructor(private readonly db: Database, readonly policy = deliveryPolicy()) {}

    add(agent: string, event: number, timing: Timing) {
        this.db.run(`INSERT INTO hamlet_message_deliveries(agent,event,priority,wait_seconds) VALUES(?,?,?,?)`,
            [agent, event, timing.priority ?? 'normal', timing.max_wait_seconds ?? null])
    }

    // Re-evaluate unclaimed mail with the current Hub policy after restart.
    deadlines(agent?: string): Map<string, number> {
        const next = new Map<string, number>()
        if (!this.policy.enabled) return next
        const pending = this.db.query<Pending, [string | null]>(`
            SELECT i.agent,i.event,d.priority,d.wait_seconds,e.created_at,
                (SELECT MAX(delivered_at) FROM hamlet_message_deliveries WHERE agent=i.agent AND timeout_push=1) AS last_push
            FROM hamlet_inbox i JOIN hamlet_events e ON e.seq=i.event
            JOIN hamlet_message_deliveries d ON d.agent=i.agent AND d.event=i.event
            WHERE d.delivered_at IS NULL AND (?1 IS NULL OR i.agent=?1)
              AND NOT EXISTS (SELECT 1 FROM hamlet_handoffs h WHERE h.previous=i.agent AND h.incomplete=0)
        `).all(agent ?? null)
        for (const row of pending) {
            const seconds = row.wait_seconds ?? { urgent: 0, high: this.policy.high, normal: this.policy.normal, low: null }[row.priority]
            if (seconds === null) continue
            let due = row.created_at + seconds * 1000
            if (row.last_push !== null && (row.priority === 'normal' || row.priority === 'low')) {
                due = Math.max(due, row.last_push + this.policy.cooldown * 1000)
            }
            if (due < (next.get(row.agent) ?? Infinity)) next.set(row.agent, due)
        }
        return next
    }

    // The Runner can report a natural batch during a long turn. Its inbox
    // rows stay until idle ACK for turn inspection and the handoff barrier.
    confirm(agent: string, batch: string, now: number) {
        this.db.run(`UPDATE hamlet_message_deliveries SET delivered_at=?3, batch=?2, timeout_push=?4, uncertain=0
            WHERE agent=?1 AND delivered_at IS NULL AND event IN
            (SELECT event FROM hamlet_inbox WHERE agent=?1 AND batch=?2)`,
            [agent, batch, now, Number(batch.startsWith('hamlet:due:'))])
    }

    isUncertain(agent: string, batch: string) {
        return Boolean(this.db.query(`SELECT 1 FROM hamlet_inbox i JOIN hamlet_message_deliveries d
            ON d.agent=i.agent AND d.event=i.event WHERE i.agent=? AND i.batch=? AND d.uncertain=1 LIMIT 1`)
            .get(agent, batch))
    }

    uncertain(agent: string, batch: string) {
        this.db.run(`UPDATE hamlet_message_deliveries SET uncertain=1 WHERE agent=?1 AND delivered_at IS NULL
            AND event IN (SELECT event FROM hamlet_inbox WHERE agent=?1 AND batch=?2)`, [agent, batch])
    }

    acknowledge(agent: string, event: number, now: number) {
        const result = this.db.run(`UPDATE hamlet_message_deliveries SET acknowledged_at=COALESCE(acknowledged_at,?)
            WHERE agent=? AND event=? AND delivered_at IS NOT NULL`, [now, agent, event])
        if (!result.changes) throw new Error('Delivered message unavailable')
        return { event_id: event, status: 'acknowledged' }
    }

    status(sender: string, key: { event_id?: number; request_id?: string }, now: number) {
        const message = this.db.query<{ seq: number; created_at: number }, [string, number | null, string | null]>(`
            SELECT seq,created_at FROM hamlet_events WHERE source=? AND kind='message'
                AND (seq=? OR event_key=?) AND NOT EXISTS (SELECT 1 FROM hamlet_steers WHERE event=seq)
        `).get(sender, key.event_id ?? null, key.request_id ?? null)
        if (!message) throw new Error('Message unavailable')
        const recipients = this.db.query<{
            agent_id: string; priority: string; max_wait_seconds: number | null; delivered_at: number | null
            acknowledged_at: number | null; timeout_push: number; uncertain: number
        }, [number]>(`SELECT agent AS agent_id,priority,wait_seconds AS max_wait_seconds,delivered_at,acknowledged_at,
            timeout_push,uncertain FROM hamlet_message_deliveries WHERE event=? ORDER BY agent`).all(message.seq)
        return { event_id: message.seq, queued_at: message.created_at, recipients: recipients.map(row => ({
            ...row, timeout_push: Boolean(row.timeout_push), uncertain: Boolean(row.uncertain),
            queued_ms: Math.max(0, (row.delivered_at ?? now) - message.created_at),
            status: row.acknowledged_at !== null ? 'acknowledged' : row.delivered_at !== null ? 'delivered' : 'queued',
        })) }
    }
}

// A nudge contains no message content or turn control. The receiving Runner
// serializes it with idle pulls, then rechecks the deadline inside the claim.
export class MessageScheduler {
    private timer?: ReturnType<typeof setTimeout>
    private running = false
    private readonly pending = new Set<string>()
    private readonly completed = new Set<string>()
    private readonly retry = new Map<string, { at: number; delay: number }>()

    constructor(private readonly deliveries: MessageDeliveries,
        private readonly active: (agent: string) => boolean,
        private readonly nudge: (agent: string) => Promise<unknown>,
        private readonly now: () => number = Date.now) {}

    start() {
        this.running = true
        this.schedule()
    }
    stop() {
        this.running = false
        clearTimeout(this.timer)
    }

    confirmed(agent: string) {
        if (this.pending.has(agent)) this.completed.add(agent)
        this.retry.delete(agent)
        this.schedule()
    }

    schedule() {
        if (!this.running) return
        clearTimeout(this.timer)
        const now = this.now()
        let next = Infinity
        const deadlines = this.deliveries.deadlines()
        for (const agent of this.retry.keys()) if (!deadlines.has(agent)) this.retry.delete(agent)
        for (const [agent, due] of deadlines) {
            if (this.pending.has(agent) || !this.active(agent)) continue
            const at = Math.max(due, this.retry.get(agent)?.at ?? 0)
            if (at > now) {
                next = Math.min(next, at)
                continue
            }
            this.pending.add(agent)
            void this.nudge(agent).catch(error => {
                console.warn('[Hamlet] Inbox wake failed', agent, String(error))
            }).finally(() => {
                this.pending.delete(agent)
                if (!this.running) return
                // HTTP or RPC timeouts are not evidence of rejection. Leave
                // the original snapshot in place and back off even on a no-op.
                if (!this.completed.delete(agent)) {
                    const delay = Math.min((this.retry.get(agent)?.delay ?? 1000) * 2, 30_000)
                    this.retry.set(agent, { at: this.now() + delay, delay })
                }
                this.schedule()
            })
        }
        if (next !== Infinity) {
            this.timer = setTimeout(() => this.schedule(), Math.min(next - now, 2_147_483_647))
            this.timer.unref()
        }
    }
}
