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

/** Legacy threads on Codex 0.166 expose full turn pages, but not item pages. */
async function readFullTurnPages(client: HistoryClient, threadId: string, target?: string): Promise<unknown[]> {
    const turns: unknown[] = [];
    const pages = new Set<string>();
    let cursor: string | undefined;
    do {
        const page = record(await client.request('thread/turns/list', {
            threadId, cursor, limit: 1, sortDirection: target ? 'desc' : 'asc', itemsView: 'full'
        }));
        if (!Array.isArray(page.data)) throw new Error('Invalid Codex full turn history page');
        for (const value of page.data) {
            const turn = record(value);
            if (!string(turn.id)) throw new Error('Codex turn history has no turn ID');
            if (!Array.isArray(turn.items) || turn.items.some(item => typeof record(item).type !== 'string')) {
                throw new Error('Invalid Codex full turn history items');
            }
            if (target && turn.id === target) return [turn];
            if (!target) turns.push(turn);
        }
        cursor = nextCursor(page, pages);
    } while (cursor);
    return turns;
}

/** Prefer independent item pages; legacy-only servers need one full turn per response. */
export async function readPagedTurns(client: HistoryClient, threadId: string, target?: string): Promise<unknown[]> {
    const turns: unknown[] = [];
    const pages = new Set<string>();
    let cursor: string | undefined;
    do {
        const page = record(await client.request('thread/turns/list', {
            threadId, cursor, limit: 20, sortDirection: target ? 'desc' : 'asc', itemsView: 'summary'
        }));
        if (!Array.isArray(page.data)) throw new Error('Invalid Codex turn history page');
        for (const value of page.data) {
            const turn = record(value);
            const turnId = string(turn.id);
            if (!turnId) throw new Error('Codex turn history has no turn ID');
            if (target && turnId !== target) continue;
            const items: unknown[] = [];
            const itemCursors = new Set<string>();
            let itemCursor: string | undefined;
            do {
                let itemPage: Record<string, unknown>;
                try {
                    itemPage = record(await client.request('thread/items/list', {
                        threadId, turnId, cursor: itemCursor, limit: 20, sortDirection: 'asc'
                    }));
                } catch (error) {
                    if (lacksItemPaging(error)) return readFullTurnPages(client, threadId, target);
                    throw error;
                }
                if (!Array.isArray(itemPage.data)) throw new Error('Invalid Codex item history page');
                for (const entry of itemPage.data) {
                    if (record(entry).turnId != null && record(entry).turnId !== turnId) throw new Error('Codex item from another turn');
                    const item = record(entry).item;
                    if (typeof record(item).type !== 'string') throw new Error('Invalid Codex item history entry');
                    items.push(item);
                }
                itemCursor = nextCursor(itemPage, itemCursors);
            } while (itemCursor);
            turns.push({ ...turn, ...(target ? { itemsView: 'full' } : {}), items });
            if (target) return turns;
        }
        cursor = nextCursor(page, pages);
    } while (cursor);
    return turns;
}
