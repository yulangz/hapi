import type { HamletBatch, HamletTurn } from '@hamlet/protocol/hamlet';
import { forSession, type HamletClient } from '@/hamlet/client';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SessionBootstrapResult } from '@/agent/sessionFactory';
import type { ApiSessionClient } from '@/api/apiSession';
import { logger } from '@/ui/logger';
import { listSlashCommands } from '@/modules/common/slashCommands';
import { normalizeCodexModel } from '@/modules/common/codexModels';
import { formatMessageWithAttachments } from '@/utils/attachmentFormatter';
import { RPC_METHODS } from '@hamlet/protocol/rpcMethods';
import { ImplementCodexPlanRequestSchema, type ImplementCodexPlanResult } from '@hamlet/protocol/apiTypes';
import { CodexAppServerClient, isIndeterminateError } from '../codexAppServerClient';
import { buildHamletMcpBridge, type HamletMcpBridge } from '../utils/buildHamletMcpBridge';
import { buildUserInputFromMessage } from '../utils/appServerConfig';
import { resolveCodexPermissionModeConfig } from '../utils/permissionModeConfig';
import { resolveCodexSlashCommand } from '../utils/slashCommands';
import { parseReasoningEffortValue } from '../utils/reasoningEffort';
import { SharedCodexPermissions } from './permissions';
import { CodexRetry } from './retry';
import { SharedCodexQueue } from './queue';
import { SharedCodexProjection, inputText, successfulMcpCall } from './projection';
import { getCodexSystemPrompt } from '../utils/systemPrompt';
import { record, string } from './gateway';
import { initializeSharedClient, type SharedLaunchOptions } from './launch';
import { inheritedSandbox, settingsMatch } from './settings';
import { type HistoryWindow, readPagedTurns, readRecentTurns, recentSnapshot } from './history';
import { planImplementationMessageId, planProposalForItem, planProposalForTurn } from './plan';

type RuntimeSettings = NonNullable<Parameters<ApiSessionClient['keepAlive']>[2]>;
export type RootHost = {
    directory: string; generation: string; endpoint: string; token?: string;
    settingsFor(threadId: string): Record<string, unknown> | undefined;
    create(method: 'thread/start' | 'thread/fork', params: Record<string, unknown>, parent?: SharedCodexRoot): Promise<SharedCodexRoot>;
    end(root: SharedCodexRoot, nativeArchive?: boolean): Promise<void>;
};
const SettingsSchema = z.object({
    permissionMode: z.enum(['default', 'read-only', 'safe-yolo', 'yolo']).optional(),
    model: z.string().min(1).optional(), modelReasoningEffort: z.string().nullable().optional(),
    collaborationMode: z.enum(['default', 'plan']).optional(),
    serviceTier: z.enum(['fast', 'standard']).nullable().optional(),
    personality: z.enum(['friendly', 'pragmatic', 'none']).optional()
});

/** One immutable HAMLET identity + independent subscription for one root. */
export class SharedCodexRoot {
    readonly client: CodexAppServerClient;
    readonly session: ApiSessionClient;
    bridge!: HamletMcpBridge;
    threadId = '';
    private permissions!: SharedCodexPermissions;
    private readonly retry = new CodexRetry();
    private queue!: SharedCodexQueue;
    private projection!: SharedCodexProjection;
    private readonly children = new Map<string, SharedCodexProjection>();
    private readonly ancestry = new Map<string, string | null>();
    private heartbeat?: ReturnType<typeof setInterval>;
    private work: Promise<unknown> = Promise.resolve();
    private notifications = Promise.resolve();
    private currentTurn: string | undefined;
    private latestTurn?: { id: string; status: string; planId?: string };
    private publishedPlanId: string | null | undefined;
    private submittingPlan = false;
    private steeringActive: boolean | undefined;
    private turnRevision = 0;
    private settingsRevision = 0;
    private refreshing?: Promise<void>;
    private readonly childTips = new Map<string, string>();
    private hubGap?: HistoryWindow & { children: Map<string, string> };
    private restored = false;
    private childHistory: Promise<void> = Promise.resolve();
    private readonly hamlet?: HamletClient;
    private readonly currentInputs = new Map<string, HamletTurn['inputs'][number]>();
    private polling = false;
    private inboxProbe?: { id: string; cursor?: string; running: boolean; retryAt: number };
    private readonly pendingReceipts = new Set<string>();
    private reporting = false;
    private nextReport = 0;
    private nextIdlePoll = 0;
    private enabledInbox = false;
    private interrupted = false;
    private yieldingTurn?: string;
    private stoppedTurn?: string;
    private closed = false;
    private stopping = false;
    private closing?: Promise<void>;
    private readonly controls = new Set<Promise<unknown>>();
    private reconnecting = false;
    private settings: RuntimeSettings = {};
    private settingsNative: Record<string, unknown> = {};
    private settingsNotification?: Record<string, unknown>;
    private readonly settingsListeners = new Set<() => void>();
    private ready!: () => void;
    private readonly bound = new Promise<void>(resolve => { this.ready = resolve; });

