import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { KimiMode } from './types'

const harness = vi.hoisted(() => ({
    supportsResume: true,
    newSession: vi.fn(async () => 'kimi-session-1'),
    resume: vi.fn(async () => 'native'),
    load: vi.fn(async () => 'native'),
    prompts: [] as unknown[][]
}))

vi.mock('./utils/kimiBackend', () => ({
    createKimiBackend: vi.fn(() => ({
        initialize: vi.fn(async () => {}),
        newSession: harness.newSession,
        supportsSessionResume: () => harness.supportsResume,
        resumeSession: harness.resume,
        loadSession: harness.load,
        setModel: vi.fn(async () => {}),
        prompt: vi.fn(async (_sessionId: string, content: unknown[]) => {
            harness.prompts.push(content)
        }),
        cancelPrompt: vi.fn(async () => {}),
        respondToPermission: vi.fn(async () => {}),
        onStderrError: vi.fn(),
        setSessionInfoUpdateListener: vi.fn(),
        refreshSessionInfo: vi.fn(async () => {}),
        onPermissionRequest: vi.fn(),
        disconnect: vi.fn(async () => {})
    }))
}))

vi.mock('@/codex/utils/buildHamletMcpBridge', () => ({
    buildHamletMcpBridge: async () => ({
        server: { stop: () => {} },
        mcpServers: {}
    })
}))

vi.mock('./utils/permissionHandler', () => ({
    KimiPermissionHandler: class {
        async cancelAll(): Promise<void> {}
    }
}))

vi.mock('@/ui/ink/KimiDisplay', () => ({ KimiDisplay: () => null }))
vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() }
}))

import { kimiRemoteLauncher } from './kimiRemoteLauncher'

function createSession() {
    const queue = new MessageQueue2<KimiMode>((mode) => JSON.stringify(mode))
    queue.pushIsolateAndClear('first', { permissionMode: 'default', model: 'kimi-k2' })
    queue.push('second', { permissionMode: 'default', model: 'kimi-k2' })
    queue.close()

    const session = {
        path: '/tmp/kimi-test',
        logPath: '/tmp/kimi-test/test.log',
        client: {
            rpcHandlerManager: { registerHandler: vi.fn() },
            sendAgentMessage: vi.fn(),
            sendSessionEvent: vi.fn()
        },
        queue,
        sessionId: null as string | null,
        getPermissionMode: () => 'default' as const,
        onSessionFound(id: string) { session.sessionId = id },
        onThinkingChange: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn()
    }
    return session
}

describe('kimiRemoteLauncher skill lookup instruction', () => {
    afterEach(() => {
        harness.prompts = []
    })

    it('prefers resume without replay and keeps legacy load support', async () => {
        for (const persistent of [true, false]) {
            harness.supportsResume = persistent
            const session = createSession()
            session.sessionId = 'native'
            await kimiRemoteLauncher(session as never, { model: 'kimi-k2' })
            expect(persistent ? harness.resume : harness.load).toHaveBeenCalledWith({
                sessionId: 'native', cwd: session.path, mcpServers: []
            })
        }
        harness.supportsResume = true
    })

    it('does not replace a failed restore with a new Kimi session', async () => {
        const session = createSession()
        session.sessionId = 'native'
        harness.newSession.mockClear()
        harness.resume.mockRejectedValueOnce(new Error('not available'))
        await expect(kimiRemoteLauncher(session as never, { model: 'kimi-k2' })).rejects.toThrow('not available')
        expect(harness.newSession).not.toHaveBeenCalled()
        expect(session.sessionId).toBe('native')
    })

    it('does not prepend skill_lookup instructions onto user turns', async () => {
        await kimiRemoteLauncher(createSession() as never, { model: 'kimi-k2' })

        expect(harness.prompts).toHaveLength(2)
        expect(JSON.stringify(harness.prompts[0])).toContain('first')
        expect(JSON.stringify(harness.prompts[0])).not.toContain('skill_lookup')
        expect(JSON.stringify(harness.prompts[0])).not.toContain('$name')
        expect(JSON.stringify(harness.prompts[1])).not.toContain('skill_lookup')
    })
})
