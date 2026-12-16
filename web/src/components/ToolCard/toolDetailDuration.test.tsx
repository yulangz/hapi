import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import type { ChatToolCall, ToolCallBlock } from '@/chat/types'
import { QueryClientProvider, QueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { ToolCard, ToolDetails, ToolDetailDialogContent } from '@/components/ToolCard/ToolCard'
import { I18nProvider } from '@/lib/i18n-context'

function renderWithI18n(ui: ReactElement) {
    return render(<I18nProvider>{ui}</I18nProvider>)
}

function makeBlock(tool: Partial<ChatToolCall>): ToolCallBlock {
    return {
        kind: 'tool-call',
        id: 'tool-1',
        localId: null,
        createdAt: 0,
        tool: {
            id: 'tool-1',
            name: 'Bash',
            state: 'completed',
            input: { command: 'ls' },
            createdAt: 0,
            startedAt: 0,
            completedAt: 0,
            execStartedAt: null,
            execCompletedAt: null,
            description: null,
            result: 'ok',
            ...tool,
        },
        children: [],
    }
}

describe('ToolDetailDialogContent — execution timing', () => {
    it('shows a Duration row for a completed tool', () => {
        renderWithI18n(<ToolDetailDialogContent block={makeBlock({ state: 'completed', startedAt: 1000, completedAt: 3500 })} metadata={null} />)
        expect(screen.getByText('Duration')).toBeTruthy()
        expect(screen.getByText('2.5s')).toBeTruthy()
    })

    it('shows a Duration row for an error tool that completed', () => {
        renderWithI18n(<ToolDetailDialogContent block={makeBlock({ state: 'error', startedAt: 1000, completedAt: 1800 })} metadata={null} />)
        expect(screen.getByText('Duration')).toBeTruthy()
        expect(screen.getByText('0.8s')).toBeTruthy()
    })

    it('shows start and live duration but no finish while running', () => {
        renderWithI18n(<ToolDetailDialogContent block={makeBlock({ state: 'running', startedAt: 1000, completedAt: null })} metadata={null} />)
        expect(screen.getByText('Started')).toBeTruthy()
        expect(screen.getByText('Duration')).toBeTruthy()
        expect(screen.queryByText('Finished')).toBeNull()
    })

    it('does not show a Duration row on clock skew (completedAt precedes startedAt)', () => {
        renderWithI18n(<ToolDetailDialogContent block={makeBlock({ state: 'completed', startedAt: 3500, completedAt: 1000 })} metadata={null} />)
        expect(screen.queryByText('Duration')).toBeNull()
    })

    it('does not show a Duration row while pending (no startedAt, no completedAt)', () => {
        renderWithI18n(<ToolDetailDialogContent block={makeBlock({ state: 'pending', startedAt: null, completedAt: null })} metadata={null} />)
        expect(screen.queryByText('Duration')).toBeNull()
    })

    it('coexists with the Trace section summary on a completed Task tool call', () => {
        // Task/CodexAgent tool calls render their own Trace section summary
        // (children count/tokens/duration, self-reported by the tool result) in
        // the same dialog. This guards against the two duration sources
        // (hub wall-clock vs. tool-self-reported) silently clashing or crashing
        // when both are present.
        const child = makeBlock({ id: 'child-1', name: 'Read', state: 'completed' })
        const block: ToolCallBlock = {
            kind: 'tool-call',
            id: 'task-1',
            localId: null,
            createdAt: 0,
            children: [child],
            tool: {
                id: 'task-1',
                name: 'Task',
                state: 'completed',
                input: { subagent_type: 'Explore' },
                createdAt: 0,
                startedAt: 1000,
                completedAt: 3500,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                result: { totalDurationMs: 2400, totalTokens: 1000, totalToolUseCount: 1 },
            },
        }

        renderWithI18n(<ToolDetailDialogContent block={block} metadata={null} />)

        expect(screen.getByText('Duration')).toBeTruthy()
        expect(screen.getByText('2.5s')).toBeTruthy()
        expect(screen.getByText('Trace')).toBeTruthy()
    })

    it('prefers the claude execution-machine timestamps over hub receive time when both are present', () => {
        // Hub receipt shows an inflated 2.5s window (hub queue/transport
        // overhead); the claude entries themselves show the true 2.0s.
        renderWithI18n(<ToolDetailDialogContent block={makeBlock({
            state: 'completed',
            startedAt: 1000,
            completedAt: 3500,
            execStartedAt: 1100,
            execCompletedAt: 3100,
        })} metadata={null} />)
        expect(screen.getByText('Duration')).toBeTruthy()
        expect(screen.getByText('2.0s')).toBeTruthy()
    })

    it('falls back to the hub receive time when exec timestamps are absent (non-Claude agent, no regression)', () => {
        renderWithI18n(<ToolDetailDialogContent block={makeBlock({
            state: 'completed',
            startedAt: 1000,
            completedAt: 3500,
            execStartedAt: null,
            execCompletedAt: null,
        })} metadata={null} />)
        expect(screen.getByText('Duration')).toBeTruthy()
        expect(screen.getByText('2.5s')).toBeTruthy()
    })

    it('shows start and finish timestamps for a completed tool', () => {
        renderWithI18n(<ToolDetailDialogContent block={makeBlock({
            state: 'completed',
            startedAt: 1_700_000_000_000,
            completedAt: 1_700_000_002_500,
        })} metadata={null} />)
        expect(screen.getByText('Started')).toBeTruthy()
        expect(screen.getByText('Finished')).toBeTruthy()
        expect(screen.getByText('Duration')).toBeTruthy()
    })
})

it('hydrates both halves of a large historical command only when details mount', async () => {
    const getHistoryCommand = vi.fn(async (_session: string, id: string) => ({
        callId: 'tool-1',
        key: id === 'request' ? 'input' : 'output',
        body: id === 'request' ? { command: 'full command' } : { stdout: 'full result' },
    }))
    const block = makeBlock({
        name: 'CodexBash',
        input: { command: 'preview…', __hamletHistoryId: 'request' },
        result: { command: 'preview…', __hamletHistoryId: 'response' },
    })
    const client = new QueryClient()
    renderWithI18n(
        <QueryClientProvider client={client}>
            <ToolDetails api={{ getHistoryCommand } as unknown as ApiClient} sessionId="s" block={block} metadata={null} />
        </QueryClientProvider>
    )
    expect(await screen.findByText(/full command/)).toBeInTheDocument()
    expect(screen.getByText('full result')).toBeInTheDocument()
    expect(getHistoryCommand).toHaveBeenCalledTimes(2)
    expect(block.tool.input).toMatchObject({ command: 'preview…' })
    client.clear()
})

it.each(['compact', 'detailed'] as const)('keeps pending approval controls on the %s history card', mode => {
    const getHistoryCommand = vi.fn()
    const block = makeBlock({
        name: 'CodexBash', state: 'pending',
        permission: { id: 'pending-1', status: 'pending' },
        input: { command: 'preview…', __hamletHistoryId: 'request' },
        result: null,
    })
    const client = new QueryClient()
    const { container } = renderWithI18n(
        <QueryClientProvider client={client}>
            <ToolCard api={{ getHistoryCommand } as unknown as ApiClient} sessionId="s" block={block}
                metadata={null} terminalToolDisplayMode={mode} disabled={false} onDone={() => {}} />
        </QueryClientProvider>
    )
    expect(screen.getByRole('button', { name: 'Yes' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Abort' })).toBeEnabled()
    expect(container.querySelector('[data-hamlet-code-copy]')).toBeNull()
    expect(getHistoryCommand).not.toHaveBeenCalled()
    client.clear()
})
