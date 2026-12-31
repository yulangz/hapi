import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { getCodexSystemPrompt } from '@/codex/utils/systemPrompt'
import { HamletClient, managedToolNames, managedTools } from './client'
import { agentModelPolicy, hamletToolDescriptions, hamletTools, mainAgentPrompt } from '@hamlet/protocol/hamlet'
import { removeLegacyManagedSkill } from './legacySkill'
import { runtimePath } from '@/projectPath'

it('keeps the managed tool inventory and adds only optional priority to message_to', () => {
    const original = [
        'whoami', 'machine_list', 'agent_create', 'agent_list', 'agent_steer', 'agent_delete_status', 'agent_delete',
        'group_create', 'group_update', 'group_delete', 'group_list', 'group_members', 'message_to', 'notify_user',
        'timer_create', 'timer_list', 'timer_delete', 'doorbell_create', 'doorbell_logs', 'doorbell_list',
        'doorbell_enable', 'doorbell_delete', 'machine_exec',
    ]
    expect(Object.keys(hamletTools).sort()).toEqual([...original].sort())
    const managed = [...original, 'wait_message', 'display_media'].sort()
    expect(managedToolNames(true).sort()).toEqual(managed)
    expect(managedToolNames(false).sort()).toEqual(managed.filter(n => !['machine_exec', 'notify_user'].includes(n)))
    expect(Object.keys(hamletToolDescriptions).sort()).toEqual(managed)
    for (const schema of [managedTools.message_to, hamletTools.message_to]) {
        expect(Object.keys(schema.shape).sort()).toEqual(['files', 'images', 'priority', 'request_id', 'target', 'text'])
        const message = { target: { agent_id: 'recipient' }, text: 'hello' }
        expect(schema.parse(message).priority).toBeUndefined()
        for (const priority of ['urgent', 'high', 'normal', 'low']) {
            expect(schema.parse({ ...message, priority }).priority).toBe(priority)
        }
        expect(schema.safeParse({ ...message, priority: 'other' }).success).toBe(false)
    }
})

it('renders the sender, relationship and event-time offset in a managed input', async () => {
    vi.stubEnv('HAMLET_USER_TIMEZONE', 'America/Los_Angeles')
    try {
        const parts = await new HamletClient('fixture').input({ id: 'batch', events: [{
            kind: 'initial', seq: 1, sender: 'parent-id', sender_name: '秘书', relation: '父节点',
            created_at: Date.UTC(2026, 6, 1, 16), due_at: null, group_id: null, images: [], text: '检查日志',
        }] }, 'child-id')
        expect(parts[0].text).toBe('[Hamlet · 类型：首轮任务 · 发送者：秘书 · 关系：你的父节点 · 发送者 agent_id：parent-id · 时间：2026-07-01 09:00:00（America/Los_Angeles，UTC-07:00）]\n检查日志')
    } finally {
        vi.unstubAllEnvs()
    }
})

it('labels every header field for timers, doorbells, group messages and images', async () => {
    const at = Date.UTC(2026, 10, 25, 16)
    const parts = await new HamletClient('fixture').input({ id: 'hamlet:steer:x', events: [
        { kind: 'message', seq: 1, sender: 'p', sender_name: '秘书', relation: '父节点', created_at: at, due_at: null, group_id: 'g', group_name: '前端组', images: [], text: '停下' },
        { kind: 'timer', seq: 2, sender: 't', created_at: at, due_at: at, group_id: null, images: [], text: '跟进' },
        { kind: 'doorbell', seq: 3, sender: 'd', sender_name: 'ci', created_at: at, due_at: null, group_id: null, images: [], text: '完成' },
        { kind: 'handoff', seq: 5, sender: 'system', relation: '系统', created_at: at, due_at: null, group_id: null, images: [], text: '交接' },
        { kind: 'dream', seq: 4, sender: 'hamlet-dream', created_at: at, due_at: null, group_id: null, images: [], text: '整理' },
    ] }, 'c')
    expect(parts.map((p) => p.text)).toEqual([
        '[Hamlet · 类型：紧急纠正（追加到你正在进行的回合） · 发送者：秘书 · 关系：你的父节点 · 发送者 agent_id：p · 群：前端组（group_id：g） · 时间：2026-11-25 16:00:00（UTC，UTC+00:00）]\n停下',
        '[Hamlet · 类型：提醒（你自己设的 timer） · timer_id：t · 计划时间：2026-11-25 16:00:00（UTC，UTC+00:00）]\n跟进',
        '[Hamlet · 类型：doorbell 事件 · doorbell：ci · doorbell_id：d · 时间：2026-11-25 16:00:00（UTC，UTC+00:00）]\n完成',
        '[Hamlet · 类型：助理秘书交接 · 时间：2026-11-25 16:00:00（UTC，UTC+00:00）]\n交接',
        '[Hamlet · 类型：整理笔记（每日定时提醒） · 时间：2026-11-25 16:00:00（UTC，UTC+00:00）]\n整理',
    ])
})

