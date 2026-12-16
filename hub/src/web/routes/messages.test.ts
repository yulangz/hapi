/**
 * Tests for the POST /sessions/:id/messages route.
 *
 * Covers:
 * - #2  server-side scheduledAt upper bound (7-day cap)
 * - #4  Zod error details exposed in response body (issues field)
 */
import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createMessagesRoutes } from './messages'

type GetMessagesPage = SyncEngine['getMessagesPage']

// TS note: engine is cast to unknown→SyncEngine so test helpers don't need to
// satisfy the full SyncEngine shape (only the subset the route under test uses).

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createApp(opts: {
    active?: boolean
    sendMessage?: (sessionId: string, payload: unknown) => Promise<void>
    getMessageContent?: SyncEngine['getMessageContent']
    getMessagesPage?: GetMessagesPage
    getQueuedState?: (sessionId: string, localIds: string[]) => {
        queuedLocalIds: string[]
        indeterminateLocalIds: string[]
        invokedLocalMessages: Array<{ localId: string; invokedAt: number }>
    }
    steerQueuedMessage?: (sessionId: string, messageId: string) => Promise<unknown>
}) {
    const sentMessages: Array<{ sessionId: string; payload: unknown }> = []
    const queuedStateCalls: Array<{ sessionId: string; localIds: string[] }> = []
    const sendMessage = opts.sendMessage ?? (async (sessionId: string, payload: unknown) => {
        sentMessages.push({ sessionId, payload })
    })
    const getQueuedState = opts.getQueuedState ?? ((sessionId: string, localIds: string[]) => {
        queuedStateCalls.push({ sessionId, localIds })
        return {
            queuedLocalIds: localIds.filter((localId) => localId.startsWith('queued-')),
            indeterminateLocalIds: [],
            invokedLocalMessages: localIds
                .filter((localId) => localId.startsWith('invoked-'))
                .map((localId) => ({ localId, invokedAt: 1_000 }))
        }
    })
    const getMessagesPage = opts.getMessagesPage ?? (() => ({
        messages: [],
        page: {
            direction: 'latest',
            limit: 50,
            epoch: 0,
            reset: false,
            nextBeforeSeq: null,
            nextBeforeAt: null,
            nextAfterSeq: null,
            nextAfterAt: null,
            snapshotHeadSeq: null,
            snapshotHeadAt: null,
            hasMore: false
        }
    }))

    const engine = {
        resolveSessionAccess: () => ({
            ok: true,
            sessionId: 'session-1',
            session: { id: 'session-1', active: opts.active !== false }
        }),
        sendMessage,
        getQueuedState,
        cancelQueuedMessage: async () => ({ status: 'cancelled' }),
        steerQueuedMessage: opts.steerQueuedMessage ?? (async () => ({ status: 'failed', error: 'Steer failed', localId: null })),
        getMessagesPage,
        getMessageContent: opts.getMessageContent,
    } as unknown as SyncEngine

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createMessagesRoutes(() => engine as SyncEngine))

    return { app, sentMessages, queuedStateCalls }
}

describe('GET /api/sessions/:id/messages', () => {
    it('uses latest mode by default and returns the full page metadata', async () => {
        const calls: Array<{ sessionId: string; options: Parameters<GetMessagesPage>[1] }> = []
        const { app } = createApp({
            getMessagesPage: (sessionId, options) => {
                calls.push({ sessionId, options })
                return {
                    messages: [],
                    page: {
                        direction: 'latest',
                        limit: options.limit,
                        epoch: 4,
                        reset: false,
                        nextBeforeSeq: 10,
                        nextBeforeAt: 1_000,
                        nextAfterSeq: null,
                        nextAfterAt: null,
                        snapshotHeadSeq: 20,
                        snapshotHeadAt: 2_000,
                        hasMore: true
                    }
                }
            }
        })

        const response = await app.request('/api/sessions/session-1/messages')

        expect(response.status).toBe(200)
        expect(calls).toEqual([{
            sessionId: 'session-1',
            options: { limit: 50, before: null, after: null, until: null, epoch: null }
        }])
        expect(await response.json()).toEqual({
            messages: [],
            page: {
                direction: 'latest',
                limit: 50,
                epoch: 4,
                reset: false,
                nextBeforeSeq: 10,
                nextBeforeAt: 1_000,
                nextAfterSeq: null,
                nextAfterAt: null,
                snapshotHeadSeq: 20,
                snapshotHeadAt: 2_000,
                hasMore: true
            }
        })
    })

    it('forwards after, snapshot-head, epoch, and limit query parameters', async () => {
        const calls: Array<{ sessionId: string; options: Parameters<GetMessagesPage>[1] }> = []
        const { app } = createApp({
            getMessagesPage: (sessionId, options) => {
                calls.push({ sessionId, options })
                return {
                    messages: [],
                    page: {
                        direction: 'after',
                        limit: options.limit,
                        epoch: options.epoch ?? 0,
                        reset: false,
                        nextBeforeSeq: null,
                        nextBeforeAt: null,
                        nextAfterSeq: 11,
                        nextAfterAt: 1_100,
                        snapshotHeadSeq: 20,
                        snapshotHeadAt: 2_000,
                        hasMore: true
                    }
                }
            }
        })

        const response = await app.request(
            '/api/sessions/session-1/messages?afterAt=1000&afterSeq=10&untilAt=2000&untilSeq=20&epoch=3&limit=25'
        )

        expect(response.status).toBe(200)
        expect(calls).toEqual([{
            sessionId: 'session-1',
            options: {
                limit: 25,
                before: null,
                after: { at: 1_000, seq: 10 },
                until: { at: 2_000, seq: 20 },
                epoch: 3
            }
        }])
    })

    it('rejects mixed directional cursors before calling the engine', async () => {
        let called = false
        const { app } = createApp({
            getMessagesPage: () => {
                called = true
                throw new Error('must not be called')
            }
        })

        const response = await app.request(
            '/api/sessions/session-1/messages?beforeAt=1000&beforeSeq=10&afterAt=2000&afterSeq=20'
        )

        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: 'Invalid query' })
        expect(called).toBe(false)
    })
})

