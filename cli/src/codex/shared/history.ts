import { record, string } from './gateway';

type HistoryClient = { request(method: string, params: Record<string, unknown>): Promise<unknown> };

function nextCursor(page: Record<string, unknown>, seen: Set<string>): string | undefined {
    if (page.nextCursor == null) return;
    const cursor = string(page.nextCursor);
    if (!cursor || seen.has(cursor)) throw new Error('Invalid Codex history cursor');
    seen.add(cursor);
    return cursor;
}

function lacksItemPaging(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /thread\/items\/list.*(?:not supported|not implemented|unsupported)|(?:method not found|unknown method).*thread\/items\/list/i.test(message);
}

// Count native items, not model tokens or Hub rows. Keep the boundary turn
// intact for pending inputs, plans and tool pairs. Count empty turns to bound sparse histories.
const RECENT_ITEMS = 100;
export type HistoryWindow = { through?: string };

class RecentWindow {
    private remaining = RECENT_ITEMS;
    constructor(private through?: string) {}
    include(turn: Record<string, unknown>): boolean {
        if (turn.id === this.through) this.through = undefined;
        this.remaining -= Array.isArray(turn.items) ? Math.max(1, turn.items.length) : 1;
        return this.remaining <= 0 && !this.through;
    }
}

export function recentSnapshot(turns: unknown[], through?: string): unknown[] {
    const window = new RecentWindow(through);
    for (let i = turns.length - 1; i >= 0; i--) {
        if (window.include(record(turns[i]))) return turns.slice(i);
    }
    return turns;
}

export function readRecentTurns(client: HistoryClient, threadId: string, mode: string, through?: string): Promise<unknown[]> {
    return readPages(client, threadId, mode === 'legacy', undefined, { through });
}

/** First import and explicit lookups must still be able to reach old turns. */
export function readPagedTurns(client: HistoryClient, threadId: string, target?: string): Promise<unknown[]> {
    return readPages(client, threadId, false, target);
}

async function readPages(client: HistoryClient, threadId: string, full: boolean, target?: string, recent?: HistoryWindow): Promise<unknown[]> {
    const turns: unknown[] = [];
    const window = recent && new RecentWindow(recent.through);
    const pages = new Set<string>();
    let cursor: string | undefined;
    do {
        // Legacy servers rebuild the rollout for each page. Group short turns
        // on hot paths, without requesting a whole 100-turn transcript at once.
        const limit = full ? (window ? 8 : 1) : 20;
        const page = record(await client.request('thread/turns/list', {
            threadId, cursor, limit, sortDirection: target || window ? 'desc' : 'asc',
            itemsView: full ? 'full' : 'summary'
        }));
        if (!Array.isArray(page.data)) throw new Error(full ? 'Invalid Codex full turn history page' : 'Invalid Codex turn history page');
        for (const value of page.data) {
            const turn = record(value);
            const turnId = string(turn.id);
            if (!turnId) throw new Error('Codex turn history has no turn ID');
            if (full && (!Array.isArray(turn.items) || turn.items.some(item => typeof record(item).type !== 'string'))) {
                throw new Error('Invalid Codex full turn history items');
            }
            if (target && turnId !== target) continue;
            let result = turn;
            if (!full) {
                try {
                    const items = await readItems(client, threadId, turnId);
                    result = { ...turn, ...(target ? { itemsView: 'full' } : {}), items };
                } catch (error) {
                    if (lacksItemPaging(error)) return readPages(client, threadId, true, target, recent);
                    throw error;
                }
            }
            turns.push(result);
            if (target) return turns;
            if (window?.include(result)) return turns.reverse();
        }
        cursor = nextCursor(page, pages);
    } while (cursor);
    return window ? turns.reverse() : turns;
}

async function readItems(client: HistoryClient, threadId: string, turnId: string): Promise<unknown[]> {
    const items: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
        const page = record(await client.request('thread/items/list', { threadId, turnId, cursor, limit: 20, sortDirection: 'asc' }));
        if (!Array.isArray(page.data)) throw new Error('Invalid Codex item history page');
        for (const entry of page.data) {
            if (record(entry).turnId != null && record(entry).turnId !== turnId) throw new Error('Codex item from another turn');
            const item = record(entry).item;
            if (typeof record(item).type !== 'string') throw new Error('Invalid Codex item history entry');
            items.push(item);
        }
        cursor = nextCursor(page, cursors);
    } while (cursor);
    return items;
}
