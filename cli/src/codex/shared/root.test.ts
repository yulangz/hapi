import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState, Metadata } from '@/api/types';
import type { SessionBootstrapResult } from '@/agent/sessionFactory';
import { SharedCodexRoot, type RootHost } from './root';
import { codexPlanProposalId } from './plan';
import { HamletClient } from '@/hamlet/client';
import type { HamletBatch } from '@hamlet/protocol/hamlet';
import { RPC_METHODS } from '@hamlet/protocol/rpcMethods';

type NativeTurn = { id: string; status: string; items: unknown[] };

vi.mock('../codexAppServerClient', () => ({
    CodexAppServerClient: class {
        initialized = false;
        thread = { id: 'thread', historyMode: undefined as string | undefined, turns: [] as NativeTurn[] };
        settings: Record<string, unknown> = { model: 'mock', collaborationMode: { mode: 'default' } };
        queue: Array<{ id: string; clientUserMessageId: unknown; input: unknown }> = [];
        notify?: (method: string, params: unknown) => void;
        abandoned?: () => void;
        setNotificationHandler(handler: typeof this.notify) { this.notify = handler; }
        setTransportAbandonedHandler(handler: (() => void) | null) { this.abandoned = handler ?? undefined; }
        setServerRequestHandler() {}
        async connect() {}
        async initialize() { this.initialized = true; }
        isInitialized() { return this.initialized; }
        async disconnect() { this.initialized = false; }
        async request(method: string, params: Record<string, unknown> = {}) {
            if (method === 'thread/read' || method === 'thread/resume') return { ...this.settings, thread: structuredClone(this.thread) };
            if (method === 'thread/turns/list') {
                const turns = [...this.thread.turns];
                if (params.sortDirection === 'desc') turns.reverse();
                const start = Number(params.cursor ?? 0);
                const end = start + Number(params.limit);
                const data = turns.slice(start, end).map(turn => params.itemsView === 'full' ? turn : { ...turn, items: [] });
                return { data, nextCursor: end < turns.length ? String(end) : null };
            }
            if (method === 'thread/items/list') return { data: (this.thread.turns.find(turn => turn.id === params.turnId)?.items ?? []).map(item => ({ turnId: params.turnId, item })) };
            if (method === 'thread/list') return { data: [] };
            if (method === 'turn/interrupt' || method === 'turn/steer' || method === 'thread/queue/start') return {};
            if (method === 'thread/queue/list') return { data: this.queue };
            if (method === 'thread/queue/delete') {
                const index = this.queue.findIndex(entry => entry.id === params.queuedSubmissionId);
                if (index >= 0) this.queue.splice(index, 1);
                return { deleted: index >= 0 };
            }
            if (method === 'thread/settings/update') {
                this.settings = { ...this.settings, ...params };
                this.notify?.('thread/settings/updated', { threadId: 'thread', threadSettings: this.settings });
                return {};
            }
            if (method === 'thread/queue/add') {
                const entry = { id: `queued-${this.queue.length}`, clientUserMessageId: params.clientUserMessageId, input: params.input };
                this.queue.push(entry);
                return { queuedSubmission: entry };
            }
            throw new Error(`Unexpected request: ${method}`);
        }
    },
    isIndeterminateError: (e: unknown) => e instanceof Error && e.name === 'Indeterminate'
}));
vi.mock('../utils/buildHamletMcpBridge', () => ({ buildHamletMcpBridge: async () => ({
    mcpServers: {}, server: { stop() {} }
}) }));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
    try { for (const cleanup of cleanups.splice(0)) await cleanup(); }
    finally { vi.useRealTimers(); }
});

async function fixture(historyTurns: NativeTurn[] = [], keepAlive = vi.fn(), restored = false, priorTurns?: Record<string, string>) {
    const directory = await mkdtemp('/tmp/hamlet-shared-root-');
    let state: AgentState = { steeringActive: true };
    let metadata: Metadata = { path: directory, host: 'test', flavor: 'codex', ...(restored ? { codexSessionId: 'thread', conversationHistoryTurns: priorTurns } : {}) };
    let user!: (message: { content: { text: string } }, id: string) => void;
    let reconnect: (() => void) | null = null;
    let disconnect: (() => void) | undefined;
    const updateState = vi.fn((fn: (value: AgentState) => AgentState) => { state = fn(state); });
    const rpc = new Map<string, (raw: unknown) => Promise<unknown>>();
    const send = vi.fn();
    const session = {
        sessionId: 'sid', getMetadata: () => metadata,
        updateMetadata: (fn: (value: Metadata) => Metadata) => { metadata = fn(metadata); },
        updateAgentState: updateState, keepAlive,
        onUserMessage(fn: typeof user) { user = fn; }, onCancelQueuedMessage() {}, onRetryQueuedMessage() {},
        onReconnect: (fn: (() => void) | null, lost?: () => void) => { reconnect = fn; disconnect = lost; },
        rpcHandlerManager: { registerHandler: (name: string, handler: (raw: unknown) => Promise<unknown>) => rpc.set(name, handler) },
        sendSessionEvent() {}, sendAgentMessage: send, emitSessionReady() {},
        sendUserMessage() {}, emitMessagesConsumed() {}, emitSteerIndeterminate() {}, syncNativeQueuedMessage() {},
        sendSessionDeath() {}, async flush() {}, close() {}
    } as unknown as ApiSessionClient;
    const root = new SharedCodexRoot({ session, metadata, workingDirectory: directory } as SessionBootstrapResult, {
        directory, generation: 'test', endpoint: 'mock', settingsFor: () => undefined,
        create: async () => { throw new Error('Unexpected root creation'); },
        end: async () => { throw new Error('Unexpected root archive'); }
    } satisfies RootHost);
    cleanups.push(async () => { await root.close(false); await rm(directory, { recursive: true, force: true }); });
    await root.prepare();
    await root.bind('thread', { model: 'mock', thread: { turns: historyTurns } }, false);
    const native = root.client as unknown as {
        initialized: boolean;
        thread: { id: string; historyMode?: string; turns: NativeTurn[] };
        queue: Array<{ id: string; clientUserMessageId: string; input: unknown }>;
        notify(method: string, params: unknown): void;
        abandoned(): void;
    };
    return { root, native, rpc, send, user, metadata: () => metadata, state: () => state, updateState, disconnect: () => disconnect?.(), reconnect: () => reconnect?.() };
}