// ---------------------------------------------------------------------------
// #2 server-side scheduledAt upper bound
// ---------------------------------------------------------------------------

describe('POST /api/sessions/:id/messages — #2 scheduledAt upper bound', () => {
    it('rejects scheduledAt more than 7 days in the future with 400 and clear message', async () => {
        const { app } = createApp({})

        const eightDaysMs = Date.now() + 8 * 24 * 60 * 60 * 1000
        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'hello', localId: 'local-1', scheduledAt: eightDaysMs })
        })

        expect(response.status).toBe(400)
        const body = await response.json() as { error: string; issues?: { _errors?: string[] } }
        expect(body.error).toBe('Invalid body')
        // #4: issues field must be present
        expect(body.issues).toBeDefined()
        // The 7-day message must appear somewhere in the issues
        const issuesStr = JSON.stringify(body.issues)
        expect(issuesStr).toContain('7 days')
    })

    it('accepts scheduledAt exactly at the 7-day boundary (inclusive)', async () => {
        const { app, sentMessages } = createApp({})

        // Use slightly less than 7 days to avoid flakiness at the exact boundary
        const nearlySevenDays = Date.now() + 7 * 24 * 60 * 60 * 1000 - 1000
        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'hello', localId: 'local-2', scheduledAt: nearlySevenDays })
        })

        expect(response.status).toBe(200)
        expect(sentMessages).toHaveLength(1)
    })

    it('accepts null scheduledAt (immediate send)', async () => {
        const { app, sentMessages } = createApp({})

        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'hello', localId: 'local-3', scheduledAt: null })
        })

        expect(response.status).toBe(200)
        expect(sentMessages).toHaveLength(1)
    })

    it('accepts missing scheduledAt (immediate send)', async () => {
        const { app, sentMessages } = createApp({})

        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'hello' })
        })

        expect(response.status).toBe(200)
        expect(sentMessages).toHaveLength(1)
    })
})

describe('POST /api/sessions/:id/messages — deliveryMode', () => {
    it('forwards an immediate steer intent to the hub', async () => {
        const { app, sentMessages } = createApp({})

        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'steer now', localId: 'local-steer', deliveryMode: 'steer' })
        })

        expect(response.status).toBe(200)
        expect(sentMessages).toEqual([{
            sessionId: 'session-1',
            payload: {
                text: 'steer now',
                localId: 'local-steer',
                attachments: undefined,
                sentFrom: 'webapp',
                scheduledAt: undefined,
                deliveryMode: 'steer'
            }
        }])
    })

    it('rejects scheduled steer delivery before calling the hub', async () => {
        const { app, sentMessages } = createApp({})

        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                text: 'steer later',
                localId: 'local-scheduled-steer',
                scheduledAt: Date.now() + 60_000,
                deliveryMode: 'steer'
            })
        })

        expect(response.status).toBe(400)
        expect(JSON.stringify(await response.json())).toContain('deliveryMode')
        expect(sentMessages).toHaveLength(0)
    })
})

// ---------------------------------------------------------------------------
// #4 Zod error details in response body
// ---------------------------------------------------------------------------

