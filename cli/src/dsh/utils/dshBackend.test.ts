import { describe, expect, it } from 'vitest'
import { resolveDshAcpCommand } from './dshBackend'

describe('resolveDshAcpCommand', () => {
    it('uses the official ACP demo executable by default', () => {
        expect(resolveDshAcpCommand({})).toEqual({
            command: 'dsh-acp-demo',
            args: []
        })
    })

    it('uses the official ACP profile with an optional patch for the dsh CLI', () => {
        expect(resolveDshAcpCommand({ HAMLET_DSH_ACP_COMMAND: 'dsh' }).args).toEqual(['--profile', 'acp'])
        for (const command of ['/usr/local/bin/dsh', 'C:\\Tools\\dsh.cmd']) {
            expect(resolveDshAcpCommand({
                HAMLET_DSH_ACP_COMMAND: command, HAMLET_DSH_ACP_CONFIG: '/tmp/my patch.yml'
            })).toEqual({ command, args: ['--profile', 'acp', '--patch', '/tmp/my patch.yml'] })
        }
        expect(resolveDshAcpCommand({
            HAMLET_DSH_ACP_COMMAND: 'dsh', HAMLET_DSH_ACP_ARGS_JSON: '["--profile","custom"]'
        }).args).toEqual(['--profile', 'custom'])
    })

    it('supports a config path for dsh-acp-demo', () => {
        expect(resolveDshAcpCommand({ HAMLET_DSH_ACP_CONFIG: '/tmp/cordis.yml' })).toEqual({
            command: 'dsh-acp-demo',
            args: ['--config', '/tmp/cordis.yml']
        })
    })

    it('supports source checkouts and community servers through JSON args', () => {
        expect(resolveDshAcpCommand({
            HAMLET_DSH_ACP_COMMAND: 'pnpm',
            HAMLET_DSH_ACP_ARGS_JSON: '["--dir", "/opt/dsh", "run", "demo:acp"]'
        })).toEqual({
            command: 'pnpm',
            args: ['--dir', '/opt/dsh', 'run', 'demo:acp']
        })
    })

    it('rejects shell-like or malformed argument values', () => {
        expect(() => resolveDshAcpCommand({ HAMLET_DSH_ACP_ARGS_JSON: 'pnpm --dir /opt/dsh' }))
            .toThrow('HAMLET_DSH_ACP_ARGS_JSON must be a JSON array of strings')
        expect(() => resolveDshAcpCommand({ HAMLET_DSH_ACP_ARGS_JSON: '["pnpm", 1]' }))
            .toThrow('HAMLET_DSH_ACP_ARGS_JSON must be a JSON array of strings')
    })
})