async function completePlan(f: Awaited<ReturnType<typeof fixture>>, status = 'completed') {
    await f.root.applySettings({ collaborationMode: 'plan' });
    const turn = { id: 'plan-turn', status: 'inProgress', items: [{ id: 'plan-item', type: 'plan', text: '# Implement me' }] };
    f.native.thread.turns.push(turn);
    f.native.notify('turn/started', { threadId: 'thread', turn: { id: turn.id } });
    f.native.notify('item/completed', { threadId: 'thread', turnId: turn.id, item: turn.items[0] });
    expect(f.state().codexPlanProposalId).toBeNull();
    turn.status = status;
    f.native.notify('turn/completed', { threadId: 'thread', turn: { id: turn.id, status } });
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ name: 'ExitPlanMode' }), expect.any(String)));
    return codexPlanProposalId('thread', turn.id, 'plan-item');
}

describe('parent control of a Hamlet turn', () => {
    it('pins intervention to a turn, delivers once and never queues a correction', async () => {
        vi.stubEnv('HAMLET_AGENT_ID', 'sid');
        vi.stubEnv('HAMLET_TOKEN', 'fixture');
        vi.stubGlobal('fetch', vi.fn(async () => Response.json(null)));
        try {
            const f = await fixture();
            const requests = vi.spyOn(f.root.client, 'request');
            await f.root.activate();
            const control = f.rpc.get(RPC_METHODS.HamletControlTurn)!;
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'one' } });
            expect(await control({ turn_id: 'old' })).toEqual({ status: 'turn_changed' });
            const batch = { id: 'hamlet:steer:5', events: [{ seq: 5, sender: 'parent', kind: 'message',
                text: 'Use the staging branch', images: [], group_id: null, created_at: 10, due_at: null }] };
            for (let i = 0; i < 2; i++) expect(await control({ turn_id: 'one', batch })).toEqual({ status: 'delivered' });
            expect(requests.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(1);
            expect(requests).toHaveBeenCalledWith('turn/steer', expect.objectContaining({ expectedTurnId: 'one', clientUserMessageId: batch.id }));
            expect(requests.mock.calls.some(([method]) => method === 'thread/queue/add')).toBe(false);
            expect(await control({ turn_id: 'one' })).toEqual({ status: 'interrupt_requested' });
            expect(requests).toHaveBeenCalledWith('turn/interrupt', { threadId: 'thread', turnId: 'one' });
        } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
    });
});