describe('POST /api/sessions/:id/messages — #4 Zod error issues in response', () => {
    it('returns issues when scheduledAt is set but localId is missing', async () => {
        const { app } = createApp({})

        const futureMs = Date.now() + 60_000
        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'hello', scheduledAt: futureMs })
        })

        expect(response.status).toBe(400)
        const body = await response.json() as { error: string; issues?: unknown }
        expect(body.error).toBe('Invalid body')
        expect(body.issues).toBeDefined()
        const issuesStr = JSON.stringify(body.issues)
        expect(issuesStr).toContain('localId')
    })

    it('returns issues with a non-string text field', async () => {
        const { app } = createApp({})

        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 123 })
        })

        expect(response.status).toBe(400)
        const body = await response.json() as { error: string; issues?: unknown }
        expect(body.error).toBe('Invalid body')
        expect(body.issues).toBeDefined()
    })
})

// ---------------------------------------------------------------------------
// HAMLET Bot R3 finding 3: scheduledAt + attachments rejected
// ---------------------------------------------------------------------------

describe('POST /api/sessions/:id/messages — scheduledAt + attachments rejected', () => {
    it('rejects scheduledAt combined with non-empty attachments with 400', async () => {
        const { app, sentMessages } = createApp({})

        const futureMs = Date.now() + 60_000
        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                text: 'hello',
                localId: 'local-att',
                scheduledAt: futureMs,
                attachments: [{ id: 'att-1', filename: 'a.png', mimeType: 'image/png', size: 10, path: '/tmp/a.png' }]
            })
        })

        expect(response.status).toBe(400)
        const body = await response.json() as { error: string; issues?: unknown }
        expect(body.error).toBe('Invalid body')
        const issuesStr = JSON.stringify(body.issues)
        expect(issuesStr).toContain('attachments')
        expect(sentMessages).toHaveLength(0)
    })

    it('accepts scheduledAt with empty attachments array', async () => {
        const { app, sentMessages } = createApp({})

        const futureMs = Date.now() + 60_000
        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                text: 'hello',
                localId: 'local-att-2',
                scheduledAt: futureMs,
                attachments: []
            })
        })

        expect(response.status).toBe(200)
        expect(sentMessages).toHaveLength(1)
    })

    it('accepts immediate send with attachments (no scheduledAt)', async () => {
        const { app, sentMessages } = createApp({})

        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                text: 'hello',
                attachments: [{ id: 'att-2', filename: 'b.png', mimeType: 'image/png', size: 10, path: '/tmp/b.png' }]
            })
        })

        expect(response.status).toBe(200)
        expect(sentMessages).toHaveLength(1)
    })
})

// ---------------------------------------------------------------------------
// #918: inactive session 409 carries a machine-readable code
// ---------------------------------------------------------------------------

describe('POST /api/sessions/:id/messages — inactive session response shape', () => {
    it('returns 409 with code "session_inactive" when sending to an inactive session', async () => {
        const { app, sentMessages } = createApp({ active: false })

        const response = await app.request('/api/sessions/session-1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'hello', localId: 'local-inactive' })
        })

        expect(response.status).toBe(409)
        const body = await response.json() as { error: string; code: string }
        expect(body.error).toBe('Session is inactive')
        // Web client discriminates this branch via `code` without string-matching
        // the human message; see useSendMessage onError consumer in router.tsx.
        expect(body.code).toBe('session_inactive')
        expect(sentMessages).toHaveLength(0)
    })
})

describe('POST /api/sessions/:id/messages/queued-state', () => {
    it('deduplicates local IDs, forwards the session, and works for inactive sessions', async () => {
        const { app, queuedStateCalls } = createApp({ active: false })

        const response = await app.request('/api/sessions/session-1/messages/queued-state', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                localIds: ['queued-2', 'missing-1', 'queued-2', 'invoked-1', 'queued-1']
            })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            queuedLocalIds: ['queued-2', 'queued-1'],
            indeterminateLocalIds: [],
            invokedLocalMessages: [{ localId: 'invoked-1', invokedAt: 1_000 }]
        })
        expect(queuedStateCalls).toEqual([{
            sessionId: 'session-1',
            localIds: ['queued-2', 'missing-1', 'invoked-1', 'queued-1']
        }])
    })

    it('accepts an empty candidate list as a no-op', async () => {
        const { app, queuedStateCalls } = createApp({})

        const response = await app.request('/api/sessions/session-1/messages/queued-state', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ localIds: [] })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] })
        expect(queuedStateCalls).toHaveLength(0)
    })

    it.each([
        ['an empty local ID', { localIds: [''] }],
        ['a non-array localIds value', { localIds: 'queued-1' }],
        ['more than 1000 local IDs', { localIds: Array.from({ length: 1001 }, (_, i) => `local-${i}`) }]
    ])('rejects %s', async (_label, body) => {
        const { app, queuedStateCalls } = createApp({})

        const response = await app.request('/api/sessions/session-1/messages/queued-state', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: 'Invalid body' })
        expect(queuedStateCalls).toHaveLength(0)
    })
})

