import { describe, expect, it, vi } from 'vitest';

const transportState = vi.hoisted(() => ({
    capabilities: {} as Record<string, unknown>,
    calls: [] as Array<{ method: string; params?: unknown }>
}));

vi.mock('./AcpStdioTransport', () => {
    class MockAcpStdioTransport {
        static async create(_options: unknown) {
            return new MockAcpStdioTransport();
        }
        onNotification = vi.fn();
        onStderrError = vi.fn();
        registerRequestHandler = vi.fn();
        sendRequest = vi.fn(async (method: string, params?: unknown) => {
            transportState.calls.push({ method, params });
            if (method === 'initialize') {
                return { protocolVersion: 1, authMethods: [], agentCapabilities: transportState.capabilities };
            }
            if (method === 'session/resume') return { configOptions: [] };
            return null;
        });
        close = vi.fn(async () => {});
    }
    return { AcpStdioTransport: MockAcpStdioTransport };
});

import { AcpSdkBackend } from './AcpSdkBackend';

describe('AcpSdkBackend.initialize', () => {
    it('requires an explicit resume capability and uses session/resume without replay', async () => {
        const config = { sessionId: 'id', cwd: '/workspace', mcpServers: [] };
        for (const available of [false, true]) {
            transportState.calls = [];
            transportState.capabilities = available ? { sessionCapabilities: { resume: {} } } : { loadSession: true };
            const backend = new AcpSdkBackend({ command: 'dsh', args: ['--profile', 'acp'] });
            await backend.initialize();
            expect(backend.supportsSessionResume()).toBe(available);
            if (available) await expect(backend.resumeSession(config)).resolves.toBe('id');
            else await expect(backend.resumeSession(config)).rejects.toThrow('session/resume');
            expect(transportState.calls.slice(1)).toEqual(available ? [{ method: 'session/resume', params: config }] : []);
        }
        transportState.capabilities = {};
    });

    it('advertises Cursor-compatible parameterized model picker support', async () => {
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });

        await backend.initialize();

        expect(transportState.calls).toContainEqual({
            method: 'initialize',
            params: expect.objectContaining({
                clientCapabilities: expect.objectContaining({
                    _meta: expect.objectContaining({
                        parameterizedModelPicker: true
                    })
                })
            })
        });
    });
});