describe('Hamlet deadline delivery', () => {
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
    const batch: HamletBatch = { id: 'hamlet:due:snapshot', events: ['A', 'B', 'C', 'D'].map((text, index) => ({
        kind: 'message', seq: 1 + index, sender: 'peer', text, images: [], group_id: null, created_at: 10, due_at: null,
    })) };

    const target = { thread_id: 'thread', turn_id: 'busy' };
    const pinned: HamletBatch = { id: batch.id, events: [], uncertain: true, reconcile_only: true, target };
    const received = { type: 'userMessage', id: 'input', clientId: batch.id, content: [{ type: 'text', text: 'ABCD' }] };
    async function busy() {
        vi.stubEnv('HAMLET_AGENT_ID', 'sid');
        vi.stubEnv('HAMLET_TOKEN', 'fixture');
        const pull = vi.spyOn(HamletClient.prototype, 'batch').mockResolvedValue(batch);
        const pin = vi.spyOn(HamletClient.prototype, 'pin').mockImplementation(async (id, turn) => {
            pull.mockResolvedValue({ ...pinned, id, target: turn });
            return true;
        });
        const report = vi.spyOn(HamletClient.prototype, 'report').mockResolvedValue();
        const ack = vi.spyOn(HamletClient.prototype, 'ack').mockResolvedValue();
        const f = await fixture();
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'busy' } });
        await f.root.activate();
        // Activation starts a background child-history read.
        await new Promise(resolve => setImmediate(resolve));
        const original = f.root.client.request.bind(f.root.client);
        const requests = vi.spyOn(f.root.client, 'request');
        const wake = () => f.rpc.get(RPC_METHODS.HamletInboxDue)!({});
        return { ...f, requests, pull, pin, report, ack, wake, original };
    }

    it('serializes concurrent nudges, retries a lost Hub receipt and never interrupts or queues the snapshot', async () => {
        const f = await busy();
        f.report.mockRejectedValueOnce(new Error('lost ACK'));
        await Promise.all([f.wake(), f.wake()]);
        expect(f.pull.mock.calls).toEqual([[true]]);
        expect(f.pin.mock.calls).toEqual([[batch.id, target]]);
        expect(f.report).not.toHaveBeenCalled();
        f.native.notify('item/started', { threadId: 'thread', turnId: 'busy', item: received });
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
        await f.wake();
        expect(f.report.mock.calls).toEqual([[batch.id, 'delivered'], [batch.id, 'delivered']]);
        const input = await new HamletClient('test').input(batch, 'sid');
        expect(input[0].text).toContain('类型：消息 · 发送者 agent_id：peer');
        expect(f.requests.mock.calls).toEqual([['turn/steer', {
            threadId: 'thread', expectedTurnId: 'busy', clientUserMessageId: batch.id, input,
        }]]);
    });

    it('checks the pinned turn again after preparing attachments', async () => {
        const f = await busy();
        vi.spyOn(HamletClient.prototype, 'input').mockImplementationOnce(async () => {
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'busy', status: 'completed' } });
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'next' } });
            return [{ type: 'text', text: 'A' }];
        });
        await f.wake();
        expect(f.report).toHaveBeenCalledWith(batch.id, 'release');
        expect(f.requests.mock.calls.some(([method]) => method.startsWith('turn/'))).toBe(false);
    });

    it('retries a failed release after explicit rejection, then allows a fresh snapshot', async () => {
        const f = await busy();
        f.requests.mockRejectedValueOnce(new Error('turn mismatch'));
        f.report.mockRejectedValueOnce(new Error('disconnected'));
        await f.wake();
        await f.wake();
        expect(f.report.mock.calls).toEqual([[batch.id, 'release', target], [batch.id, 'release', target]]);
        f.pull.mockResolvedValueOnce({ ...batch, id: 'hamlet:due:retry' });
        await f.wake();
        expect(f.report).toHaveBeenCalledTimes(2);
        expect(f.requests.mock.calls.filter(([name]) => name === 'turn/steer')).toHaveLength(2);
    });

    it('waits for native evidence after an unknown result even across the next idle poll', async () => {
        const f = await busy();
        f.requests.mockRejectedValueOnce(Object.assign(new Error('lost response'), { name: 'Indeterminate' }));
        await f.wake();
        await f.wake();
        expect(f.report).not.toHaveBeenCalled();
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'busy', status: 'completed' } });
        await f.wake();
        expect(f.requests.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(1);
        expect(f.requests.mock.calls.some(([method]) => method === 'thread/queue/add')).toBe(false);
        f.native.thread.turns = [{ id: 'busy', status: 'completed', items: [{
            type: 'userMessage', id: 'native', clientUserMessageId: batch.id, content: [{ type: 'text', text: 'A' }],
        }] }];
        await f.root.refresh();
        expect(f.report).toHaveBeenCalledWith(batch.id, 'delivered');
        expect(f.ack).not.toHaveBeenCalled();
    });

    it('actively reconciles a dropped native event from history without replay', async () => {
        const f = await busy();
        f.requests.mockRejectedValueOnce(Object.assign(new Error('lost response'), { name: 'Indeterminate' }));
        await f.wake();
        f.native.thread.turns = [{ id: 'busy', status: 'inProgress', items: [{
            type: 'userMessage', id: 'native', clientUserMessageId: batch.id, content: [{ type: 'text', text: 'A' }],
        }] }];
        f.pull.mockResolvedValue(pinned);
        await f.wake();
        expect(f.requests.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(1);
        expect(f.report).toHaveBeenCalledWith(batch.id, 'delivered');
    });

    it('does not submit if another Runner pinned the same claim first', async () => {
        const f = await busy();
        f.pin.mockResolvedValueOnce(false);
        await f.wake();
        expect(f.requests).not.toHaveBeenCalled();
        expect(f.report).not.toHaveBeenCalled();
    });

    it.each([true, false])('rechecks incomplete history, releasing only a finished unconsumed turn (lost response %s)', async lost => {
        const f = await busy();
        if (lost) f.requests.mockRejectedValueOnce(Object.assign(new Error('lost'), { name: 'Indeterminate' }));
        await f.wake();
        f.native.thread.turns = [{ id: 'busy', status: 'inProgress', items: [] }];
        await f.wake();
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'next' } });
        const finished = { id: 'busy', status: 'interrupted', items: [] };
        f.native.thread.turns = [Object.assign({ ...finished }, { itemsView: 'summary' })];
        await f.wake();
        f.native.thread.turns = [{ ...finished, items: [{ type: 'userMessage', id: 'missing-client-id' }] }];
        await f.wake();
        f.native.thread.turns = [];
        await f.wake();
        f.native.thread.turns = [finished];
        f.native.thread.historyMode = 'paginated';
        f.requests.mockRejectedValueOnce(new Error('unavailable'));
        await f.wake();
        expect(f.report).not.toHaveBeenCalled();
        await f.wake();
        expect(f.report.mock.calls).toEqual([[batch.id, 'release', target]]);
        expect(f.requests.mock.calls.filter(([name]) => name === 'turn/steer')).toHaveLength(1);
    });

    it('repairs a missed turn completion before acting on terminal history', async () => {
        const f = await busy();
        await f.wake();
        f.native.thread.turns = [{ id: 'busy', status: 'interrupted', items: [] }];
        Object.assign(f.native.thread, { status: { type: 'active' } });
        await f.wake();
        expect(f.report).not.toHaveBeenCalled();
        Object.assign(f.native.thread, { status: { type: 'idle' } });
        await f.wake();
        expect(f.report).not.toHaveBeenCalled();
        await f.wake();
        expect(f.report.mock.calls).toEqual([[batch.id, 'release', target]]);
        expect(f.pull).toHaveBeenLastCalledWith(false);
    });

    it('recovers a lost pin response without a local ledger, accepting late positive history', async () => {
        const f = await busy();
        f.pin.mockRejectedValueOnce(new Error('lost'));
        await f.wake();
        f.pull.mockResolvedValue(pinned);
        f.native.thread.historyMode = 'paginated';
        f.native.thread.turns = [{ id: 'busy', status: 'inProgress', items: [] }];
        await f.wake();
        expect(f.report).not.toHaveBeenCalled();
        f.native.thread.turns[0].items.push(received);
        await f.wake();
        expect(f.report.mock.calls).toEqual([[batch.id, 'delivered']]);
        expect(f.requests.mock.calls.some(([name]) => name === 'turn/steer')).toBe(false);
    });

    it('never turns a prior natural claim into a steer or replays an uncertain Hub claim without a local ledger', async () => {
        const f = await busy();
        f.pull.mockResolvedValueOnce({ id: 'hamlet:idle', reconcile_only: true, events: [] })
            .mockResolvedValueOnce({ id: batch.id, reconcile_only: true, uncertain: true, events: [] });
        await f.wake();
        await f.wake();
        expect(f.report.mock.calls).toEqual([['hamlet:idle', 'release']]);
        expect(f.requests.mock.calls.some(([method]) => method === 'turn/steer' || method === 'thread/queue/add')).toBe(false);
    });

    it('withdraws only a proven pending Hamlet batch when user input wins the turn race', async () => {
        const f = await busy();
        const natural = { ...batch, id: 'hamlet:natural' };
        f.pull.mockResolvedValue(natural);
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'busy', status: 'completed' } });
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        const user = { id: 'user', clientUserMessageId: 'user-message', input: [{ type: 'text', text: 'user' }] };
        f.native.queue.push(user);
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'next' } });
        f.pull.mockResolvedValue({ id: natural.id, reconcile_only: true, events: [] });
        await f.wake();
        expect(f.native.queue).toEqual([user]);
        expect(f.report.mock.calls).toEqual([[natural.id, 'release']]);
        expect(f.requests.mock.calls.some(([method]) => method.startsWith('turn/'))).toBe(false);
    });

    it.each(['completed', 'interrupted'])('does not hold the inbox during dequeue, compaction and a slow history read (%s)', async status => {
        const f = await busy();
        const natural = { ...batch, id: 'hamlet:natural' };
        f.pull.mockResolvedValue(natural);
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'busy', status: 'completed' } });
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        const original = f.original;
        const release = Promise.withResolvers<void>();
        const reading = Promise.withResolvers<void>();
        f.native.thread.historyMode = 'legacy';
        f.requests.mockImplementation(async (method, params) => {
            if (method === 'thread/turns/list') {
                reading.resolve();
                await release.promise;
                return { data: [], nextCursor: 'old' };
            }
            return original(method, params);
        });
        try {
            // Native dequeue precedes turn/started and the eventual userMessage.
            f.native.queue.length = 0;
            f.native.notify('thread/queue/changed', { threadId: 'thread' });
            await reading.promise;
            expect(f.report).toHaveBeenCalledWith(natural.id, 'uncertain');
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'compact' } });
            f.native.notify('item/completed', { threadId: 'thread', turnId: 'compact', item: { type: 'contextCompaction', id: 'c' } });
            f.native.notify('item/started', { threadId: 'thread', turnId: 'compact', item: { ...received, clientId: natural.id } });
            await vi.waitFor(() => expect(f.report).toHaveBeenCalledWith(natural.id, 'delivered'));
            f.pull.mockResolvedValue(batch);
            await f.wake();
            expect(f.requests.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(1);
            f.native.notify('item/started', { threadId: 'thread', turnId: 'compact', item: received });
            await vi.waitFor(() => expect(f.report).toHaveBeenCalledWith(batch.id, 'delivered'));
            f.pull.mockResolvedValue(natural);
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'compact', status } });
            await vi.waitFor(() => expect(f.ack).toHaveBeenCalledWith(natural.id));
            f.pull.mockResolvedValue(null);
            expect(f.requests.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
            expect(f.requests.mock.calls.some(([method]) => method === 'turn/interrupt')).toBe(false);
        } finally {
            release.resolve();
            await new Promise(resolve => setImmediate(resolve));
        }
        expect(f.requests.mock.calls.filter(([method]) => method === 'thread/turns/list')).toHaveLength(1);
    });

    it('looks up an older missing receipt without releasing an uncertain claim, even across transport failures', async () => {
        const f = await busy();
        const id = 'hamlet:unconfirmed';
        f.pull.mockResolvedValue({ id, reconcile_only: true, uncertain: true, events: [] });
        let now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        const latest = { id: 'latest', status: 'completed', items: [{ ...received, clientId: 'another' }] };
        f.requests.mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce({ data: [latest], nextCursor: 'older' })
            .mockResolvedValueOnce({ data: [latest], nextCursor: 'older' })
            .mockResolvedValueOnce({ data: [{ id: 'older', status: 'interrupted', items: [
                { type: 'userMessage', clientUserMessageId: id, content: [] }
            ] }] });
        for (let i = 0; i < 2; i++) {
            await f.wake();
            await new Promise(resolve => setImmediate(resolve));
            await f.wake();
            expect(f.requests).toHaveBeenCalledTimes(i + 1);
            expect(f.report).not.toHaveBeenCalled();
            now += 5001;
        }
        await f.wake();
        clock.mockRestore();
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledWith(id, 'delivered'));
        expect(f.requests.mock.calls.map(([name, params]) => [name, (params as { cursor?: string }).cursor])).toEqual([
            ['thread/turns/list', undefined], ['thread/turns/list', undefined],
            ['thread/turns/list', undefined], ['thread/turns/list', 'older']
        ]);
        expect(f.ack).not.toHaveBeenCalled();
    });

    it('reports a natural batch at native input acceptance, reserving final ACK for idle', async () => {
        const f = await busy();
        const natural = { ...batch, id: 'hamlet:natural' };
        f.pull.mockResolvedValue(natural);
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'busy', status: 'completed' } });
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'next' } });
        f.native.notify('item/started', { threadId: 'thread', turnId: 'next', item: {
            type: 'userMessage', id: 'native', clientUserMessageId: natural.id, content: [{ type: 'text', text: 'A' }],
        } });
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledWith(natural.id, 'delivered'));
        expect(f.ack).not.toHaveBeenCalled();
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'next', status: 'completed' } });
        await vi.waitFor(() => expect(f.ack).toHaveBeenCalledWith(natural.id));
    });
});

