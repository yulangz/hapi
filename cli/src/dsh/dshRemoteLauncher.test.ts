import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { DshMode } from './types'

const harness = vi.hoisted(() => ({
    persistent: false,
    beforeReply: null as (() => Promise<void>) | null,
    backend: null as Record<string, ReturnType<typeof vi.fn>> | null,
    newSessionConfig: null as unknown,
    prompts: [] as unknown[][]
}))

vi.mock('./utils/dshBackend', () => ({
    createDshBackend: vi.fn(() => {
        const backend = {
            initialize: vi.fn(async () => {}),
            supportsSessionResume: vi.fn(() => harness.persistent),
            resumeSession: vi.fn(async ({ sessionId }) => {
                if (!harness.persistent) throw new Error('unsupported')
                return sessionId
            }),
            newSession: vi.fn(async (config: unknown) => {
                harness.newSessionConfig = config
                return 'dsh-session-1'
            }),
            prompt: vi.fn(async (_sessionId: string, content: unknown[], onUpdate: (message: unknown) => void) => {
                harness.prompts.push(content)
                await harness.beforeReply?.()
                onUpdate({ type: 'text', text: 'answer' })
            }),
            cancelPrompt: vi.fn(async () => {}),
            onStderrError: vi.fn(),
            onPermissionRequest: vi.fn(),
            disconnect: vi.fn(async () => {})
        }
        harness.backend = backend
        return backend
    })
}))

vi.mock('@/modules/common/permission/AcpPermissionHandler', () => ({
    AcpPermissionHandler: class {
        async cancelAll(): Promise<void> {}
    }
}))

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

import { DshRemoteLauncher } from './dshRemoteLauncher'

function createSession() {
    const queue = new MessageQueue2<DshMode>((mode) => JSON.stringify(mode))
    queue.push('first', 'dsh')
    queue.close()

    return {
        path: '/tmp/dsh-test',
        logPath: '/tmp/dsh-test/hamlet.log',
        client: { rpcHandlerManager: { registerHandler: vi.fn() } },
        queue,
        onSessionFound: vi.fn(),
        sessionId: null as string | null,
        getPermissionMode: () => 'default' as const,
        onThinkingChange: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn()
    }
}

describe('DshRemoteLauncher', () => {
    afterEach(() => {
        harness.persistent = false
        harness.beforeReply = null
        harness.backend = null
        harness.newSessionConfig = null
        harness.prompts = []
    })

    it('publishes a persistent native id and resumes it without starting another session', async () => {
        harness.persistent = true
        const session = createSession()
        await new DshRemoteLauncher(session as never).launch()
        expect(session.onSessionFound).toHaveBeenCalledWith('dsh-session-1')
        const reopened = createSession()
        await new DshRemoteLauncher(reopened as never, 'dsh-session-1').launch()
        expect(harness.backend?.resumeSession).toHaveBeenCalledWith({
            sessionId: 'dsh-session-1', cwd: session.path, mcpServers: []
        })
        expect(harness.backend?.newSession).not.toHaveBeenCalled()
        expect(reopened.onSessionFound).toHaveBeenCalledWith('dsh-session-1')
    })

    it('does not substitute a fresh session when resume fails', async () => {
        const launcher = new DshRemoteLauncher(createSession() as never, 'native')
        await expect(launcher.launch()).rejects.toThrow('unsupported')
        expect(harness.backend?.newSession).not.toHaveBeenCalled()
        expect(harness.prompts).toEqual([])
    })

    it('keeps the idle waiter alive and preserves a follow-up across cancellation', async () => {
        const session = createSession()
        session.queue.reset()
        const launcher = new DshRemoteLauncher(session as never)
        const running = launcher.launch()
        const handlers = session.client.rpcHandlerManager.registerHandler.mock.calls
        await vi.waitFor(() => expect(handlers.length).toBeGreaterThan(0))
        const abort = handlers[0][1]
        await abort()
        expect(harness.backend?.cancelPrompt).not.toHaveBeenCalled()
        harness.beforeReply = async () => {
            harness.beforeReply = null
            session.queue.push('follow-up', 'dsh')
            await abort()
            session.queue.close()
        }
        session.queue.push('first', 'dsh')
        await running
        expect(harness.backend?.cancelPrompt).toHaveBeenCalledTimes(1)
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }], [{ type: 'text', text: 'follow-up' }]
        ])
    })

    it('creates a fresh ACP session without MCP injection and forwards text prompts', async () => {
        const session = createSession()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backend?.newSession).toHaveBeenCalledWith({
            cwd: '/tmp/dsh-test',
            mcpServers: []
        })
        expect(session.onSessionFound).not.toHaveBeenCalled()
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendAgentMessage).toHaveBeenCalledWith({
            type: 'message',
            message: 'answer'
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        expect(harness.backend?.disconnect).toHaveBeenCalled()
    })
})