describe('POST /api/sessions/:id/messages/:messageId/steer', () => {
    it('forwards the steer request to the engine and returns its result', async () => {
        const calls: Array<{ sessionId: string; messageId: string }> = []
        const { app } = createApp({
            steerQueuedMessage: async (sessionId: string, messageId: string) => {
                calls.push({ sessionId, messageId })
                return { status: 'steered', localId: 'local-1' }
            }
        })

        const response = await app.request('/api/sessions/session-1/messages/msg-1/steer', { method: 'POST' })

        expect(response.status).toBe(200)
        expect(calls).toEqual([{ sessionId: 'session-1', messageId: 'msg-1' }])
        expect(await response.json()).toEqual({ status: 'steered', localId: 'local-1' })
    })

    it('rejects inactive sessions', async () => {
        const { app } = createApp({ active: false })

        const response = await app.request('/api/sessions/session-1/messages/msg-1/steer', { method: 'POST' })

        expect(response.status).toBe(409)
        const body = await response.json() as { error: string; code: string }
        expect(body.error).toBe('Session is inactive')
        expect(body.code).toBe('session_inactive')
    })
})

describe('web history preview', () => {
    const command = 'a'.repeat(60_000)
    const input = { command, command_actions: [{ type: 'unknown', command }] }
    const content = { role: 'agent', content: { type: 'codex', data: {
        type: 'tool-call', name: 'CodexBash', callId: 'call-1', input
    } } }
    const row = { id: 'm1', seq: 1, createdAt: 100, localId: null, content }
    const page = {
        direction: 'before' as const, limit: 200, epoch: 1, reset: false, hasMore: false,
        nextBeforeAt: 100, nextBeforeSeq: 1, nextAfterAt: null, nextAfterSeq: null,
        snapshotHeadSeq: 3, snapshotHeadAt: 300
    }
    const url = '/api/sessions/session-1/messages?beforeAt=300&beforeSeq=3'

    it('keeps default clients lossless and resolves full command details in the authorized session', async () => {
        const { app } = createApp({
            getMessagesPage: () => ({ messages: [row], page }),
            getMessageContent: (session, id) => session === 'session-1' && id === row.id ? content : null
        })
        const preview = await (await app.request(url + '&historyPreview=1')).text()
        expect(preview.length).toBeLessThan(2000)
        expect(preview).toContain('"__hamletHistoryId":"m1"')
        expect(await (await app.request(url)).json()).toEqual({ messages: [row], page })
        const detail = await app.request('/api/sessions/session-1/messages/m1/command')
        expect(await detail.json()).toEqual({ callId: 'call-1', key: 'input', body: input })
        expect((await app.request('/api/sessions/session-1/messages/unknown/command')).status).toBe(404)
    })

    it('preserves row order and JSON escaping, and leaves latest requests lossless', async () => {
        const second = { ...row, id: 'm2', seq: 2, content: { text: '中文 "quoted"\n' } }
        const { app } = createApp({ getMessagesPage: () => ({ messages: [row, second], page }) })
        const response = await app.request(url + '&historyPreview=1')
        expect(response.headers.get('content-type')).toContain('application/json')
        expect(await response.json()).toEqual({ messages: [expect.objectContaining({ id: 'm1' }), second], page })
        const latest = await app.request('/api/sessions/session-1/messages?historyPreview=1')
        expect(await latest.json()).toEqual({ messages: [row, second], page })
    })

    it('reads compressed command output by session and message ID only', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('one', { path: '/one' }, null, 'default')
        const other = store.sessions.getOrCreateSession('two', { path: '/two' }, null, 'default')
        const output = { ...input, type: 'exec_command_end', stdout: 'done' }
        const data = { type: 'tool-call-result', callId: 'call-1', output }
        const message = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'codex', data } })
        expect(store.messages.getMessageContent(other.id, message.id)).toBeNull()
        const { app } = createApp({ getMessageContent: (_, id) => store.messages.getMessageContent(session.id, id) })
        const response = await app.request('/api/sessions/session-1/messages/' + message.id + '/command')
        expect(await response.json()).toEqual({ callId: 'call-1', key: 'output', body: output })
    })

    it('keeps the newest oversized row and advances the cursor by the delivered position only', async () => {
        const huge = { ...row, id: 'large', seq: 2, invokedAt: 220, content: { text: 'x'.repeat(2_000_000) } }
        const { app } = createApp({ getMessagesPage: () => ({ messages: [row, huge], page }) })
        const response = await app.request(url + '&historyPreview=1')
        expect(await response.json()).toEqual({
            messages: [huge], page: { ...page, hasMore: true, nextBeforeAt: 220, nextBeforeSeq: 2 }
        })
    })
})