describe('Hamlet current work', () => {
    it('restores the active turn, includes steered messages once and clears on completion', async () => {
        vi.stubEnv('HAMLET_AGENT_ID', 'sid');
        vi.stubEnv('HAMLET_TOKEN', 'fixture');
        try {
            const f = await fixture();
            const batch = { type: 'userMessage', id: 'b', clientUserMessageId: 'hamlet:batch', content: [{ type: 'text', text: 'input' }] };
            f.native.thread.turns = [{ id: 'busy', status: 'inProgress', items: [batch] }];
            await f.root.refresh();
            await f.root.activate();
            const query = f.rpc.get(RPC_METHODS.HamletCurrentTurn)!;
            const message = { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'more' }, { type: 'localImage', path: '/image.png' }] };
            for (const method of ['item/started', 'item/completed']) {
                f.native.notify(method, { threadId: 'thread', turnId: 'busy', item: message });
            }
            f.native.notify('item/completed', { threadId: 'child', turnId: 'busy', item: { ...message, id: 'other' } });
            expect(await query({})).toEqual({ turn_id: 'busy', inputs: [{ batch_id: 'hamlet:batch' }, { message_id: 'u', content: message.content }] });
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'busy', status: 'completed' } });
            expect(await query({})).toBeNull();
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

describe('Hamlet wait_message', () => {
    it('yields the calling turn once and restarts user input queued before the yield', async () => {
        vi.stubEnv('HAMLET_AGENT_ID', 'sid');
        vi.stubEnv('HAMLET_TOKEN', 'fixture');
        try {
            const f = await fixture();
            const requests = vi.spyOn(f.root.client, 'request');
            const item = { id: 'wait', type: 'mcpToolCall', server: 'hamlet', tool: 'wait_message',
                status: 'completed', result: { content: [], isError: false } };
            const completed = (turnId: string, value = item) =>
                f.native.notify('item/completed', { threadId: 'thread', turnId, item: value });
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'current' } });
            completed('stale');
            completed('current', { ...item, server: 'other' });
            completed('current', { ...item, result: { content: [], isError: true } });
            expect(requests.mock.calls.some(([method]) => method === 'turn/interrupt')).toBe(false);
            completed('current');
            completed('current');
            expect(requests.mock.calls.filter(([method]) => method === 'turn/interrupt')).toEqual([
                ['turn/interrupt', { threadId: 'thread', turnId: 'current' }]
            ]);
            f.native.queue.push({ id: 'queued', clientUserMessageId: 'user', input: [] });
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'current', status: 'interrupted' } });
            await vi.waitFor(() => expect(requests).toHaveBeenCalledWith('thread/queue/start', { threadId: 'thread' }));
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

