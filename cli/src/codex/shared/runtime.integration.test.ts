import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { appendFile, mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentState, Metadata } from '@/api/types';
import type { ApiSessionClient } from '@/api/apiSession';
import { CodexAppServerClient } from '../codexAppServerClient';
import { initializeSharedClient } from './launch';
import { record } from './gateway';
import { isProcessAlive } from '@/utils/process';

const state = vi.hoisted(() => ({ home: '', sessions: new Map<string, MockSession>(), beforeBootstrap: undefined as (() => Promise<void>) | undefined }));
class MockSession {
    readonly sessionId = randomUUID();
    state: AgentState = { requests: { 'old-worker': { tool: 'request_user_input', arguments: {}, createdAt: 0 } } }; metadata: Metadata;
    messages: unknown[] = []; consumed: string[] = []; dead = false;
    user?: (message: { content: { text: string } }, id?: string) => void;
    rpc = new Map<string, (params: unknown) => Promise<unknown>>();
    rpcHandlerManager = { registerHandler: (name: string, fn: (params: unknown) => Promise<unknown>) => { this.rpc.set(name, fn); } };
    constructor(cwd: string) { this.metadata = { path: cwd, host: 'test', hostPid: process.pid, machineId: 'test', flavor: 'codex', capabilities: { concurrentClients: true } }; }
    getMetadata() { return this.metadata; }
    updateMetadata(fn: (m: Metadata) => Metadata) { this.metadata = fn(this.metadata); }
    updateAgentState(fn: (s: AgentState) => AgentState) { this.state = fn(this.state); }
    onUserMessage(fn: MockSession['user']) { this.user = fn; }
    onCancelQueuedMessage() {} onRetryQueuedMessage() {} onReconnect() {}
    sendUserMessage(text: string) { this.messages.push({ user: text }); }
    sendAgentMessage(body: unknown) { this.messages.push(body); }
    sendSessionEvent(body: unknown) { this.messages.push(body); }
    emitMessagesConsumed(ids: string[]) { this.consumed.push(...ids); }
    emitSteerIndeterminate() {} keepAlive() {} emitSessionReady() {}
    async setSteerDeliveryState() { return true; }
    syncNativeQueuedMessage() {}
    sendSessionDeath() { this.dead = true; } async flush() {} close() {} isPending() { return false; }
}
vi.mock('@/configuration', () => ({ configuration: { get happyHomeDir() { return state.home; }, apiUrl: 'http://mock-hub', cliApiToken: 'test' } }));
vi.mock('@/ui/logger', () => ({ logger: { debug: (...args: unknown[]) => { if (process.env.HAMLET_DEBUG_SHARED_TEST) console.log(...args); }, warn: vi.fn(), info: vi.fn(), debugLargeJson: vi.fn() } }));
vi.mock('@/agent/sessionFactory', () => ({ bootstrapSession: async (options: { workingDirectory: string; metadataOverrides: Partial<Metadata> }) => {
    await state.beforeBootstrap?.();
    const session = new MockSession(options.workingDirectory); session.metadata = { ...session.metadata, ...options.metadataOverrides };
    state.sessions.set(session.sessionId, session);
    return { session: session as unknown as ApiSessionClient, sessionInfo: { id: session.sessionId, namespace: 'test' }, metadata: session.metadata,
        workingDirectory: options.workingDirectory, machineId: 'test', startedBy: 'terminal', api: {} };
}, bootstrapExistingSession: vi.fn() }));
vi.mock('@/runner/controlClient', () => ({ notifyRunnerSessionStarted: vi.fn(async () => ({})) }));
vi.mock('../utils/buildHamletMcpBridge', () => ({ buildHamletMcpBridge: async () => ({ server: { url: 'http://unused', stop() {} }, mcpServers: {} }) }));

