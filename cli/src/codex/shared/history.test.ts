import { describe, expect, it, vi } from 'vitest';
import { readPagedTurns, readRecentTurns } from './history';

describe('paged native history', () => {
    it('restarts with full one-turn pages when a legacy server rejects item paging', async () => {
        const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
            if (method === 'thread/items/list') throw new Error('thread/items/list is not supported yet');
            if (params.itemsView === 'summary') return { data: [{ id: 't1', items: [] }], nextCursor: 'summary-cursor' };
            expect(params.limit).toBe(1);
            return params.cursor
                ? { data: [{ id: 't2', items: [{ type: 'agentMessage', id: 'reply' }] }] }
                : { data: [{ id: 't1', items: [{ type: 'userMessage', id: 'prompt' }] }], nextCursor: 'full-cursor' };
        });
        expect(await readPagedTurns({ request }, 'root')).toEqual([
            { id: 't1', items: [{ type: 'userMessage', id: 'prompt' }] },
            { id: 't2', items: [{ type: 'agentMessage', id: 'reply' }] }
        ]);
        expect(request).toHaveBeenCalledWith('thread/turns/list', { threadId: 'root', cursor: undefined, limit: 1, sortDirection: 'asc', itemsView: 'full' });
        expect(request).toHaveBeenCalledWith('thread/turns/list', { threadId: 'root', cursor: 'full-cursor', limit: 1, sortDirection: 'asc', itemsView: 'full' });
    });

    it('does not mask transport failures as unavailable item paging', async () => {
        const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 't1' }] }).mockRejectedValueOnce(new Error('Connection closed'));
        await expect(readPagedTurns({ request }, 'root')).rejects.toThrow('Connection closed');
        expect(request).toHaveBeenCalledTimes(2);
    });

    it('rejects incomplete full-turn fallback data', async () => {
        const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 't1' }] })
            .mockRejectedValueOnce(new Error('thread/items/list is not supported yet'))
            .mockResolvedValueOnce({ data: [{ id: 't1' }] });
        await expect(readPagedTurns({ request }, 'root')).rejects.toThrow('full turn history items');
    });

    it('loads turn summaries and independent item pages without requesting full-history hydration', async () => {
        const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
            if (method === 'thread/turns/list') return params.cursor
                ? { data: [{ id: 't2', status: 'inProgress', items: ['summary only'] }], nextCursor: null }
                : { data: [{ id: 't1', status: 'completed' }], nextCursor: 'next-turn' };
            if (method === 'thread/items/list') return params.turnId === 't2'
                ? { data: [], nextCursor: null }
                : params.cursor ? { data: [{ turnId: 't1', item: { id: 'b', type: 'agentMessage' }, completedAtMs: 123 }], nextCursor: null }
                    : { data: [{ turnId: 't1', item: { id: 'a', type: 'userMessage' }, startedAtMs: 100 }], nextCursor: 'next-item' };
            throw new Error('Unbounded history request');
        });
        expect(await readPagedTurns({ request }, 'root')).toEqual([
            { id: 't1', status: 'completed', items: [{ id: 'a', type: 'userMessage' }, { id: 'b', type: 'agentMessage' }] },
            { id: 't2', status: 'inProgress', items: [] }
        ]);
        expect(request).toHaveBeenCalledWith('thread/turns/list', { threadId: 'root', cursor: 'next-turn', limit: 20, sortDirection: 'asc', itemsView: 'summary' });
        expect(request).toHaveBeenCalledWith('thread/items/list', { threadId: 'root', turnId: 't1', cursor: 'next-item', limit: 20, sortDirection: 'asc' });
    });

    it('reads every item page for the pinned turn and skips unrelated turns', async () => {
        const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 'next' }], nextCursor: 'target' })
            .mockResolvedValueOnce({ data: [{ id: 'busy', status: 'completed', itemsView: 'summary' }] })
            .mockResolvedValueOnce({ data: [], nextCursor: 'later' })
            .mockResolvedValueOnce({ data: [{ turnId: 'busy', item: { type: 'userMessage', clientId: 'batch' } }] });
        expect(await readPagedTurns({ request }, 'thread', 'busy')).toEqual([{
            id: 'busy', status: 'completed', itemsView: 'full', items: [{ type: 'userMessage', clientId: 'batch' }]
        }]);
        expect(request).toHaveBeenCalledTimes(4);
    });

    it.each([
        { data: [], nextCursor: 4 },
        { data: [], nextCursor: 'repeat' },
        { data: [{ turnId: 'other', item: { type: 'userMessage' } }] }
    ])('rejects ambiguous pinned history (%j)', async badPage => {
        const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 'busy' }] })
            .mockResolvedValueOnce({ data: [], nextCursor: 'repeat' }).mockResolvedValueOnce(badPage);
        await expect(readPagedTurns({ request }, 'thread', 'busy')).rejects.toThrow();
    });

    it('handles an empty thread', async () => {
        expect(await readPagedTurns({ request: vi.fn().mockResolvedValue({ data: [] }) }, 'empty')).toEqual([]);
    });

    it.each([
        [{}, 'turn history page'],
        [{ data: [{}] }, 'no turn ID']
    ])('rejects invalid turn data instead of silently dropping history (%s)', async (response, message) => {
        await expect(readPagedTurns({ request: vi.fn().mockResolvedValue(response) }, 'root')).rejects.toThrow(String(message));
    });

    it('rejects an invalid item page', async () => {
        const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 'turn' }] }).mockResolvedValueOnce({});
        await expect(readPagedTurns({ request }, 'root')).rejects.toThrow('item history page');
    });

    it('rejects malformed entries instead of replaying empty items', async () => {
        const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 'turn' }] }).mockResolvedValueOnce({ data: [{ id: 'bare-item', type: 'agentMessage' }] });
        await expect(readPagedTurns({ request }, 'root')).rejects.toThrow('item history entry');
    });
});