describe('bounded shared history', () => {
    const turns = Array.from({ length: 240 }, (_, i) => ({
        id: 'turn' + i, status: 'completed', items: [{ id: 'answer' + i, type: 'agentMessage', text: 'Reply' + i }]
    }));
    it('preserves the first import and trims an inline snapshot only on an existing binding', async () => {
        const first = await fixture(turns);
        const resumed = await fixture(turns, vi.fn(), true);
        expect(first.send).toHaveBeenCalledTimes(240);
        expect(resumed.send.mock.calls.map(([message]) => message.message)).toEqual(turns.slice(-100).map(t => t.items[0].text));
    });
    it.each(['legacy', 'paginated', undefined])('fills a gap longer than 100 items on %s reconnect', async mode => {
        const f = await fixture();
        await f.root.activate();
        f.native.thread.historyMode = mode;
        f.native.thread.turns = turns.slice(0, 105);
        await f.root.refresh();
        expect(f.send).toHaveBeenCalledTimes(100);
        f.disconnect();
        f.native.thread.turns = turns;
        f.send.mockClear();
        f.reconnect();
        await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(136));
        expect(f.send.mock.calls.map(([message]) => message.message)).toEqual(turns.slice(104).map(t => t.items[0].text));
    });
    it('uses the child’s own turn boundary to recover a long outage', async () => {
        const f = await fixture([], vi.fn(), true);
        await f.root.activate();
        const request = f.root.client.request.bind(f.root.client);
        vi.spyOn(f.root.client, 'request').mockImplementation(async function<T>(method: string, params?: unknown): Promise<T> {
            if (method === 'thread/read' && (params as { threadId: string }).threadId === 'child') {
                return { thread: { id: 'child', parentThreadId: 'thread', turns } } as T;
            }
            return request<T>(method, params);
        });
        f.native.notify('turn/started', { threadId: 'child', turn: { id: 'turn104' } });
        await vi.waitFor(() => expect(f.send).toHaveBeenCalled());
        f.disconnect();
        f.send.mockClear();
        f.reconnect();
        await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(136));
        expect(f.send.mock.calls.map(([body]) => body.message.message)).toEqual(turns.slice(104).map(t => t.items[0].text));
    });
    it('checks a known older Web input on demand when the local queue ledger is missing', async () => {
        const f = await fixture([], vi.fn(), true, { old: 'turn0' });
        f.native.thread.historyMode = 'legacy';
        f.native.thread.turns = [
            { ...turns[0], items: [{ type: 'userMessage', clientUserMessageId: 'old' }] }, ...turns.slice(1)
        ];
        await f.root.activate();
        const consumed = vi.spyOn(f.root.session, 'emitMessagesConsumed');
        f.user({ content: { text: 'already executed' } }, 'old');
        f.user({ content: { text: 'new input' } }, 'fresh');
        await vi.waitFor(() => expect(f.native.queue.at(-1)?.clientUserMessageId).toBe('fresh'));
        expect(f.native.queue).toHaveLength(1);
        expect(consumed).toHaveBeenCalledWith(['old'], expect.anything());
    });
    it('does not use a truncated window to disprove a prior steer', async () => {
        const f = await fixture();
        f.native.thread.historyMode = 'legacy';
        f.native.thread.turns = turns;
        await f.root.refresh();
        expect(f.send).toHaveBeenCalledTimes(100);
        const old = await f.root.readThread('thread', 'turn1');
        expect(old.turns).toEqual([expect.objectContaining({ id: 'turn1', items: turns[1].items })]);
    });
});