    constructor(readonly bootstrap: SessionBootstrapResult, private readonly host: RootHost) {
        this.session = bootstrap.session;
        this.hamlet = forSession(this.session.sessionId);
        this.client = new CodexAppServerClient({ endpoint: host.endpoint, token: host.token, cwd: bootstrap.workingDirectory });
        this.client.setNotificationHandler((method, params) => {
            const p = record(params);
            if (method === 'serverRequest/resolved') {
                this.permissions?.resolved(string(record(params).threadId) ?? '', record(params).requestId); return;
            }
            if (method === 'thread/settings/updated' && record(params).threadId === this.threadId) this.acceptSettings(record(record(params).threadSettings));
            if (record(params).threadId === this.threadId) {
                if (method === 'thread/archived') this.retry.cancel();
                if (method === 'item/started' && p.turnId === this.currentTurn && record(p.item).type === 'userMessage') {
                    this.retry.input(record(p.item).clientId ?? record(p.item).clientUserMessageId);
                }
                if (method === 'turn/started') {
                    this.stoppedTurn = undefined;
                    this.retry.started();
                    this.turnRevision++; this.currentTurn = string(record(record(params).turn).id); this.interrupted = false;
                    this.currentInputs.clear();
                    this.rememberInputs(record(p.turn).items);
                    if (this.currentTurn) this.latestTurn = { id: this.currentTurn, status: 'inProgress' };
                    this.publishSteering();
                }
                if (this.hamlet && this.currentTurn && p.turnId === this.currentTurn &&
                    (method === 'item/started' || method === 'item/completed') && record(p.item).type === 'userMessage') {
                    this.turnRevision++;
                    this.rememberInputs([p.item]);
                }
                if (method === 'item/completed' && this.hamlet && this.currentTurn && p.turnId === this.currentTurn && this.yieldingTurn !== p.turnId) {
                    const item = record(p.item);
                    if (item.server === 'hamlet' && item.tool === 'wait_message' && successfulMcpCall(item)) {
                        const turnId = this.currentTurn;
                        this.yieldingTurn = turnId;
                        void this.client.request('turn/interrupt', { threadId: this.threadId, turnId }).catch(error => {
                            if (this.currentTurn === turnId) logger.debug('[Hamlet] Could not yield turn', error);
                        });
                    }
                }
                if (method === 'turn/completed' && (!this.currentTurn || record(record(params).turn).id === this.currentTurn)) {
                    if (this.currentTurn && this.currentTurn !== this.stoppedTurn && !this.stopping && !this.closed && !this.reconnecting && !this.yieldingTurn) {
                        const turnId = this.currentTurn;
                        this.retry.finish(record(p.turn), async (id, valid) => {
                            await this.work;
                            const idle = () => valid() && !this.currentTurn && this.latestTurn?.id === turnId
                                && this.latestTurn.status === 'failed' && !this.closed && !this.stopping
                                && !this.reconnecting && this.client.isInitialized();
                            if (idle()) await this.queue.enqueue(id, buildUserInputFromMessage('继续'), false, idle);
                        }, text => this.notice(text));
                    }
                    this.turnRevision++; this.currentTurn = undefined; this.interrupted = record(record(params).turn).status === 'interrupted';
                    this.currentInputs.clear();
                    if (this.yieldingTurn && this.yieldingTurn === record(p.turn).id) {
                        this.yieldingTurn = undefined;
                        // Native interruption pauses already queued user input. Resume it if present.
                        if (this.interrupted) void this.startQueuedAfterWait().catch(error => logger.debug('[Hamlet] Resume queued input', error));
                    }
                    this.publishSteering();
                }
                if (method === 'item/completed' && this.latestTurn && this.latestTurn.id === p.turnId) {
                    const planId = planProposalForItem(this.threadId, this.latestTurn.id, p.item);
                    if (planId) { this.turnRevision++; this.latestTurn.planId = planId; }
                }
                if (method === 'turn/completed') {
                    const turn = record(p.turn);
                    const id = string(turn.id);
                    if (id && (!this.latestTurn || this.latestTurn.id === id)) {
                        this.latestTurn = { id, status: string(turn.status) ?? 'unknown',
                            planId: planProposalForTurn(this.threadId, turn) ?? this.latestTurn?.planId };
                    }
                }
                this.publishPlan();
            }
            const modelAtReceipt = record(params).threadId === this.threadId ? this.settings.model ?? undefined : undefined;
            this.notifications = this.notifications.then(() => this.notification(method, params, modelAtReceipt)).catch(error => logger.debug('[Codex shared] projection', error));
        });
        this.client.setTransportAbandonedHandler(() => { void this.reconnect(); });
        this.session.onUserMessage((message, localId) => {
            this.retry.cancel();
            this.work = this.work.catch(() => {}).then(async () => {
                await this.bound;
                if (this.closed || this.stopping) return;
                const id = localId ?? randomUUID();
                // A replacement worker may have the Hub's turn index but no
                // local ledger. Check that turn before replaying a pending write.
                const prior = this.projection.turnFor(id);
                if (prior && !this.queue.owns(id)) {
                    const thread = await this.readThread(this.threadId, prior);
                    const turn = Array.isArray(thread.turns) && thread.turns.map(record).find(t => t.id === prior);
                    if (!turn || !Array.isArray(turn.items) || !turn.items.map(record).some(item =>
                        item.type === 'userMessage' && this.userMessageId(item) === id)) {
                        throw new Error('Previous native input could not be verified');
                    }
                    await this.queue.committed(id);
                    return;
                }
                const text = formatMessageWithAttachments(message.content.text, message.content.attachments);
                const resolved = text.trim().startsWith('/') ? await this.queue.command(id, () => this.command(text)) : text;
                if (resolved === null) { this.session.emitMessagesConsumed([id], { clearQueuedThinkingGrace: true }); return; }
                const skills = this.hamlet && resolved.trimStart().startsWith('$')
                    ? (await this.client.listSkills({ cwds: [this.bootstrap.workingDirectory] })).data?.flatMap(row => row.skills)
                    : undefined;
                await this.queue.enqueue(id, buildUserInputFromMessage(resolved, skills), this.interrupted);
            }).catch(error => this.notice(`Message not confirmed: ${error instanceof Error ? error.message : error}. Inspect the queue before retrying.`));
        });
        this.session.onCancelQueuedMessage(async id => { await this.bound; return this.stopping ? 'indeterminate' : this.queue.cancel(id); });
        // Absence from history is NOT proof an uncertain mutation failed.
        this.session.onRetryQueuedMessage(async id => {
            await this.bound;
            if (this.stopping) return false;
            await this.refresh();
            return ['rejected', 'canceled', 'released'].includes(this.queue.state(id) ?? '');
        });
        this.session.onReconnect(() => {
            if (!this.threadId || this.closed || this.stopping) return;
            // An emitted socket packet is not a durable hub acknowledgement.
            // Catch up through the last pre-disconnect turn, even after a long outage.
            const gap = this.hubGap;
            this.projection?.reset();
            this.steeringActive = undefined;
            this.publishedPlanId = undefined;
            void this.recover(gap).then(() => {
                if (this.hubGap === gap) this.hubGap = undefined;
                return this.refreshChildren(false, gap?.children);
            }).then(() => this.queue.replay())
                .catch(error => logger.debug('[Codex shared] hub resync', error));
        }, () => {
            // A second disconnect during recovery must retain the earliest gap.
            if (this.enabledInbox) this.hubGap = this.hubGap ? { ...this.hubGap } : this.captureGap();
        });
    }

