import type { Database } from 'bun:sqlite'
import type { HamletSteerTarget, OutgoingMessage } from '@hamlet/protocol/hamlet'
import type { z } from 'zod'

type Priority = NonNullable<z.output<typeof OutgoingMessage>['priority']>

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

// Only live inbox rows need scheduling state. They follow ownership on
// handoff and disappear with the corresponding inbox entry at idle ACK.
export const deliverySchema = `
CREATE TABLE IF NOT EXISTS hamlet_message_queue (
    agent TEXT NOT NULL, event INTEGER NOT NULL, priority TEXT NOT NULL DEFAULT 'normal',
    state TEXT NOT NULL DEFAULT 'pending', target_thread TEXT, target_turn TEXT, PRIMARY KEY(agent,event),
    FOREIGN KEY(agent,event) REFERENCES hamlet_inbox(agent,event) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS hamlet_message_cooldowns (
    agent TEXT PRIMARY KEY REFERENCES hamlet_agents ON DELETE CASCADE, pushed_at INTEGER NOT NULL, urgent_at INTEGER
);
INSERT OR IGNORE INTO hamlet_message_queue(agent,event)
    SELECT i.agent,i.event FROM hamlet_inbox i JOIN hamlet_events e ON e.seq=i.event WHERE e.kind='message';
`

type Pending = { agent: string; priority: Priority; created_at: number; pushed_at: number | null; urgent_at: number | null }

export class MessageDeliveries {
    constructor(private readonly db: Database, private readonly policy = deliveryPolicy()) {}

    add(agent: string, event: number, priority: Priority = 'normal') {
        this.db.run('INSERT INTO hamlet_message_queue(agent,event,priority) VALUES(?,?,?)', [agent, event, priority])
    }

    deadlines(agent?: string): Map<string, number> {
        const next = new Map<string, number>()
        if (!this.policy.enabled) return next
        const pending = this.db.query<Pending, [string | null]>(`
            SELECT q.agent,q.priority,e.created_at,c.pushed_at,c.urgent_at
            FROM hamlet_message_queue q JOIN hamlet_events e ON e.seq=q.event
            LEFT JOIN hamlet_message_cooldowns c ON c.agent=q.agent
            WHERE q.state!='consumed' AND q.priority!='low' AND (?1 IS NULL OR q.agent=?1)
              AND NOT EXISTS (SELECT 1 FROM hamlet_handoffs h WHERE h.previous=q.agent AND h.incomplete=0)
        `).all(agent ?? null)
        for (const row of pending) {
            const seconds = row.priority === 'urgent' ? 0 : row.priority === 'high' ? this.policy.high : this.policy.normal
            let due = row.created_at + seconds * 1000
            // Bound repeated sampling cancellations, independently of normal cooldown.
            if (row.urgent_at !== null && row.priority === 'urgent') due = Math.max(due, row.urgent_at + 5000)
            if (row.pushed_at !== null && row.priority === 'normal') {
                due = Math.max(due, row.pushed_at + this.policy.cooldown * 1000)
            }
            if (due < (next.get(row.agent) ?? Infinity)) next.set(row.agent, due)
        }
        return next
    }

    confirm(agent: string, batch: string, now: number) {
        const { changes } = this.db.run(`UPDATE hamlet_message_queue SET state='consumed'
            WHERE agent=?1 AND state!='consumed' AND event IN
            (SELECT event FROM hamlet_inbox WHERE agent=?1 AND batch=?2)`, [agent, batch])
        if (!changes || !batch.startsWith('hamlet:due:')) return false
        this.db.run(`INSERT INTO hamlet_message_cooldowns(agent,pushed_at,urgent_at)
            VALUES(?1,?2,CASE WHEN EXISTS (
                SELECT 1 FROM hamlet_message_queue q JOIN hamlet_inbox i USING(agent,event)
                WHERE q.agent=?1 AND i.batch=?3 AND q.priority='urgent'
            ) THEN ?2 END)
            ON CONFLICT(agent) DO UPDATE SET pushed_at=excluded.pushed_at,
                urgent_at=COALESCE(excluded.urgent_at,urgent_at)`, [agent, now, batch])
        return true
    }

    // Before the native request, elect one submitter and pin its destination.
    // Even a lost response or replacement Runner must reconcile that exact turn.
    pin(agent: string, batch: string, target: HamletSteerTarget) {
        if (!batch.startsWith('hamlet:due:')) return false
        return this.db.run(`UPDATE hamlet_message_queue SET state='uncertain',target_thread=?3,target_turn=?4
            WHERE agent=?1 AND state='pending' AND event IN
            (SELECT event FROM hamlet_inbox WHERE agent=?1 AND batch=?2)`,
            [agent, batch, target.thread_id, target.turn_id]).changes > 0
    }

    unresolved(agent: string, batch: string) {
        return this.db.query<{ thread_id: string | null; turn_id: string | null }, [string, string]>(
            `SELECT q.target_thread AS thread_id,q.target_turn AS turn_id
            FROM hamlet_inbox i JOIN hamlet_message_queue q USING(agent,event)
            WHERE i.agent=? AND i.batch=? AND q.state='uncertain' LIMIT 1`).get(agent, batch)
    }

    uncertain(agent: string, batch: string) {
        // A due batch can only enter this state together with its target, via pin().
        if (batch.startsWith('hamlet:due:')) return
        this.db.run(`UPDATE hamlet_message_queue SET state='uncertain' WHERE agent=?1 AND state='pending'
            AND event IN (SELECT event FROM hamlet_inbox WHERE agent=?1 AND batch=?2)`, [agent, batch])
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