describe('shared plan actions', () => {
    it.each(['legacy', 'paginated'])('pages %s history without requesting an unbounded snapshot', async historyMode => {
        const f = await fixture();
        f.native.thread.historyMode = historyMode;
        f.native.thread.turns = [{ id: 'large-turn', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: 'Preserved answer' }] }];
        const requests = vi.spyOn(f.root.client, 'request');
        await f.root.refresh();
        if (historyMode === 'legacy') {
            expect(requests).toHaveBeenCalledWith('thread/turns/list', expect.objectContaining({ sortDirection: 'desc', itemsView: 'full' }));
            expect(requests.mock.calls.some(([method]) => method === 'thread/items/list')).toBe(false);
        } else {
            expect(requests).toHaveBeenCalledWith('thread/items/list', expect.objectContaining({ threadId: 'thread', turnId: 'large-turn', limit: 20 }));
        }
        expect(requests.mock.calls.some(([method, params]) => method === 'thread/read' && (params as { includeTurns?: boolean })?.includeTurns === true)).toBe(false);
        expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', message: 'Preserved answer' }), expect.any(String));
    });
    it('keeps the session alive before a paced cold-history bind has finished', async () => {
        const previous = process.env.HAMLET_CODEX_HISTORY_ITEM_DELAY_MS;
        process.env.HAMLET_CODEX_HISTORY_ITEM_DELAY_MS = '20';
        const keepAlive = vi.fn();
        let finished = false;
        const items = Array.from({ length: 160 }, (_, i) => ({ id: `message-${i}`, type: 'agentMessage', text: `History ${i}` }));
        const binding = fixture([{ id: 'history-turn', status: 'completed', items }], keepAlive)
            .then(value => { finished = true; return value; });
        try {
            await vi.waitFor(() => expect(keepAlive).toHaveBeenCalled(), { timeout: 3000, interval: 50 });
            expect(finished).toBe(false);
            await binding;
        } finally {
            await binding;
            if (previous === undefined) delete process.env.HAMLET_CODEX_HISTORY_ITEM_DELAY_MS;
            else process.env.HAMLET_CODEX_HISTORY_ITEM_DELAY_MS = previous;
        }
    });

    it('persists remote title tools while retaining native terminal rename events', async () => {
        const f = await fixture();
        const item = { id: 'title', type: 'mcpToolCall', server: 'hamlet', tool: 'change_title',
            arguments: { title: 'Remote title' }, status: 'completed', result: { content: [], isError: false } };
        f.native.notify('item/completed', { threadId: 'thread', turnId: 'turn', item });
        await vi.waitFor(() => expect(f.metadata().summary?.text).toBe('Remote title'));
        f.native.notify('thread/name/updated', { threadId: 'thread', threadName: 'Terminal title' });
        await vi.waitFor(() => expect(f.metadata().name).toBe('Terminal title'));
        await f.root.refresh();
        expect(f.metadata().summary?.text).toBe('Remote title');
        expect(f.metadata().name).toBe('Terminal title');
    });

    it('preserves content while native turns, mode changes and disconnects withdraw controls', async () => {
        const f = await fixture();
        const id = await completePlan(f);
        expect(f.state().codexPlanProposalId).toBe(id);
        expect(f.state().requests).toEqual({});
        await f.root.applySettings({ collaborationMode: 'default' });
        expect(f.state().codexPlanProposalId).toBeNull();
        await f.root.applySettings({ collaborationMode: 'plan' });
        expect(f.state().codexPlanProposalId).toBe(id);
        f.native.initialized = false; f.native.abandoned();
        expect(f.state().codexPlanProposalId).toBeNull();
        await vi.waitFor(() => expect(f.state().codexPlanProposalId).toBe(id));
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'new' } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'plan-turn', status: 'completed' } });
        expect(f.state().codexPlanProposalId).toBeNull();
        expect(f.send.mock.calls.some(([message]) => message.input?.plan === '# Implement me')).toBe(true);
    });

    it.each(['failed', 'interrupted'])('does not offer a proposal from a %s turn', async status => {
        const f = await fixture();
        await completePlan(f, status);
        await f.root.refresh();
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('uses only the latest root turn when replaying history', async () => {
        const f = await fixture();
        const id = await completePlan(f);
        f.reconnect();
        await f.root.refresh();
        await vi.waitFor(() => expect(f.state().codexPlanProposalId).toBe(id));
        f.native.thread.turns.push({ id: 'new', status: 'completed', items: [] });
        await f.root.refresh();
        expect(f.state().codexPlanProposalId).toBeNull();
        f.native.notify('item/completed', { threadId: 'child', turnId: 'child-turn', item: { id: 'p', type: 'plan', text: 'child' } });
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('switches mode and submits once across repeated Web actions and lost replies', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const action = () => f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId: id });
        const request = vi.spyOn(f.root.client, 'request');
        expect(await Promise.all([action(), action()])).toEqual([{ ok: true }, { ok: true }]);
        f.reconnect();
        expect(await action()).toEqual({ ok: true });
        expect(request.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
        const settingsIndex = request.mock.calls.findIndex(([method]) => method === 'thread/settings/update');
        const queueIndex = request.mock.calls.findIndex(([method]) => method === 'thread/queue/add');
        expect(settingsIndex).toBeLessThan(queueIndex);
        expect(request.mock.calls[settingsIndex][1]).toMatchObject({ collaborationMode: { mode: 'default' } });
        expect(f.native.queue[0]).toMatchObject({ input: [{ type: 'text', text: 'Implement the plan.' }] });
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('does not let a slow history snapshot resurrect a plan after native continuation', async () => {
        const f = await fixture();
        await completePlan(f);
        const request = f.root.client.request.bind(f.root.client);
        let release!: () => void;
        const blocked = new Promise<void>(resolve => { release = resolve; });
        let reading!: () => void;
        const started = new Promise<void>(resolve => { reading = resolve; });
        vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            if (method === 'thread/read' && (params as { includeTurns?: boolean }).includeTurns) {
                reading(); await blocked;
            }
            return result;
        });
        const refresh = f.root.refresh();
        await started;
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'terminal-continued' } });
        release(); await refresh;
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('does not change mode when native input appears during the action preflight', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            if (method === 'thread/queue/list') f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'terminal' } });
            return result;
        });
        expect(await f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId: id })).toMatchObject({ ok: false, code: 'stale_plan' });
        expect(spy.mock.calls.some(([method]) => method === 'thread/settings/update')).toBe(false);
        expect(f.native.queue).toHaveLength(0);
    });

    it('rejects stale proposals and native activity arriving during the mode switch', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const action = (planId = id) => f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId });
        expect(await action('old')).toMatchObject({ ok: false, code: 'stale_plan' });
        const request = f.root.client.request.bind(f.root.client);
        vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            if (method === 'thread/settings/update') f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'terminal' } });
            return result;
        });
        expect(await action()).toMatchObject({ ok: false, code: 'stale_plan' });
        expect(f.native.queue).toHaveLength(0);
    });

    it('does not resend an implementation with an unknown queue outcome', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            // An invalid response schema leaves delivery indeterminate even after acceptance.
            return method === 'thread/queue/add' ? {} : result;
        });
        const action = () => f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId: id });
        expect(await action()).toMatchObject({ ok: false, code: 'indeterminate' });
        f.native.queue = []; // Absence is not proof of cancellation or delivery.
        expect(await action()).toMatchObject({ ok: false, code: 'indeterminate' });
        expect(spy.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
    });
});