    async prepare(): Promise<void> {
        // Descendants share this bridge. The projection applies successful
        // root title calls so a child cannot rename the parent session.
        this.bridge = await buildHamletMcpBridge(this.session, { exportSessionEnv: false, emitTitleSummary: false,
            skillLookup: { workingDirectory: this.bootstrap.workingDirectory, flavor: 'codex' } });
        await initializeSharedClient(this.client);
        this.permissions = new SharedCodexPermissions(this.session, this.client, this.host.generation);
        this.client.setServerRequestHandler(request => { void this.receiveRequest(request); });
    }
    private async receiveRequest(request: { id: string | number; method: string; params: unknown }): Promise<void> {
        await this.bound;
        if (this.closed || this.stopping) return;
        const threadId = string(record(request.params).threadId);
        // App-server automatically subscribes every initialized connection to
        // newly created threads, including siblings. Never answer their calls.
        if (threadId && await this.ownsThread(threadId)) this.permissions.receive(request);
    }
    private async ownsThread(threadId: string): Promise<boolean> {
        const visited = new Set<string>();
        let candidate: string | null = threadId;
        while (candidate && !visited.has(candidate)) {
            if (candidate === this.threadId) return true;
            visited.add(candidate);
            if (!this.ancestry.has(candidate)) {
                try {
                    const thread = record(record(await this.client.request('thread/read', { threadId: candidate, includeTurns: false })).thread);
                    this.ancestry.set(candidate, string(thread.parentThreadId) ?? null);
                } catch { return false; }
            }
            candidate = this.ancestry.get(candidate) ?? null;
        }
        return false;
    }
    config(params: Record<string, unknown>): Record<string, unknown> {
        return { ...params, cwd: params.cwd ?? this.bootstrap.workingDirectory,
            developerInstructions: params.developerInstructions ?? (getCodexSystemPrompt() || undefined), config: {
            ...record(params.config), 'mcp_servers.hamlet': this.bridge.mcpServers.hamlet,
            'shell_environment_policy.set.HAMLET_SESSION_ID': this.session.sessionId
        } };
    }
    async bind(threadId: string, response: Record<string, unknown>, subscribe: boolean): Promise<void> {
        if (this.threadId && this.threadId !== threadId) throw new Error('Cannot retarget a shared HAMLET session');
        this.restored = this.bootstrap.metadata?.codexSessionId === threadId;
        this.threadId = threadId;
        // Cold history can take longer than the hub's session expiry window.
        this.heartbeat ??= setInterval(() => this.alive(), 2_000);
        this.queue = new SharedCodexQueue(this.client, threadId, join(this.host.directory, `${this.session.sessionId}.queue.json`),
            (ids, steered) => this.session.emitMessagesConsumed(ids, { steered }), ids => this.session.emitSteerIndeterminate(ids),
            (id, input) => { if (!id.startsWith('hamlet:')) this.session.syncNativeQueuedMessage(id, input === null ? null : inputText(input)); },
            ids => this.session.setSteerDeliveryState(ids, 'queued'));
        await this.queue.load();
        this.projection = new SharedCodexProjection(this.session, threadId, async id => {
            const previous = this.queue.state(id);
            await this.queue.committed(id);
            if (id.startsWith('hamlet:steer:')) await this.hamlet?.ack(id);
            else if (this.hamlet && id.startsWith('hamlet:') && previous !== 'consumed' &&
                (previous !== undefined || this.currentInputs.has(id))) {
                // Report acceptance during the turn. Keep idle ACK separate:
                // it is also the barrier for main-agent handoff.
                this.nextIdlePoll = 0;
                this.pendingReceipts.add(id);
                void this.reportReceipts();
            }
        });
        this.session.updateMetadata(metadata => ({ ...metadata, codexSessionId: threadId, capabilities: {
            ...metadata.capabilities, concurrentClients: true, terminal: true,
            // In-place rewind needs a native + hub commit barrier. Do not
            // advertise a destructive operation we cannot make atomic yet.
            conversationHistory: { forkCurrent: !this.hamlet, forkAtMessage: !this.hamlet, rewindToMessage: false }
        } }));
        this.session.updateAgentState(state => ({ ...state, controlledByUser: false, startingMode: undefined, codexPlanProposalId: null, requests: {},
            completedRequests: { ...state.completedRequests, ...Object.fromEntries(Object.entries(state.requests ?? {}).map(([id, request]) =>
                [id, { ...request, completedAt: Date.now(), status: 'canceled' as const }])) }
        }));
        if (subscribe) response = record(await this.client.request('thread/resume', { threadId, excludeTurns: true }));
        this.acceptSettings(response); this.acceptSettings(this.host.settingsFor(threadId) ?? {});
        const snapshot = record(response.thread);
        const initial = this.restored && Array.isArray(snapshot.turns)
            ? { ...snapshot, turns: recentSnapshot(snapshot.turns) } : snapshot;
        await this.projection.history(initial, () => this.stopping || this.closed);
        // Preserve the initial import of an unbound native thread or a new fork.
        await this.refresh(this.restored ? {} : 'all');
    }
    async activate(options: SharedLaunchOptions = {}): Promise<void> {
        // Restored input cannot run before the cold-resume settings are applied.
        await this.initialSettings(options);
        if (this.stopping) throw new Error('Codex execution is stopping');
        this.registerControls(); this.ready(); this.enabledInbox = true;
        this.heartbeat ??= setInterval(() => this.alive(), 2_000); this.alive(); this.session.emitSessionReady();
        // Completed descendants are transcript backfill, not an admission
        // barrier for the restored root or its durable input queue.
        void this.refreshChildren(true).catch(error => logger.debug('[Codex shared] child history unavailable', error));
    }
    private publishSteering(): void {
        const active = Boolean(this.currentTurn) && !this.stopping && !this.closed && !this.reconnecting && this.client.isInitialized();
        if (this.steeringActive === active) return;
        this.steeringActive = active;
        this.session.updateAgentState(state => ({ ...state, steeringActive: active }));
    }
    private async startQueuedAfterWait(): Promise<void> {
        if ((await this.queue.list()).length && !this.currentTurn) {
            await this.client.request('thread/queue/start', { threadId: this.threadId });
        }
    }
    private async reportReceipts(): Promise<void> {
        if (!this.hamlet || this.reporting || !this.pendingReceipts.size || Date.now() < this.nextReport) return;
        this.reporting = true;
        try {
            for (const id of this.pendingReceipts) {
                await this.hamlet.report(id, 'delivered');
                this.pendingReceipts.delete(id);
            }
        } catch (error) {
            this.nextReport = Date.now() + 5000;
            logger.debug('[Hamlet] Receipt pending', error);
        } finally { this.reporting = false; }
    }
    private async reconcileSteer(id: string, target: NonNullable<HamletBatch['target']>): Promise<void> {
        if (target.thread_id !== this.threadId) return;
        const pinned = this.queue.steerTurn(id);
        if (pinned && pinned !== target.turn_id) return;
        if (this.queue.state(id) === 'rejected') {
            await this.hamlet!.report(id, 'release', target);
            return;
        }
        // Never reuse a refresh started before submission. A terminal turn
        // cannot accept a late request with this expectedTurnId.
        const thread = await this.readThread(target.thread_id, target.turn_id);
        if (thread.id !== target.thread_id || !Array.isArray(thread.turns)) return;
        const matching = thread.turns.map(record).filter(turn => turn.id === target.turn_id);
        if (matching.length !== 1 || !Array.isArray(matching[0].items)) return;
        const turn = matching[0];
        const items = matching[0].items.map(record);
        const inputs = items.filter(item => item.type === 'userMessage');
        const clientId = (item: Record<string, unknown>) => string(item.clientId ?? item.clientUserMessageId);
        // Let notifications already received over this connection win a race
        // with history, including the event that arrived before the RPC reply.
        await this.notifications;
        if (this.closed || this.stopping || this.reconnecting || !this.client.isInitialized()) return;
        if (this.queue.state(id) === 'consumed' || inputs.some(item => clientId(item) === id)) {
            if (this.queue.state(id) !== 'consumed') await this.queue.committed(id);
            await this.hamlet!.report(id, 'delivered');
            return;
        }
        if (!['interrupted', 'completed', 'failed'].includes(string(turn.status) ?? '') ||
            (turn.itemsView !== undefined && turn.itemsView !== 'full') ||
            items.some(item => !string(item.type)) || inputs.some(item => !clientId(item))) return;
        if (this.currentTurn === target.turn_id) {
            // A dropped turn/completed notification can leave local state stale.
            // Refresh it, then require another fresh check before releasing.
            if (record(thread.status).type === 'idle') await this.refresh();
            return;
        }
        await this.hamlet!.report(id, 'release', target);
    }