it('gives the main agent the user\'s brief without a Hamlet header', async () => {
    const parts = await new HamletClient('fixture').input({ id: 'batch', events: [{
        kind: 'initial', seq: 1, sender: 'system', sender_name: null, relation: '系统',
        created_at: Date.UTC(2026, 6, 1, 16), due_at: null, group_id: null, images: [], text: mainAgentPrompt,
    }] }, 'main-id')
    expect(parts[0].text).toBe(mainAgentPrompt)
    expect(parts[0].text).not.toContain('gpt-6.2')
    expect(parts[0].text).toContain('gpt-6.3-astra')
    expect(parts[0].text).toMatch(/明确结论.*notify_user.*回答/)
    expect(parts[0].text).toContain('不逐步播报进度')
})

it('includes the model policy for every managed session and keeps it out of ordinary sessions', () => {
    for (const env of [{ HAMLET_AGENT_ID: 'child' }, { HAMLET_AGENT_ID: 'main', HAMLET_MAIN: '1', HAMLET_SESSION_SUMMARY_CONTRACT: '1' }]) {
        expect(getCodexSystemPrompt(env)).toBe(agentModelPolicy)
    }
    expect(getCodexSystemPrompt({})).not.toContain(agentModelPolicy)
    expect(mainAgentPrompt).toContain(agentModelPolicy)
    for (const rule of ['gpt-6.3-astra', '很简单的任务用 low', '简单、中等或略难的任务用 medium', '很难的任务用 high', '超级难或探索性的任务用 xhigh']) {
        expect(agentModelPolicy).toContain(rule)
    }
    expect(getCodexSystemPrompt({ HAMLET_SESSION_SUMMARY_CONTRACT: '1' })).toContain('AGENT_NOTIFY_SUMMARY')
    expect(hamletToolDescriptions.message_to).toContain('only visible in your own session')
    expect(hamletToolDescriptions.wait_message).toContain('instead of sleeping or polling')
    expect(hamletToolDescriptions.agent_steer).toContain('only when it is urgent')
    expect('agent_interrupt' in managedTools).toBe(false)
    expect(managedTools.agent_steer.safeParse({ agent_id: 'child', turn_id: 'turn', request_id: 'key', text: ' ' }).success).toBe(false)
    expect(managedTools.doorbell_create.safeParse({ name: 'w', script: 'x', max_rings: 0 }).success).toBe(false)
})

it.each(['Release Notes', 'Notes.pdf', '  ', undefined])('keeps the attachment name separate from display_media title %s', async title => {
    const client = new HamletClient('fixture')
    const ref = { attachment_id: 'item', name: '发布说明.tar.gz', mime: 'application/octet-stream' }
    client.fetch = vi.fn(async () => Response.json(ref))
    const sendAgentMessage = vi.fn()
    let display!: (args: unknown) => Promise<unknown>
    client.register({
        registerTool(name: string, _spec: unknown, handler: typeof display) {
            if (name === 'display_media') display = handler
        },
    } as never, { sendAgentMessage } as never, '/work')
    await display({ source: { attachment_id: ref.attachment_id }, title })
    expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
        imageId: 'hamlet:item', fileName: ref.name, title: title?.trim() || null,
    }))
})

it('points the managed tools to the bundled guide and retires only the old Runner copy', async () => {
    const guide = join(runtimePath(), 'skills', 'hamlet-agent', 'SKILL.md')
    const contents = await readFile(guide, 'utf8')
    const described = new Map<string, string>()
    new HamletClient('fixture').register({
        registerTool: (name: string, spec: { description: string }) => described.set(name, spec.description),
    } as never, {} as never, '/work')
    for (const name of ['whoami', 'agent_create', 'doorbell_create']) expect(described.get(name)).toContain('`' + guide + '`')
    expect(described.has('machine_exec')).toBe(false)
    expect(getCodexSystemPrompt({})).not.toContain(guide)
    const home = await mkdtemp(join(tmpdir(), 'hamlet-managed-skill-'))
    try {
        await removeLegacyManagedSkill(home)
        const dir = join(home, 'skills', 'hamlet-agent')
        await mkdir(dir, { recursive: true })
        const file = join(dir, 'SKILL.md')
        expect(contents).toContain('from doorbell import every, ring, state')
        await writeFile(file, 'custom\n<!-- Installed by Hamlet Runner -->\n')
        await removeLegacyManagedSkill(home)
        expect(await readFile(file, 'utf8')).toContain('custom')
    } finally {
        await rm(home, { recursive: true, force: true })
    }
})

it.each(['1', '0'])('gates notify_user by HAMLET_MAIN=%s', (isMain) => {
    vi.stubEnv('HAMLET_MAIN', isMain)
    try {
        const tools = new Map<string, string>()
        new HamletClient('fixture').register({
            registerTool: (name: string, spec: { description: string }) => tools.set(name, spec.description),
        } as never, {} as never, '/work')
        expect(tools.has('notify_user')).toBe(isMain === '1')
        expect(tools.has('notify')).toBe(false)
        expect(tools.get('agent_create')).not.toMatch(/gpt-6\.2-(sol|astra)/)
    } finally {
        vi.unstubAllEnvs()
    }
})