describe('shared steering availability', () => {
    it('keeps idle sessions online without polling usage or publishing agent-state updates', async () => {
        const f = await fixture();
        const requests = vi.spyOn(f.root.client, 'request');
        const heartbeat = vi.spyOn(f.root.session, 'keepAlive');
        const updates = f.updateState.mock.calls.length;
        vi.useFakeTimers();

        await f.root.activate();
        await vi.advanceTimersByTimeAsync(0); // Initial descendant discovery is background startup work.
        requests.mockClear();
        await vi.advanceTimersByTimeAsync(5 * 60_000);

        expect(heartbeat).toHaveBeenCalled();
        expect(requests).not.toHaveBeenCalled();
        expect(f.updateState).toHaveBeenCalledTimes(updates);
    });

    it('publishes root turn transitions, ignores child turns, and clears on shutdown', async () => {
        const f = await fixture();
        expect(f.state().steeringActive).toBe(false);
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
        expect(f.state().steeringActive).toBe(true);
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'old-turn' } });
        expect(f.state().steeringActive).toBe(true);
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
        expect(f.state().steeringActive).toBe(false);
        f.native.notify('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
        expect(f.state().steeringActive).toBe(false);
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'next' } });
        f.root.stopAccepting();
        expect(f.state().steeringActive).toBe(false);
    });

    it('reconciles native and Hub reconnects without publishing on every refresh', async () => {
        const f = await fixture();
        const requests = vi.spyOn(f.root.client, 'request');
        const updates = f.updateState.mock.calls.length;
        await f.root.refresh(); await f.root.refresh();
        expect(f.updateState).toHaveBeenCalledTimes(updates);
        f.native.thread.turns = [{ id: 'busy', status: 'inProgress', items: [] }];
        f.reconnect();
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(true));
        f.native.initialized = false; f.native.abandoned();
        expect(f.state().steeringActive).toBe(false);
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(true));
        expect(requests).toHaveBeenCalledWith('thread/resume', { threadId: 'thread', excludeTurns: true });
        f.native.thread.turns = [{ id: 'busy', status: 'completed', items: [] }];
        f.reconnect();
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(false));
    });

    it('reads paginated history through turn summaries and bounded item pages', async () => {
        const f = await fixture();
        f.native.thread.historyMode = 'paginated';
        f.native.thread.turns = [{ id: 'old-turn', status: 'completed', items: [{ id: 'old-message', type: 'agentMessage', text: 'Saved history' }] }];
        const requests = vi.spyOn(f.root.client, 'request');
        const thread = await f.root.readThread();
        expect(thread.turns).toEqual(f.native.thread.turns);
        expect(requests).toHaveBeenCalledWith('thread/read', { threadId: 'thread', includeTurns: false });
        expect(requests).not.toHaveBeenCalledWith('thread/read', { threadId: 'thread', includeTurns: true });
        expect(requests).toHaveBeenCalledWith('thread/turns/list', expect.objectContaining({ itemsView: 'summary', limit: 20 }));
        expect(requests).toHaveBeenCalledWith('thread/items/list', expect.objectContaining({ turnId: 'old-turn', limit: 20 }));
    });

    it('makes restored root controls available while descendant backfill is pending', async () => {
        const f = await fixture();
        let release!: (value: unknown) => void;
        const blocked = new Promise(resolve => { release = resolve; });
        const original = f.root.client.request.bind(f.root.client);
        const requests = vi.spyOn(f.root.client, 'request').mockImplementation((method, params) => {
            if (method === 'thread/list') return blocked as never;
            return original(method, params);
        });
        try {
            await f.root.activate();
            expect(f.rpc.has(RPC_METHODS.SetSessionConfig)).toBe(true);
            expect(await f.rpc.get(RPC_METHODS.SetSessionConfig)!({})).toHaveProperty('applied');
            await vi.waitFor(() => expect(requests).toHaveBeenCalledWith('thread/list', expect.any(Object)));
        } finally { release({ data: [] }); }
    });
});

