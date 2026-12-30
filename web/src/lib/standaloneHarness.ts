/** Session metadata is authoritative. The shared 'codex' message envelope,
 * model name, workspace and session title do not identify the running CLI. */
export function standaloneHarnessLabel(flavor?: string | null): string | undefined {
    if (flavor === 'dsh') return 'DSH'
    if (flavor === 'kimi') return 'Kimi Code'
    return undefined
}