    // queue/changed can precede turn/started and userMessage by an entire
    // compaction. An absent queue row is not negative evidence. Probe only
    // for this ID, without holding the poll lock or replaying the transcript.
    private probeInbox(id: string): void {
        if (this.inboxProbe?.id !== id) this.inboxProbe = { id, running: false, retryAt: 0 };
        const probe = this.inboxProbe;
        if (probe.running || Date.now() < probe.retryAt) return;
        const valid = () => this.inboxProbe === probe && this.queue.state(id) !== 'consumed'
            && !this.closed && !this.stopping && !this.reconnecting && this.client.isInitialized();
        probe.running = true;
        const check = async () => {
            // Always revisit the head for delayed commits. Advance one older
            // page per check for a dropped event followed by other user turns.
            for (const cursor of probe.cursor ? [undefined, probe.cursor] : [undefined]) {
                if (!valid()) return;
                const page = record(await this.client.request('thread/turns/list', {
                    threadId: this.threadId, cursor, limit: 1, sortDirection: 'desc', itemsView: 'full'
                }));
                if (!valid() || !Array.isArray(page.data)) return;
                for (const value of page.data) {
                    const turn = record(value);
                    if (!string(turn.id) || !Array.isArray(turn.items)) continue;
                    if (!turn.items.map(record).some(item => item.type === 'userMessage' &&
                        (item.clientId ?? item.clientUserMessageId) === id)) continue;
                    await this.queue.committed(id);
                    this.nextIdlePoll = 0;
                    this.pendingReceipts.add(id);
                    void this.reportReceipts();
                    return;
                }
                if (!probe.cursor || cursor) probe.cursor = string(page.nextCursor);
            }
        };
        void check().catch(error => {
            probe.cursor = undefined;
            logger.debug('[Hamlet] Inbox history probe', error);
        }).finally(() => {
            probe.running = false;
            probe.retryAt = Date.now() + 5_000;
        });
    }
    private async pollInbox(due = false): Promise<void> {
        const hub = this.hamlet;
        const turn = this.currentTurn;
        const available = () => !this.closed && !this.stopping && !this.reconnecting && this.client.isInitialized();
        if (!hub || this.polling || !this.enabledInbox || !available() || (turn && !due) ||
            (!due && Date.now() < this.nextIdlePoll)) return;
        this.polling = true;
        try {
            const batch = await hub.batch(Boolean(turn));
            if (!batch || !available()) return;
            const { id } = batch;
            if (this.inboxProbe?.id !== id) this.inboxProbe = undefined;
            const forced = id.startsWith('hamlet:due:');
            const state = this.queue.state(id);
            if (state === 'consumed') {
                this.inboxProbe = undefined;
                if (forced || turn || this.currentTurn) await hub.report(id, 'delivered');
                else await hub.ack(id);
                return;
            }
            if (forced && batch.target) {
                this.nextIdlePoll = Date.now() + 2000;
                await this.reconcileSteer(id, batch.target);
                return;
            }
            if (state === 'unknown' || state === 'submitted' || batch.uncertain) {
                // Unpinned native queue submissions cannot be disproved by a
                // missing history item. Retry positive reconciliation periodically.
                this.nextIdlePoll = Date.now() + 5_000;
                if (!batch.uncertain) await hub.report(id, 'uncertain');
                if (available()) this.probeInbox(id);
                return;
            }
            if (batch.reconcile_only || forced !== Boolean(turn) || (forced && state === 'rejected')) {
                // A previous idle claim raced a user turn, or a due claim
                // outlived its turn. Never submit it under both delivery modes.
                if (state === 'queued') {
                    const canceled = await this.queue.cancel(id);
                    if (canceled !== true) {
                        await hub.report(id, canceled === 'consumed' ? 'delivered' : 'uncertain');
                        return;
                    }
                }
                await hub.report(id, 'release');
                return;
            }
            if (state === 'queued') return;
            const input = await hub.input(batch, this.session.sessionId);
            if (!available() || turn !== this.currentTurn || (turn && this.yieldingTurn === turn)) {
                await hub.report(id, 'release');
                return;
            }
            if (!turn) {
                this.retry.cancel();
                await this.queue.enqueue(id, input, this.interrupted);
                return;
            }
            // Pinned native steer only. The parent control RPC also supports
            // interrupt; the inbox must never enter that branch.
            const target = { thread_id: this.threadId, turn_id: turn };
            if (!await hub.pin(id, target)) return;
            if (!available() || turn !== this.currentTurn || this.yieldingTurn === turn) {
                await hub.report(id, 'release', target);
                return;
            }
            const result = await this.queue.steer(id, turn, input);
            if (!result.steered && !result.indeterminate && this.queue.state(id) !== 'consumed') {
                await hub.report(id, 'release', target);
            }
        } catch (error) {
            this.nextIdlePoll = Date.now() + 2000;
            logger.debug('[Hamlet] Inbox delivery', error);
        } finally { this.polling = false; }
    }
    private alive(): void {
        void this.reportReceipts();
        void this.pollInbox();
        this.publishSteering();
        this.publishPlan();
        if (!this.closed) this.session.keepAlive(Boolean(this.currentTurn), undefined, this.settings);
    }
    private availablePlanId(): string | null {
        if (this.currentTurn || this.latestTurn?.status !== 'completed' || this.settings.collaborationMode !== 'plan'
            || this.stopping || this.closed || this.reconnecting || this.submittingPlan || !this.client.isInitialized()) return null;
        const id = this.latestTurn.planId;
        // An uncertain/accepted submission must never become a fresh Execute button after reconnect.
        return id && !this.queue?.owns(planImplementationMessageId(id)) ? id : null;
    }
    private publishPlan(): void {
        const id = this.availablePlanId();
        if (id === this.publishedPlanId) return;
        this.publishedPlanId = id;
        this.session.updateAgentState(state => ({ ...state, codexPlanProposalId: id }));
    }
    acceptSettings(value: Record<string, unknown>): void {
        if (typeof value.model !== 'string') return;
        this.settingsRevision++;
        if ('collaborationMode' in value && 'sandboxPolicy' in value) this.settingsNotification = value;
        this.settingsNative = { ...this.settingsNative, ...value };
        const sandbox = record(value.sandboxPolicy ?? value.sandbox).type;
        this.settings = { ...this.settings, model: value.model,
            modelReasoningEffort: string(value.effort ?? value.reasoningEffort) ?? null,
            ...(sandbox ? { permissionMode: sandbox === 'dangerFullAccess' ? 'yolo' : sandbox === 'readOnly' ? 'read-only' : 'default' } : {}),
            ...('serviceTier' in value ? { serviceTier: value.serviceTier === 'priority' ? 'fast' : 'standard' } : {}),
            ...('collaborationMode' in value ? { collaborationMode: record(value.collaborationMode).mode === 'plan' ? 'plan' as const : 'default' as const } : {})
        };
        for (const listener of this.settingsListeners) listener();
        this.publishPlan();
    }
    private async notification(method: string, params: unknown, modelAtReceipt?: string): Promise<void> {
        if (!this.threadId || this.closed) return;
        const p = record(params);
        if (method === 'thread/started') {
            const thread = record(p.thread); const id = string(thread.id);
            if (id) this.ancestry.set(id, string(thread.parentThreadId) ?? null);
        }
        const eventThread = string(p.threadId) ?? string(record(p.thread).id);
        if (eventThread && eventThread !== this.threadId) {
            if (!await this.ownsThread(eventThread)) return;
            let projection = this.children.get(eventThread);
            if (!projection) {
                projection = new SharedCodexProjection(this.session, eventThread, async () => {}, this.threadId);
                this.children.set(eventThread, projection);
            }
            const turnId = string(p.turnId) ?? string(record(p.turn).id);
            if (turnId) this.childTips.set(eventThread, turnId);
            await projection.notification(method, params); return;
        }
        if (method === 'turn/completed') this.session.sendSessionEvent({ type: 'ready' });
        if (method === 'thread/name/updated' && (typeof p.threadName === 'string' || p.threadName === null)) {
            const name = p.threadName ?? undefined; this.session.updateMetadata(metadata => ({ ...metadata, name }));
        }
        if (method === 'thread/archived') { await this.host.end(this, false); return; }
        if (method === 'thread/queue/changed') await this.queue.reconcile();
        await this.projection.notification(method, params, modelAtReceipt); this.alive();
    }
    async readThread(threadId = this.threadId, target?: string, scope: HistoryWindow | 'all' = 'all'): Promise<Record<string, unknown>> {
        const recent = scope !== 'all' && !target ? scope : undefined;
        let thread = record(record(await this.client.request('thread/read', { threadId, includeTurns: false })).thread);
        if (thread.historyMode === 'paginated' || thread.historyMode === 'legacy') {
            thread.turns = recent
                ? await readRecentTurns(this.client, threadId, thread.historyMode, recent.through)
                : await readPagedTurns(this.client, threadId, target);
        } else {
            thread = record(record(await this.client.request('thread/read', { threadId, includeTurns: true })).thread);
            if (recent && Array.isArray(thread.turns)) thread.turns = recentSnapshot(thread.turns, recent.through);
        }
        return thread;
    }
    private captureGap() {
        return { through: this.latestTurn?.id, children: new Map(this.childTips) };
    }
    private async recover(gap?: HistoryWindow): Promise<void> {
        // A snapshot started before the disconnect can miss the entire outage.
        while (this.refreshing) await this.refreshing.catch(() => {});
        await this.refresh(gap && !gap.through ? 'all' : { through: gap?.through });
    }
    refresh(scope: HistoryWindow | 'all' = {}): Promise<void> {
        return this.refreshing ??= this.refreshNow(scope).finally(() => { this.refreshing = undefined; });
    }
    private async refreshNow(scope: HistoryWindow | 'all'): Promise<void> {
        if (!this.threadId || this.closed || !this.client.isInitialized()) return;
        const revision = this.turnRevision;
        const thread = await this.readThread(this.threadId, undefined, scope);
        const turns = Array.isArray(thread.turns) ? thread.turns.map(record) : [];
        if (revision === this.turnRevision) {
            const active = turns.find(turn => turn.status === 'inProgress');
            this.currentTurn = string(active?.id);
            this.currentInputs.clear();
            this.rememberInputs(active?.items);
            this.interrupted = turns.at(-1)?.status === 'interrupted';
            const last = turns.at(-1);
            const id = string(last?.id);
            this.latestTurn = id && last ? { id, status: string(last.status) ?? 'unknown', planId: planProposalForTurn(this.threadId, last) } : undefined;
        }
        await this.projection.history(thread, () => this.stopping || this.closed); await this.queue.reconcile(); this.alive();
    }
    private refreshChildren(subscribe: boolean, gap?: Map<string, string>): Promise<void> {
        const pending = this.childHistory.catch(() => {}).then(() => this.refreshChildrenNow(subscribe, gap));
        this.childHistory = pending;
        return pending;
    }
    private async refreshChildrenNow(subscribe: boolean, gap?: Map<string, string>): Promise<void> {
        if (this.stopping || this.closed) return;
        let cursor: string | undefined;
        do {
            if (this.stopping || this.closed) return;
            const page = record(await this.client.request('thread/list', { ancestorThreadId: this.threadId, cursor,
                sourceKinds: ['subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther'] }));
            for (const value of Array.isArray(page.data) ? page.data : []) {
                const thread = record(value); const id = string(thread.id);
                if (id && id !== this.threadId) this.ancestry.set(id, string(thread.parentThreadId) ?? null);
                if (id && id !== this.threadId && await this.ownsThread(id) && !this.children.has(id)) {
                    this.children.set(id, new SharedCodexProjection(this.session, id, async () => {}, this.threadId));
                }
            }
            cursor = string(page.nextCursor);
        } while (cursor);
        const loaded = new Set<string>(); cursor = undefined;
        if (subscribe && this.children.size) do {
            const page = record(await this.client.request('thread/loaded/list', { cursor }));
            for (const id of Array.isArray(page.data) ? page.data : []) if (typeof id === 'string') loaded.add(id);
            cursor = string(page.nextCursor);
        } while (cursor);
        for (const [id, projection] of this.children) {
            if (this.stopping || this.closed) return;
            // Replaying a completed/unloaded child must not start its engine.
            try {
                if (subscribe && loaded.has(id)) await this.client.request('thread/resume', { threadId: id, excludeTurns: true });
                projection.reset();
                const through = gap?.get(id);
                // A child created during an outage has no pre-disconnect turn.
                const scope = gap ? (through ? { through } : 'all') : (this.restored ? {} : 'all');
                const thread = await this.readThread(id, undefined, scope);
                const tip = Array.isArray(thread.turns) ? string(record(thread.turns.at(-1)).id) : undefined;
                if (tip) this.childTips.set(id, tip);
                await projection.history(thread, () => this.stopping || this.closed);
            } catch (error) { logger.debug('[Codex shared] child history unavailable', { id, error }); }
        }
    }
    nativeQueueDeleted(nativeId: string): Promise<void> { return this.queue.deleted(nativeId); }
    replaySettings(): Array<{ method: string; params: unknown }> {
        return this.settingsNotification ? [{ method: 'thread/settings/updated', params: {
            threadId: this.threadId, threadSettings: this.settingsNotification
        } }] : [];
    }
    private async reconnect(): Promise<void> {
        if (this.closed || this.stopping || this.reconnecting || !this.threadId) return;
        this.retry.cancel();
        const gap = this.captureGap();
        this.reconnecting = true; this.publishSteering(); this.publishPlan(); this.permissions.close();
        try {
            while (!this.closed && !this.stopping) {
                try {
                    await initializeSharedClient(this.client);
                    if (this.stopping) return;
                    this.permissions = new SharedCodexPermissions(this.session, this.client, `${this.host.generation}:${randomUUID()}`);
                    this.client.setServerRequestHandler(request => { void this.receiveRequest(request); });
                    const settingsRevision = this.settingsRevision;
                    const response = record(await this.client.request('thread/resume', { threadId: this.threadId, excludeTurns: true }));
                    const observedSettings = this.settingsRevision !== settingsRevision;
                    this.acceptSettings(response);
                    if (!observedSettings) this.acceptSettings(this.host.settingsFor(this.threadId) ?? {});
                    this.projection.reset(); await this.recover(gap); this.queue.replay(); await this.refreshChildren(true, gap.children);
                    return;
                } catch (error) {
                    this.permissions.close();
                    logger.debug('[Codex shared] reconnect', error); await new Promise(resolve => setTimeout(resolve, 1_000));
                }
            }
        } finally { this.reconnecting = false; this.publishSteering(); this.publishPlan(); }
    }
    async applySettings(raw: unknown): Promise<{ applied: RuntimeSettings }> {
        const config = SettingsSchema.parse(raw);
        if (config.permissionMode === 'safe-yolo') throw new Error('safe-yolo is not a native shared permission mode; choose default, read-only, or yolo');
        if (Object.keys(config).length === 0) return { applied: this.settings };
        if (typeof config.modelReasoningEffort === 'string') config.modelReasoningEffort = parseReasoningEffortValue(config.modelReasoningEffort);
        if (config.modelReasoningEffort === null) {
            // Native public null means "leave effort alone", not reset. Resolve
            // the selected model's real default instead of publishing a false reset.
            let cursor: string | undefined;
            do {
                const page = await this.client.listModels({ cursor, includeHidden: true });
                const model = page.data?.find(model => (model.model ?? model.id) === (config.model ?? this.settingsNative.model));
                if (model?.defaultReasoningEffort) { config.modelReasoningEffort = model.defaultReasoningEffort; break; }
                cursor = page.nextCursor ?? undefined;
            } while (cursor);
            if (config.modelReasoningEffort === null) throw new Error('Codex did not report a default reasoning effort; choose an explicit effort');
        }
        const revision = this.settingsRevision;
        const permission = config.permissionMode && resolveCodexPermissionModeConfig(config.permissionMode);
        const params = { threadId: this.threadId,
            ...(config.model ? { model: config.model } : {}),
            ...(config.personality ? { personality: config.personality } : {}),
            ...(config.modelReasoningEffort !== undefined ? { effort: config.modelReasoningEffort } : {}),
            ...(config.serviceTier !== undefined ? { serviceTier: config.serviceTier === 'fast' ? 'priority' : null } : {}),
            ...(permission ? { approvalPolicy: permission.approvalPolicy, sandboxPolicy: permission.sandboxPolicy } : {}),
            ...(config.collaborationMode ? { collaborationMode: { mode: config.collaborationMode, settings: {
                model: config.model ?? this.settings.model, reasoning_effort: config.modelReasoningEffort ?? this.settings.modelReasoningEffort,
                developer_instructions: null
            } } } : {})
        };
        let changed!: () => void;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const accepted = new Promise<void>((resolve, reject) => {
            changed = () => { if (this.settingsRevision > revision && settingsMatch(this.settingsNative, params)) resolve(); };
            this.settingsListeners.add(changed);
            timer = setTimeout(() => reject(new Error('Native settings update is not confirmed; reconnect before retrying')), 15_000);
        });
        void accepted.catch(() => {});
        try {
            await this.client.request('thread/settings/update', params);
            // The RPC only acknowledges queueing the settings operation. The
            // native notification, not our submitted candidate, establishes state.
            await accepted; this.alive(); return { applied: this.settings };
        } finally { clearTimeout(timer); this.settingsListeners.delete(changed); }
    }
    async initialSettings(options: SharedLaunchOptions): Promise<void> {
        if (options.collaborationMode) await this.applySettings({ collaborationMode: options.collaborationMode });
    }
    private async implementPlan(planId: string): Promise<ImplementCodexPlanResult> {
        const unavailable = (): ImplementCodexPlanResult => ({ ok: false, code: 'unavailable', error: 'Codex is disconnected or stopping. Reconnect before implementing the plan.' });
        const stale = (): ImplementCodexPlanResult => ({ ok: false, code: 'stale_plan', error: 'This plan is no longer actionable. Refresh the conversation.' });
        const localId = planImplementationMessageId(planId);
        if (this.closed || this.stopping || this.reconnecting || !this.client.isInitialized()) return unavailable();
        try {
            // A reconnect snapshot may have started before this action arrived.
            await this.refreshing;
            await this.refresh();
            const prior = this.queue.state(localId);
            if (prior === 'queued' || prior === 'consumed') return { ok: true };
            if (prior) return { ok: false, code: 'indeterminate', error: 'This implementation was already submitted. Check the queue and conversation before sending again.' };
            const before = await this.queue.list();
            if (this.availablePlanId() !== planId || before.length) return stale();
            const revision = this.turnRevision;
            this.submittingPlan = true; this.publishPlan();
            await this.applySettings({ collaborationMode: 'default' });
            const queued = await this.queue.list();
            if (this.closed || this.stopping || this.reconnecting || !this.client.isInitialized()) return unavailable();
            if (this.turnRevision !== revision || this.currentTurn || this.latestTurn?.planId !== planId
                || this.settings.collaborationMode !== 'default' || queued.length) return stale();
            await this.queue.enqueue(localId, buildUserInputFromMessage('Implement the plan.'));
            return { ok: true };
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            return { ok: false, code: isIndeterminateError(error) || this.queue.state(localId) === 'unknown' ? 'indeterminate' : 'failed',
                error: `Plan implementation was not confirmed: ${detail}. Check the mode, queue and conversation before retrying.` };
        } finally { this.submittingPlan = false; this.publishPlan(); }
    }
    private rememberInputs(items: unknown): void {
        if (!this.hamlet || !Array.isArray(items)) return;
        for (const value of items) {
            const item = record(value);
            const id = string(item.clientId ?? item.clientUserMessageId) ?? string(item.id);
            if (item.type !== 'userMessage' || !id || !Array.isArray(item.content)) continue;
            this.currentInputs.set(id, id.startsWith('hamlet:') ? { batch_id: id } : { message_id: id, content: item.content });
        }
    }
    private registerControls(): void {
        const rpc = { registerHandler: (method: string, handler: (raw: unknown) => Promise<unknown>) => {
            this.session.rpcHandlerManager.registerHandler(method, async (raw: unknown) => {
                if (this.stopping) throw new Error('Codex execution is stopping; resume when inactive');
                const pending = handler(raw); this.controls.add(pending);
                try { return await pending; } finally { this.controls.delete(pending); }
            });
        } };
        if (this.hamlet) rpc.registerHandler(RPC_METHODS.HamletInboxDue, async () => {
            await this.pollInbox(true);
            return { ok: true };
        });
        if (this.hamlet) rpc.registerHandler(RPC_METHODS.HamletControlTurn, async raw => {
            const { turn_id, batch } = raw as { turn_id: string; batch?: HamletBatch };
            if (this.reconnecting || !this.client.isInitialized()) throw new Error('Codex disconnected');
            if (batch && this.queue.state(batch.id) === 'consumed') {
                await this.hamlet!.ack(batch.id);
                return { status: 'delivered' };
            }
            if (!turn_id || this.currentTurn !== turn_id) return { status: 'turn_changed' };
            if (!batch) {
                this.stoppedTurn = turn_id;
                this.retry.cancel();
                await this.client.request('turn/interrupt', { threadId: this.threadId, turnId: turn_id });
                return { status: 'interrupt_requested' };
            }
            const input = await this.hamlet!.input(batch, this.session.sessionId);
            const result = await this.queue.steer(batch.id, turn_id, input);
            if (result.steered || this.queue.state(batch.id) === 'consumed') {
                await this.hamlet!.ack(batch.id);
                return { status: 'delivered' };
            }
            return { status: result.indeterminate ? 'unconfirmed' : 'rejected', error: result.error };
        });
        if (this.hamlet) rpc.registerHandler(RPC_METHODS.HamletCurrentTurn, async () => {
            if (this.reconnecting || !this.client.isInitialized()) throw new Error('Codex disconnected');
            return this.currentTurn ? { turn_id: this.currentTurn, inputs: [...this.currentInputs.values()] } : null;
        });
        rpc.registerHandler(RPC_METHODS.ListCodexModels, async raw => {
            const models = []; let cursor: string | undefined;
            do {
                const response = await this.client.listModels({ includeHidden: record(raw).includeHidden === true, cursor });
                models.push(...(response.data ?? []).map(normalizeCodexModel).filter(model => model !== null)); cursor = response.nextCursor ?? undefined;
            } while (cursor);
            return { success: true, models };
        });
        rpc.registerHandler(RPC_METHODS.Switch, async () => { throw new Error('control_mode_not_applicable'); });
        rpc.registerHandler(RPC_METHODS.HandoffLocal, async () => { throw new Error('control_mode_not_applicable'); });
        rpc.registerHandler(RPC_METHODS.Abort, async () => {
            this.retry.cancel();
            this.stoppedTurn = this.currentTurn;
            const turnId = this.currentTurn;
            if (turnId) await this.client.request('turn/interrupt', { threadId: this.threadId, turnId });
        });
        rpc.registerHandler(RPC_METHODS.KillSession, async () => { await this.host.end(this); return { success: true }; });
        rpc.registerHandler(RPC_METHODS.SetSessionConfig, raw => this.applySettings(raw));
        rpc.registerHandler(RPC_METHODS.ImplementCodexPlan, raw => {
            const { planId } = ImplementCodexPlanRequestSchema.parse(raw);
            const work = this.work.catch(() => {}).then(() => this.implementPlan(planId));
            this.work = work;
            return work;
        });
        rpc.registerHandler(RPC_METHODS.SteerQueuedMessage, async raw => {
            const { localId } = z.object({ localId: z.string().min(1) }).parse(raw);
            const expectedTurnId = this.currentTurn;
            if (!expectedTurnId) return { steered: false, error: 'No active turn' };
            return this.queue.steer(localId, expectedTurnId);
        });
        rpc.registerHandler(RPC_METHODS.ClearConversation, async () => {
            const child = await this.newConversation(); return { sessionId: child.session.sessionId };
        });
        rpc.registerHandler(RPC_METHODS.ForkConversation, async raw => {
            const { messageLocalId } = z.object({ messageLocalId: z.string().optional() }).parse(raw);
            if (this.currentTurn) throw new Error('Session is busy');
            const beforeTurnId = messageLocalId ? this.projection.turnFor(messageLocalId) : undefined;
            if (messageLocalId && !beforeTurnId) throw new Error('No native history point for this message');
            if (messageLocalId) await this.assertBoundary(messageLocalId, beforeTurnId!);
            const child = await this.host.create('thread/fork', { ...this.freshParams(), threadId: this.threadId,
                ...(beforeTurnId ? { beforeTurnId } : {}) }, this);
            await child.initialSettings({ collaborationMode: this.settings.collaborationMode });
            return { nativeSessionId: child.threadId, sessionId: child.session.sessionId };
        });
        rpc.registerHandler(RPC_METHODS.RewindConversation, async () => {
            throw new Error('In-place rewind is not supported for concurrent Codex clients; fork at the message instead');
        });
    }
    private userMessageId(item: Record<string, unknown>): string | undefined {
        return string(item.clientId ?? item.clientUserMessageId) ?? (item.id ? `codex:${this.threadId}:user:${item.id}` : undefined);
    }
    private async assertBoundary(localId: string, turnId: string): Promise<Record<string, unknown>> {
        const thread = await this.readThread(this.threadId, turnId);
        const turn = (Array.isArray(thread.turns) ? thread.turns.map(record) : []).find(turn => turn.id === turnId);
        const first = (Array.isArray(turn?.items) ? turn.items.map(record) : []).find(item => item.type === 'userMessage');
        if (!first || this.userMessageId(first) !== localId) throw new Error('Cannot cut inside a steered native turn. Select its first message.');
        return thread;
    }
    freshParams(): Record<string, unknown> {
        const sandbox = inheritedSandbox(this.settingsNative);
        return { ...sandbox, cwd: this.settingsNative.cwd ?? this.bootstrap.workingDirectory, model: this.settingsNative.model, modelProvider: this.settingsNative.modelProvider,
            approvalPolicy: this.settingsNative.approvalPolicy, serviceTier: this.settingsNative.serviceTier,
            approvalsReviewer: this.settingsNative.approvalsReviewer, personality: this.settingsNative.personality,
            developerInstructions: getCodexSystemPrompt() || undefined,
            config: { ...record(sandbox.config), model_reasoning_effort: this.settings.modelReasoningEffort ?? undefined } };
    }
    private notice(message: string): void { this.session.sendSessionEvent({ type: 'message', message }); }
    private async newConversation(): Promise<SharedCodexRoot> {
        const child = await this.host.create('thread/start', this.freshParams());
        await child.initialSettings({ collaborationMode: this.settings.collaborationMode }); return child;
    }
    private async command(text: string): Promise<string | null> {
        const command = text.trim();
        if (command === '/clear' || command === '/new') {
            const child = await this.newConversation(); this.notice(`New conversation: /sessions/${child.session.sessionId}`); return null;
        }
        if (command === '/compact') { await this.client.request('thread/compact/start', { threadId: this.threadId }); return null; }
        if (command === '/exit') { this.notice('/exit closes a native terminal, not this Web view. Use End session to archive this conversation.'); return null; }
        if (!command.startsWith('/')) return text;
        const slash = resolveCodexSlashCommand(text, { commands: await listSlashCommands('codex', this.bootstrap.workingDirectory),
            permissionMode: this.settings.permissionMode === 'yolo' ? 'yolo' : this.settings.permissionMode === 'read-only' ? 'read-only' : 'default',
            collaborationMode: this.settings.collaborationMode ?? 'default', model: this.settings.model ?? undefined,
            modelReasoningEffort: parseReasoningEffortValue(this.settings.modelReasoningEffort), serviceTier: this.settings.serviceTier });
        if (slash.kind === 'passthrough') return text;
        if (slash.kind === 'goal') {
            const params = { threadId: this.threadId };
            const response = slash.action === 'show' ? await this.client.request('thread/goal/get', params)
                : slash.action === 'clear' ? await this.client.request('thread/goal/clear', params)
                : await this.client.request('thread/goal/set', { ...params, ...(slash.action === 'set' ? { objective: slash.objective } : { status: slash.action === 'pause' ? 'paused' : 'active' }) });
            this.notice(JSON.stringify(response)); return null;
        }
        if (slash.updates?.proactiveMultiAgent !== undefined) throw new Error('This Codex version uses Ultra reasoning effort instead of a multi-agent toggle');
        if (slash.updates?.model === null) throw new Error('Choose an explicit model in a shared thread');
        if (slash.updates) await this.applySettings(slash.updates);
        if (slash.message) this.notice(slash.message);
        return slash.kind === 'replace' ? slash.text : null;
    }
    stopAccepting(): void {
        this.retry.cancel();
        this.stopping = true; this.ready();
        this.publishSteering();
        this.publishPlan();
        this.session.onReconnect(null); this.client.setTransportAbandonedHandler(null);
    }
    async suspend(): Promise<void> {
        this.stopAccepting();
        await this.work.catch(() => {}); await Promise.allSettled([...this.controls]);
        await this.queue?.suspend();
        // Capture any dequeue/turn that won the race with native deletion.
        if (this.threadId && this.client.isInitialized()) await this.refresh();
    }
    close(archived: boolean): Promise<void> {
        return this.closing ??= (async () => {
            this.stopAccepting(); this.closed = true; clearInterval(this.heartbeat);
            this.permissions?.close();
            await this.client.disconnect(); await this.notifications; await this.childHistory.catch(() => {}); await this.queue?.flush(); this.bridge?.server.stop();
            if (archived) this.session.updateMetadata(metadata => ({ ...metadata, lifecycleState: 'archived', lifecycleStateSince: Date.now() }));
            // Inactive is resumable; uploads referenced by pending input must survive.
            this.session.sendSessionDeath(undefined, { preserveUploads: !archived });
            await this.session.flush(); this.session.close();
        })();
    }
}