describe('recent native history', () => {
    const turns = Array.from({ length: 3904 }, (_, i) => ({
        id: String(i), status: 'completed',
        items: Array.from({ length: 13 }, (_, j) => ({ id: i + '-' + j, type: 'agentMessage' }))
    }));
    function history() {
        return vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
            if (method === 'thread/items/list') {
                const t = turns[Number(params.turnId)];
                return { data: t.items.map(item => ({ turnId: t.id, item })) };
            }
            expect(method).toBe('thread/turns/list');
            expect(params.sortDirection).toBe('desc');
            const end = Number(params.cursor ?? turns.length);
            const start = Math.max(0, end - Number(params.limit));
            return { data: turns.slice(start, end).reverse().map(t =>
                params.itemsView === 'full' ? t : { ...t, items: [] }), nextCursor: start ? String(start) : null };
        });
    }
    it.each(['legacy', 'paginated'])('loads a chronological tail of whole turns for %s', async mode => {
        const request = history();
        expect(await readRecentTurns({ request }, 'thread', mode)).toEqual(turns.slice(-8));
        expect(request.mock.calls.length).toBeLessThanOrEqual(10);
    });
    it('keeps the same window when item paging turns out to be unavailable', async () => {
        const request = history();
        request.mockResolvedValueOnce({ data: [{ ...turns.at(-1)!, items: [] }] })
            .mockRejectedValueOnce(new Error('thread/items/list is not supported yet'));
        expect(await readRecentTurns({ request }, 'thread', 'paginated')).toEqual(turns.slice(-8));
        expect(request).toHaveBeenCalledTimes(3);
    });
    it('finishes all item pages of the boundary turn before stopping', async () => {
        const items = turns.slice(0, 9).flatMap(t => t.items);
        const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
            if (method === 'thread/turns/list') return { data: [{ id: 'turn' }], nextCursor: 'older' };
            const start = Number(params.cursor ?? 0);
            const end = start + Number(params.limit);
            return { data: items.slice(start, end).map(item => ({ item })), nextCursor: end < items.length ? String(end) : null };
        });
        expect(await readRecentTurns({ request }, 'thread', 'paginated')).toEqual([{ id: 'turn', items }]);
        expect(request).toHaveBeenCalledTimes(7);
    });
    it('extends only to a missed disconnect boundary', async () => {
        const request = history();
        expect(await readRecentTurns({ request }, 'thread', 'legacy', '3880')).toEqual(turns.slice(3880));
        expect(request.mock.calls.length).toBeLessThanOrEqual(24);
    });
    it('keeps a long active turn intact and stops before fetching an older page', async () => {
        const active = { ...turns[0], status: 'inProgress', items: turns.slice(0, 12).flatMap(t => t.items) };
        const request = vi.fn().mockResolvedValueOnce({ data: [active], nextCursor: 'older' });
        expect(await readRecentTurns({ request }, 'thread', 'legacy')).toEqual([active]);
        expect(request).toHaveBeenCalledTimes(1);
    });
});