describe('shared Codex 429 recovery', () => {
    afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

    async function setup() {
        const f = await fixture();
        await f.root.activate();
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        function fail(id: string, error: unknown = { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } }) {
            f.native.notify('turn/started', { threadId: 'thread', turn: { id } });
            const event = { threadId: 'thread', turn: { id, status: 'failed', error } };
            f.native.notify('turn/completed', event);
            f.native.notify('turn/completed', event);
        }
        return { ...f, fail };
    }

    it('sends only 继续 on the same thread and stops after five consecutive retries', async () => {
        const f = await setup();
        const added = vi.spyOn(f.root.client, 'request');
        for (const [index, delay] of [30, 60, 120, 240, 300].entries()) {
            f.fail(String(index));
            await vi.advanceTimersByTimeAsync(delay * 1000 - 1);
            expect(f.native.queue).toHaveLength(0);
            await vi.advanceTimersByTimeAsync(1);
            await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
            const next = f.native.queue.shift()!;
            expect(next.input).toEqual([expect.objectContaining({ type: 'text', text: '继续' })]);
            expect(next.clientUserMessageId).toBe(`codex-retry:${index}`);
        }
        f.fail('last');
        await vi.advanceTimersByTimeAsync(600_000);
        expect(added.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(5);
    });

    it('lets new Web input supersede a scheduled retry', async () => {
        const f = await setup();
        f.fail('limited');
        f.user({ content: { text: 'new request' } }, 'web');
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(f.native.queue.map(item => item.clientUserMessageId)).toEqual(['web']));
    });

    it('honors a stop racing with a terminal failure', async () => {
        const f = await setup();
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'limited' } });
        await f.rpc.get(RPC_METHODS.Abort)!({});
        const notice = vi.spyOn(f.root.session, 'sendSessionEvent');
        f.native.notify('turn/completed', { threadId: 'thread', turn: {
            id: 'limited', status: 'failed', error: { message: '429 Too Many Requests' }
        } });
        expect(notice).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('retry') }));
    });

    it.each(['abort', 'terminal', 'queued', 'close', 'disabled', 'other error', 'archive'] as const)(
        'does not retry after %s', async reason => {
            if (reason === 'disabled') vi.stubEnv('HAMLET_CODEX_AUTO_RETRY', 'false');
            const f = await setup();
            const requests = vi.spyOn(f.root.client, 'request');
            f.fail('original', { message: reason === 'other error' ? 'HTTP 503' : 'last status: 429 Too Many Requests' });
            if (reason === 'abort') await f.rpc.get(RPC_METHODS.Abort)!({});
            if (reason === 'terminal') f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'user' } });
            if (reason === 'queued') f.native.queue.push({ id: 'n', clientUserMessageId: 'user', input: [] });
            if (reason === 'close') await f.root.close(false);
            if (reason === 'archive') f.native.notify('thread/archived', { threadId: 'thread' });
            await vi.advanceTimersByTimeAsync(60_000);
            expect(requests.mock.calls.some(([method]) => method === 'thread/queue/add')).toBe(false);
        });
});