// Explicit opt-in: installed official binary, entirely isolated CODEX_HOME, mock Responses API only.
describe.skipIf(process.env.HAMLET_RUN_SHARED_CODEX_TESTS !== '1')('installed Codex shared runtime', () => {
    afterEach(() => { vi.unstubAllEnvs(); state.sessions.clear(); state.beforeBootstrap = undefined; });
    it('materializes new empty roots before resume without making model requests', async () => {
        const home = await mkdtemp('/tmp/hamlet-shared-empty-'); state.home = home;
        const ch = join(home, 'codex'); await mkdir(ch);
        await writeFile(join(ch, 'config.toml'), 'model = "mock-model"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "No inference"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n');
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        const { runSharedRuntime } = await import('./runtime');
        let ready!: (value: import('./runtime').RuntimeReady) => void;
        const readiness = new Promise<import('./runtime').RuntimeReady>(resolve => { ready = resolve; });
        const abort = new AbortController();
        const running = runSharedRuntime({ workingDirectory: home }, ready, abort.signal);
        let client: CodexAppServerClient | undefined;
        try {
            const { runtime, sessionId } = await Promise.race([readiness, running.then(() => { throw new Error('Runtime stopped before ready'); })]);
            client = new CodexAppServerClient({ endpoint: runtime.endpoint, token: runtime.token });
            client.setServerRequestHandler(() => {}); await initializeSharedClient(client);
            const threadId = runtime.sessions[sessionId].threadId;
            const initial = record(record(await client.request('thread/resume', { threadId, excludeTurns: true })).thread);
            expect(initial.historyMode).toBe('legacy');
            expect((await stat(String(initial.path))).isFile()).toBe(true);
            expect(record(await client.request('thread/turns/list', { threadId, limit: 1 })).data).toEqual([]);
            // Native /new uses the gateway path rather than host.create().
            const next = record(record(await client.request('thread/start', { cwd: home })).thread);
            expect(next.historyMode).toBe('legacy');
            expect((await stat(String(next.path))).isFile()).toBe(true);
            expect(state.sessions.size).toBe(2);
            await client.request('thread/resume', { threadId: next.id, excludeTurns: true });
            expect([...state.sessions.values()].every(session => session.consumed.length === 0)).toBe(true);
        } finally {
            await client?.disconnect(); abort.abort(); await running.catch(() => {});
            await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 45_000);
    it('cold-resumes the same legacy thread from recent history without trimming the native rollout', async () => {
        const home = await mkdtemp('/tmp/hamlet-shared-tail-'); state.home = home;
        const ch = join(home, 'codex'); await mkdir(ch);
        let requests = 0;
        const model = createServer((request, response) => {
            if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
            requests++;
            request.resume();
            const id = randomUUID();
            const events = [{ type: 'response.created', response: { id } },
                { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: 'msg_' + id,
                    content: [{ type: 'output_text', text: 'AFTER RESUME' }] } },
                { type: 'response.completed', response: { id, usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } } }];
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            response.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''));
        });
        await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
        const port = (model.address() as { port: number }).port;
        await writeFile(join(ch, 'config.toml'), 'model = "mock-model"\nmodel_provider = "mock"\ncheck_for_update_on_startup = false\n[model_providers.mock]\nname = "Isolated mock"\nbase_url = "http://127.0.0.1:' + port + '/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n');
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        const seed = new CodexAppServerClient({ cwd: home });
        const abort = new AbortController();
        let running: Promise<void> | undefined;
        let read: CodexAppServerClient | undefined;
        try {
            await initializeSharedClient(seed);
            const thread = record(record(await seed.request('thread/start', { cwd: home, historyMode: 'legacy' })).thread);
            const threadId = String(thread.id);
            await seed.request('thread/metadata/update', { threadId, gitInfo: { branch: 'fixture' } });
            await seed.disconnect();
            // Only the temporary, offline native rollout receives synthetic events.
            const path = String(thread.path);
            expect(path.startsWith(ch + '/sessions/')).toBe(true);
            const lines: string[] = [];
            const timestamp = new Date().toISOString();
            for (let i = 0; i < 128; i++) {
                const turnId = randomUUID();
                for (const payload of [
                    { type: 'task_started', turn_id: turnId, started_at: 1, model_context_window: 100000, collaboration_mode_kind: 'default' },
                    { type: 'user_message', message: 'User' + i, images: [], local_images: [], text_elements: [] },
                    { type: 'agent_message', message: 'Reply' + i, phase: 'final_answer' },
                    { type: 'task_complete', turn_id: turnId, last_agent_message: 'Reply' + i, completed_at: 2 }
                ]) lines.push(JSON.stringify({ timestamp, type: 'event_msg', payload }));
            }
            await appendFile(path, lines.join('\n') + '\n');
            const session = new MockSession(home);
            session.metadata.codexSessionId = threadId;
            const { bootstrapExistingSession } = await import('@/agent/sessionFactory');
            vi.mocked(bootstrapExistingSession).mockResolvedValueOnce({
                session, metadata: session.metadata, sessionInfo: { id: session.sessionId, namespace: 'test' }, workingDirectory: home
            } as unknown as Awaited<ReturnType<typeof bootstrapExistingSession>>);
            const { runSharedRuntime } = await import('./runtime');
            const ready = Promise.withResolvers<import('./runtime').RuntimeReady>();
            running = runSharedRuntime({ workingDirectory: home, resumeSessionId: threadId, existingSessionId: session.sessionId },
                ready.resolve, abort.signal);
            const { runtime, sessionId } = await Promise.race([ready.promise, running.then(() => { throw new Error('Runtime stopped'); })]);
            expect(sessionId).toBe(session.sessionId);
            expect(runtime.sessions[sessionId].threadId).toBe(threadId);
            const replies = session.messages.map(record).filter(m => m.type === 'message').map(m => m.message);
            expect(replies).toEqual(Array.from({ length: 50 }, (_, i) => 'Reply' + (78 + i)));
            read = new CodexAppServerClient({ endpoint: runtime.endpoint, token: runtime.token });
            await initializeSharedClient(read);
            const page = record(await read.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'asc', itemsView: 'full' }));
            expect(page.data).toMatchObject([{ items: [{ type: 'userMessage' }, { text: 'Reply0' }] }]);
            expect(requests).toBe(0);
            session.user!({ content: { text: 'NEW INPUT' } }, 'after-resume');
            await vi.waitFor(() => expect(session.messages).toContainEqual(
                expect.objectContaining({ type: 'message', message: 'AFTER RESUME' })), { timeout: 15_000 });
            expect(session.consumed).toContain('after-resume');
            expect(requests).toBe(1);
        } finally {
            await seed.disconnect(); await read?.disconnect(); abort.abort(); await running?.catch(() => {});
            await new Promise<void>(resolve => model.close(() => resolve()));
            vi.restoreAllMocks();
            await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 45_000);
    it('rejects a child ID before creating a HAMLET binding or calling native resume', async () => {
        const home = await mkdtemp('/tmp/hamlet-shared-child-'); state.home = home;
        const ch = join(home, 'codex'); await mkdir(ch);
        await writeFile(join(ch, 'config.toml'), 'model = "mock-model"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "No model calls"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n');
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        // Only the read-only ancestry reply is stubbed; startup/shutdown use
        // the installed native engine. No child is actually resumed.
        const originalRequest = CodexAppServerClient.prototype.request;
        const requests = vi.spyOn(CodexAppServerClient.prototype, 'request').mockImplementation(function<T>(this: CodexAppServerClient, method: string, params?: unknown): Promise<T> {
            if (method === 'thread/read' && record(params).threadId === 'child') {
                return Promise.resolve({ thread: { id: 'child', parentThreadId: 'parent' } } as T);
            }
            return originalRequest.call(this, method, params) as Promise<T>;
        });
        const ready = vi.fn();
        try {
            const { runSharedRuntime } = await import('./runtime');
            await expect(runSharedRuntime({ workingDirectory: home, resumeSessionId: 'child' }, ready))
                .rejects.toThrow('Cannot cold-resume a child agent independently');
            expect(ready).not.toHaveBeenCalled(); expect(state.sessions.size).toBe(0);
            expect(requests.mock.calls.some(([method]) => method === 'thread/resume')).toBe(false);
        } finally { requests.mockRestore(); await rm(home, { recursive: true, force: true }); }
    }, 30_000);
    it.each(['abort', 'failure'])('cleans up the native engine and partial roots on startup %s', async outcome => {
        const home = await mkdtemp('/tmp/hamlet-shared-startup-'); state.home = home;
        const ch = join(home, 'codex'); await mkdir(ch);
        await writeFile(join(ch, 'config.toml'), 'model = "mock-model"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "No model calls"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n');
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        let entered!: () => void; let release!: () => void;
        const reached = new Promise<void>(resolve => { entered = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        state.beforeBootstrap = async () => { entered(); await gate; if (outcome === 'failure') throw new Error('bootstrap failure'); };
        const abort = new AbortController(); const ready = vi.fn();
        const { runSharedRuntime } = await import('./runtime');
        const running = runSharedRuntime({ workingDirectory: home }, ready, abort.signal);
        const result = outcome === 'failure' ? expect(running).rejects.toThrow('bootstrap failure') : expect(running).resolves.toBeUndefined();
        try {
            await Promise.race([reached, running]);
            if (outcome === 'abort') abort.abort();
            release(); await result;
            expect(ready).not.toHaveBeenCalled();
            const { readRuntimes } = await import('./registry');
            const records = await readRuntimes(); expect(records).toHaveLength(1);
            expect(isProcessAlive(records[0].serverPid!)).toBe(false);
            for (const session of state.sessions.values()) {
                expect(session.dead).toBe(true); expect(session.metadata.lifecycleState).not.toBe('archived');
            }
        } finally { release(); abort.abort(); await running.catch(() => {}); await rm(home, { recursive: true, force: true }); }
    }, 30_000);
    it('accepts ordered natural and urgent Hamlet batches on a real legacy thread', async () => {
        const home = await mkdtemp('/tmp/hamlet-inbox-'); state.home = home;
        const ch = join(home, 'codex'); await mkdir(ch);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const http = createServer((request, response) => {
            request.resume();
            request.on('end', async () => {
                if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
                entered.resolve();
                await release.promise;
                const id = randomUUID();
                const events = [{ type: 'response.created', response: { id } },
                    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: 'msg_' + id,
                        content: [{ type: 'output_text', text: 'ACK' }] } },
                    { type: 'response.completed', response: { id, usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } } }];
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
            });
        });
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const port = (http.address() as { port: number }).port;
        await writeFile(join(ch, 'config.toml'), `model = "mock-model"\nmodel_provider = "mock"\napproval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n[model_providers.mock]\nname = "Isolated mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n`);
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        const hamlet = await import('@/hamlet/client');
        const { RPC_METHODS } = await import('@hamlet/protocol/rpcMethods');
        const client = new hamlet.HamletClient('isolated');
        vi.spyOn(hamlet, 'forSession').mockReturnValue(client);
        const natural = 'hamlet:inbox-test';
        const due = 'hamlet:due:inbox-test';
        const make = (id: string, texts: string[]) => ({ id, events: texts.map((text, seq) => ({
            seq, text, sender: 'sender', kind: 'message' as const, group_id: null, created_at: 10, due_at: null, images: [],
        })) });
        let acked = false;
        vi.spyOn(client, 'batch').mockImplementation(async busy => busy ? make(due, ['probe-A', 'probe-B', 'probe-C', 'probe-D']) :
            acked ? null : make(natural, ['start']));
        const ack = vi.spyOn(client, 'ack').mockImplementation(async () => { acked = true; });
        const report = vi.spyOn(client, 'report').mockResolvedValue();
        const pin = vi.spyOn(client, 'pin').mockResolvedValue(true);
        const { runSharedRuntime } = await import('./runtime');
        const ready = Promise.withResolvers<import('./runtime').RuntimeReady>();
        const abort = new AbortController();
        const running = runSharedRuntime({ workingDirectory: home }, ready.resolve, abort.signal);
        let read: CodexAppServerClient | undefined;
        try {
            const { runtime, sessionId } = await Promise.race([ready.promise, running.then(() => { throw new Error('early exit'); })]);
            const threadId = runtime.sessions[sessionId].threadId;
            const session = state.sessions.get(sessionId)!;
            await entered.promise;
            await vi.waitFor(() => expect(report).toHaveBeenCalledWith(natural, 'delivered'));
            expect(ack).not.toHaveBeenCalled();
            await session.rpc.get(RPC_METHODS.HamletInboxDue)!({});
            expect(pin).toHaveBeenCalledWith(due, expect.objectContaining({ thread_id: threadId }));
            release.resolve();
            await vi.waitFor(() => expect(report).toHaveBeenCalledWith(due, 'delivered'), { timeout: 10_000 });
            await vi.waitFor(() => expect(ack).toHaveBeenCalledWith(natural), { timeout: 10_000 });
            read = new CodexAppServerClient({ endpoint: runtime.endpoint, token: runtime.token });
            read.setServerRequestHandler(() => {}); await initializeSharedClient(read);
            const page = record(await read.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' }));
            const turn = record((page.data as unknown[])[0]);
            const inputs = (turn.items as unknown[]).map(record).filter(item => item.type === 'userMessage');
            expect(inputs.map(item => item.clientId ?? item.clientUserMessageId)).toEqual([natural, due]);
            // Legacy history coalesces adjacent text parts into one.
            const body = (inputs[1].content as unknown[]).map(part => record(part).text).join('');
            expect(body.match(/probe-[A-D]/g)).toEqual(['probe-A', 'probe-B', 'probe-C', 'probe-D']);
        } finally {
            release.resolve(); await read?.disconnect(); abort.abort(); await running.catch(() => {});
            http.closeAllConnections(); http.close(); vi.restoreAllMocks();
            await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 45_000);

    it('binds empty roots, exchanges messages, isolates /new, and archives only the selected root', async () => {
        const home = await mkdtemp('/tmp/hamlet-shared-test-'); state.home = home;
        const ch = join(home, 'codex'); const cwd = join(home, 'work'); await mkdir(ch); await mkdir(cwd);
        vi.stubEnv('HAMLET_CODEX_AUTO_RETRY', 'true');
        vi.stubEnv('HAMLET_CODEX_RETRY_INITIAL_SECONDS', '1');
        const modelRequests: unknown[] = [];
        const http = createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on('data', chunk => chunks.push(Buffer.from(chunk)));
            request.on('end', () => {
                if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
                modelRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
                if (modelRequests.length === 1) {
                    response.writeHead(429, { 'Content-Type': 'application/json' });
                    response.end(JSON.stringify({ error: { message: 'Too Many Requests', type: 'rate_limit_error' } }));
                    return;
                }
                const id = randomUUID();
                const events = [{ type: 'response.created', response: { id } },
                    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text: 'MOCK ANSWER' }] } },
                    { type: 'response.completed', response: { id, usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } } }];
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
            });
        });
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const port = (http.address() as { port: number }).port;
        await writeFile(join(ch, 'config.toml'), `model = "mock-model"\nmodel_provider = "mock_provider"\napproval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n[model_providers.mock_provider]\nname = "Isolated mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[projects."${cwd}"]\ntrust_level = "trusted"\n`);
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home); vi.stubEnv('HAMLET_SESSION_ID', 'parent-must-not-leak');
        const { runSharedRuntime } = await import('./runtime');
        let ready!: (value: import('./runtime').RuntimeReady) => void;
        const readiness = new Promise<import('./runtime').RuntimeReady>(resolve => { ready = resolve; });
        const abort = new AbortController();
        const running = runSharedRuntime({ workingDirectory: cwd }, ready, abort.signal);
        const clients: CodexAppServerClient[] = [];
        let roots: string[] = [];
        try {
            const { runtime, sessionId } = await Promise.race([readiness, running.then(() => { throw new Error('Runtime stopped before ready'); })]);
            const connect = async () => { const client = new CodexAppServerClient({ endpoint: runtime.endpoint, token: runtime.token });
                client.setServerRequestHandler(() => {}); clients.push(client); await initializeSharedClient(client); return client; };
            const first = await connect(); const second = await connect();
            const initial = runtime.sessions[sessionId].threadId; roots.push(initial);
            const resumed = record(await first.request('thread/resume', { threadId: initial }));
            await second.request('thread/resume', { threadId: initial });
            expect(record(resumed.thread).turns).toEqual([]); expect(modelRequests).toHaveLength(0);
            expect(state.sessions.size).toBe(1);
            const web = state.sessions.get(sessionId)!;
            expect(web.state.requests).toEqual({});
            expect(web.state.completedRequests?.['old-worker']?.status).toBe('canceled');
            web.user?.({ content: { text: 'HELLO FROM WEB' } }, 'web-1');
            await vi.waitFor(() => expect(web.consumed).toContain('web-1'), { timeout: 15_000 });
            await vi.waitFor(() => expect(web.messages).toContainEqual(expect.objectContaining({ type: 'message', message: 'MOCK ANSWER' })), { timeout: 15_000 });
            expect(web.messages).toContainEqual({ user: '继续' });
            expect(modelRequests).toHaveLength(2);
            const newResponse = record(await first.request('thread/start', { cwd }));
            const next = String(record(newResponse.thread).id); roots.push(next);
            expect(next).not.toBe(initial); expect(state.sessions.size).toBe(2);
            const nextSession = [...state.sessions.values()].find(session => session.metadata.codexSessionId === next)!;
            expect(web.metadata.codexSessionId).toBe(initial);
            expect(process.env.HAMLET_SESSION_ID).toBe('parent-must-not-leak');
            await first.request('thread/archive', { threadId: next }); roots = [initial];
            await vi.waitFor(() => expect(nextSession.dead).toBe(true)); expect(web.dead).toBe(false);
            await second.request('turn/start', { threadId: initial, model: 'second-mock', input: [{ type: 'text', text: 'HELLO FROM TERMINAL', text_elements: [] }], clientUserMessageId: 'native-1' });
            await vi.waitFor(() => expect(web.messages).toContainEqual({ user: 'HELLO FROM TERMINAL' }), { timeout: 15_000 });
            await vi.waitFor(() => {
                const usageModels = web.messages.map(record).filter(body => body.type === 'token_count').map(body => body.model);
                expect(usageModels).toContain('mock-model');
                expect(usageModels).toContain('second-mock');
            }, { timeout: 15_000 });
            await first.disconnect(); expect(web.dead).toBe(false);
            await second.request('thread/archive', { threadId: initial }); roots = [];
            await running;
        } finally {
            for (const threadId of roots) {
                await clients.at(-1)?.request('thread/archive', { threadId }).catch(() => {});
            }
            abort.abort(); await running.catch(() => {});
            await Promise.all(clients.map(client => client.disconnect()));
            await new Promise<void>(resolve => http.close(() => resolve()));
            await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 60_000);
});
