import { AcpSdkBackend } from '@/agent/backends/acp'

type DshAcpEnvironment = Record<string, string | undefined>

function filterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    return Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    )
}

function parseArgsJson(raw: string): string[] {
    let value: unknown
    try {
        value = JSON.parse(raw)
    } catch {
        throw new Error('HAMLET_DSH_ACP_ARGS_JSON must be a JSON array of strings')
    }
    if (!Array.isArray(value) || value.some((arg) => typeof arg !== 'string')) {
        throw new Error('HAMLET_DSH_ACP_ARGS_JSON must be a JSON array of strings')
    }
    return value
}

export function resolveDshAcpCommand(env: DshAcpEnvironment = process.env): {
    command: string
    args: string[]
} {
    const command = env.HAMLET_DSH_ACP_COMMAND?.trim() || 'dsh-acp-demo'
    if (env.HAMLET_DSH_ACP_ARGS_JSON?.trim()) {
        return { command, args: parseArgsJson(env.HAMLET_DSH_ACP_ARGS_JSON.trim()) }
    }
    const config = env.HAMLET_DSH_ACP_CONFIG?.trim()
    // The official CLI uses a profile and a patch layer. The earlier
    // dsh-acp-demo executable accepts a complete Cordis config instead.
    if (/(?:^|[\\/])dsh(?:\.exe|\.cmd)?$/i.test(command)) {
        return { command, args: ['--profile', 'acp', ...(config ? ['--patch', config] : [])] }
    }
    return { command, args: config ? ['--config', config] : [] }
}

export function createDshBackend(env: NodeJS.ProcessEnv = process.env): AcpSdkBackend {
    const { command, args } = resolveDshAcpCommand(env)
    return new AcpSdkBackend({
        command,
        args,
        env: filterEnv(env),
        flavor: 'dsh'
    })
}
