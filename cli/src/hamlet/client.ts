import { logger } from '@/ui/logger'
import { fitFilenameToBytes } from '@/modules/common/filename'
import { hubFetch } from '@/api/hubProxy'
import { basename, join, resolve } from 'node:path'
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { configuration } from '@/configuration'
import { runtimePath } from '@/projectPath'
import type { ApiSessionClient } from '@/api/apiSession'
import { hamletToolDescriptions, hasMessageContent, hamletTools, messagePriority, steerInput, type HamletBatch } from '@hamlet/protocol/hamlet'
import {
    detectImageMimeType,
    detectDisplayMediaMimeType,
    MAX_GENERATED_IMAGE_BYTES,
    readBoundedRegularFile,
} from '@/modules/common/generatedImages'

const file = z.union([z.object({ path: z.string().min(1) }), z.object({ attachment_id: z.string().min(1) })])
const attachment = z.union([
    z.object({ path: z.string().min(1), caption: z.string().optional() }),
    z.object({ attachment_id: z.string().min(1), caption: z.string().optional() }),
])

class HubRequestError extends Error {
    constructor(readonly status: number, message: string, readonly retryAfter: string | null) {
        super(message)
    }
}

class InvalidAttachment extends Error {}

const FILE_RETRY_BUDGET_MS = 5 * 60_000
const FILE_IDLE_MS = 30_000

function retryDelay(error: unknown, retries: number, now: number): number {
    const value = error instanceof HubRequestError ? error.retryAfter?.trim() : null
    if (value) {
        if (/^\d+$/.test(value)) return Number(value) * 1000
        const date = Date.parse(value)
        if (date > now) return date - now
    }
    return Math.min(2_000 * 2 ** retries, 60_000)
}

const permanentFileErrors = new Set(['EACCES', 'EPERM', 'ENAMETOOLONG', 'EINVAL', 'ENOTDIR', 'EISDIR', 'EROFS', 'ELOOP'])
type SavedFile = { path: string; size: number }
type FileRetry = {
    batchId: string
    agent: string
    deadline?: number
    nextRetryAt: number
    failed?: { id: string; reason: string }
    retries: number
    saved: Map<string, SavedFile>
}

function fileFailure(error: unknown): { retry: boolean; reason: string } {
    if (error instanceof InvalidAttachment) return { retry: false, reason: error.message }
    if (error instanceof HubRequestError) {
        const status = error.status
        return {
            retry: status === 408 || status === 429 || (status >= 500 && status < 600),
            reason: 'HTTP ' + status,
        }
    }
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) {
        return { retry: !permanentFileErrors.has(code), reason: code }
    }
    return { retry: true, reason: error instanceof Error ? error.name : '未知错误' }
}

export function attachmentFilename(name: string, windows = process.platform === 'win32'): string {
    // Keep the sender's filename where possible. Directory components are
    // checked separately and never derived from this display name.
    let safe = name.replace(/[\\/\x00-\x1f]/g, '_')
    if (windows) {
        safe = safe.replace(/[:*?"<>|]/g, '_').replace(/[. ]+$/, '')
        if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(safe)) safe = '_' + safe
    }
    if (!safe || safe === '.' || safe === '..') return 'attachment'
    return fitFilenameToBytes(safe, 255)
}

function checkPathComponent(value: string) {
    if (!value || value === '.' || value === '..' || /[\\/:\x00-\x1f]/.test(value)) {
        throw new InvalidAttachment('附件或接收方 ID 不合法')
    }
}
export const managedTools = {
    ...hamletTools,
    wait_message: z.object({}),
    agent_steer: steerInput.extend({ images: z.array(attachment).default([]) }).refine(hasMessageContent, 'Provide text or images'),
    message_to: z.object({
        priority: messagePriority,
        target: z.union([z.object({ agent_id: z.string() }), z.object({ group_id: z.string() })]),
        text: z.string().optional(),
        images: z.array(attachment).optional(),
        files: z.array(attachment).optional(),
        request_id: z.string().optional(),
    }).refine(hasMessageContent, 'Provide text, images or files'),
    display_media: z.object({
        source: file,
        kind: z.enum(['auto', 'image', 'video', 'audio', 'file']).default('auto'),
        title: z.string().optional(),
    }),
}
export function managedToolNames(isMain = process.env.HAMLET_MAIN === '1'): (keyof typeof managedTools)[] {
    const names = Object.keys(managedTools) as (keyof typeof managedTools)[]
    return isMain ? names : names.filter(name => name !== 'machine_exec' && name !== 'notify_user')
}

const relationLabel = { 父节点: '你的父节点', 直属子节点: '你的直属子节点', 同群成员: '同群成员', 系统: '系统' } as const

function formatTime(at: number, timezone?: string) {
    const zone = timezone || 'UTC'
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: zone, timeZoneName: 'longOffset', hourCycle: 'h23', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(at).map((p) => [p.type, p.value]))
    const offset = parts.timeZoneName === 'GMT' ? 'UTC+00:00' : parts.timeZoneName.replace('GMT', 'UTC')
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}（${zone}，${offset}）`
}

/**
 * Every field in the header carries its own label, so a model reading one cold
 * can tell what each value is. The main agent's first input is the user's own
 * brief, so it carries no header.
 */
export function eventHeader(e: HamletBatch['events'][number], steer: boolean, timezone?: string) {
    if (e.kind === 'initial' && e.relation === '系统') return ''
    const time = formatTime(e.due_at ?? e.created_at, timezone)
    const fields: (string | false | null | undefined)[] = []
    if (e.kind === 'handoff') {
        fields.push('类型：助理秘书交接', '时间：' + time)
    } else if (e.kind === 'dream') {
        fields.push('类型：整理笔记（每日定时提醒）', '时间：' + time)
    } else if (e.kind === 'timer') {
        fields.push('类型：提醒（你自己设的 timer）', 'timer_id：' + e.sender, '计划时间：' + time)
    } else if (e.kind === 'doorbell') {
        fields.push('类型：doorbell 事件', e.sender_name && 'doorbell：' + e.sender_name, 'doorbell_id：' + e.sender, '时间：' + time)
    } else {
        const kind = e.kind === 'initial' ? '首轮任务' : steer ? '紧急纠正（追加到你正在进行的回合）' : '消息'
        fields.push(
            '类型：' + kind,
            e.sender_name && '发送者：' + e.sender_name,
            e.relation && '关系：' + relationLabel[e.relation],
            '发送者 agent_id：' + e.sender,
            e.group_id && '群：' + (e.group_name ? `${e.group_name}（group_id：${e.group_id}）` : 'group_id：' + e.group_id),
            '时间：' + time,
        )
    }
    return '[Hamlet · ' + fields.filter(Boolean).join(' · ') + ']'
}

export function forSession(id: string) {
    return process.env.HAMLET_AGENT_ID === id && process.env.HAMLET_TOKEN
        ? new HamletClient(process.env.HAMLET_TOKEN)
        : undefined
}
export class HamletClient {
    // Inbox polls are serial. Keep only the interrupted batch, never file contents.
    private fileRetry?: FileRetry

    constructor(private token: string) {}
    async fetch(path: string, init: RequestInit = {}) {
        const headers = new Headers(init.headers)
        headers.set('Authorization', 'Bearer ' + this.token)
        const res = await hubFetch(configuration.apiUrl + '/hamlet/' + path, { ...init, headers })
        if (!res.ok) throw new HubRequestError(res.status, (await res.text()).slice(0, 1000), res.headers.get('retry-after'))
        return res
    }
    private async upload(path: string, imageOnly: boolean) {
        const bytes = await readBoundedRegularFile(path, MAX_GENERATED_IMAGE_BYTES)
        const mime = imageOnly ? detectImageMimeType(bytes) : detectDisplayMediaMimeType(bytes)
        if (!mime && imageOnly) throw new Error('Unsupported image format')
        return (await (
            await this.fetch('attachments', {
                method: 'POST',
                body: new Uint8Array(bytes),
                headers: {
                    'Content-Type': mime ?? 'application/octet-stream',
                    'X-Filename': encodeURIComponent(basename(path)),
                },
            })
        ).json()) as { attachment_id: string; name: string; mime: string }
    }
    private async uploadRefs(items: z.infer<typeof attachment>[] | undefined, imageOnly: boolean, cwd: string) {
        const refs = []
        for (const item of items ?? []) {
            const ref = 'path' in item ? await this.upload(resolve(cwd, item.path), imageOnly) : item
            refs.push({ attachment_id: ref.attachment_id, caption: item.caption })
        }
        return refs
    }
    private async downloadFile(agent: string, id: string, saved: Map<string, SavedFile>) {
        checkPathComponent(agent)
        checkPathComponent(id)
        let dir = resolve(configuration.happyHomeDir)
        for (const component of ['hamlet-files', agent, id]) {
            dir = join(dir, component)
            await mkdir(dir, { recursive: true, mode: 0o700 })
            if (!(await lstat(dir)).isDirectory()) throw new InvalidAttachment('附件目录无效')
        }
        const cached = saved.get(id)
        if (cached) {
            const stat = await lstat(cached.path).catch(() => null)
            if (stat?.isFile() && stat.size === cached.size) return cached.path
            saved.delete(id)
        }
        // Bound inactivity, not total transfer time. Slow downloads may
        // legitimately run for minutes while continuing to make progress.
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), FILE_IDLE_MS)
        const tmp = join(dir, '.' + randomUUID())
        try {
            const response = await this.fetch('attachments/' + encodeURIComponent(id), { signal: controller.signal })
            timer.refresh()
            let name: string
            try {
                name = attachmentFilename(decodeURIComponent(response.headers.get('x-filename') ?? ''))
            } catch (error) {
                if (!(error instanceof URIError)) throw error
                name = 'attachment'
            }
            const path = join(dir, name)
            const output = await open(tmp, 'wx', 0o600)
            let size = 0
            try {
                const reader = response.body?.getReader()
                while (reader) {
                    const { done, value } = await reader.read()
                    if (done) break
                    if (!value.byteLength) continue
                    timer.refresh()
                    size += value.byteLength
                    if (size > MAX_GENERATED_IMAGE_BYTES) throw new InvalidAttachment('文件超过 25 MiB')
                    await output.writeFile(value)
                }
                controller.signal.throwIfAborted()
            } finally {
                clearTimeout(timer)
                await output.close()
            }
            await rename(tmp, path)
            saved.set(id, { path, size })
            return path
        } catch (error) {
            controller.abort()
            await rm(tmp, { force: true })
            throw error
        } finally {
            clearTimeout(timer)
        }
    }
    async batch(busy = false) {
        // The Hub holds the unacknowledged batch. Skip heartbeat polls during
        // backoff without sleeping inside the Runner's heartbeat.
        if (this.fileRetry && Date.now() < this.fileRetry.nextRetryAt) return null
        return (await (await this.fetch(busy ? 'inbox/due' : 'inbox', {
            method: 'POST', headers: { 'X-Hamlet-Files': '1' }, signal: AbortSignal.timeout(30_000),
        })).json()) as HamletBatch | null
    }
    async pin(id: string, target: NonNullable<HamletBatch['target']>) {
        const response = await this.fetch('inbox/pin/' + encodeURIComponent(id), {
            method: 'POST', body: JSON.stringify(target), signal: AbortSignal.timeout(15_000),
        })
        return (await response.json() as { ok: boolean }).ok === true
    }
    async report(id: string, result: 'delivered' | 'uncertain' | 'release', target?: HamletBatch['target']) {
        await this.fetch('inbox/' + result + '/' + encodeURIComponent(id), {
            method: 'POST', body: JSON.stringify(target), signal: AbortSignal.timeout(15_000),
        })
    }
    async ack(id: string) {
        await this.fetch('ack/' + id, { method: 'POST', signal: AbortSignal.timeout(15_000) })
    }
    async input(batch: HamletBatch, agent: string) {
        const parts: { type: string; text?: string; path?: string }[] = []
        const previous = this.fileRetry
        const retry: FileRetry = previous?.batchId === batch.id && previous.agent === agent
            ? previous
            : { batchId: batch.id, agent, retries: 0, nextRetryAt: 0, saved: new Map() }
        for (const e of batch.events) {
            parts.push({
                type: 'text',
                text: [eventHeader(e, batch.id.startsWith('hamlet:steer:'), process.env.HAMLET_USER_TIMEZONE), e.text].filter(Boolean).join('\n'),
            })
            for (const img of e.images) {
                const res = await this.fetch('attachments/' + img.attachment_id)
                const bytes = Buffer.from(await res.arrayBuffer())
                if (!detectImageMimeType(bytes)) throw new Error('Invalid image attachment')
                const dir = join(configuration.happyHomeDir, 'hamlet-images', agent)
                await mkdir(dir, { recursive: true, mode: 0o700 })
                const path = join(dir, img.attachment_id)
                await writeFile(path, bytes, { mode: 0o600 })
                parts.push(
                    {
                        type: 'text',
                        text: '[图片 · ' + [img.caption && '说明：' + img.caption, 'attachment_id：' + img.attachment_id + '（转发或展示时用它引用这张图）'].filter(Boolean).join(' · ') + ']',
                    },
                    { type: 'localImage', path },
                )
            }
            for (const file of e.files ?? []) {
                const info = [file.caption && '说明：' + file.caption, 'attachment_id：' + file.attachment_id]
                try {
                    if (retry.failed?.id === file.attachment_id && retry.deadline !== undefined && Date.now() >= retry.deadline) {
                        info.push('下载失败（' + retry.failed.reason + '），已达批次重试上限')
                    } else {
                        info.push('本机绝对路径：' + await this.downloadFile(agent, file.attachment_id, retry.saved))
                    }
                } catch (error) {
                    const failure = fileFailure(error)
                    logger.debug('[Hamlet] File download', file.attachment_id, failure.reason)
                    // Bound retries across the whole batch. A broken attachment
                    // must not keep this or subsequent inbox messages queued forever.
                    const now = Date.now()
                    if (failure.retry && now < (retry.deadline ?? Infinity)) {
                        retry.deadline ??= now + FILE_RETRY_BUDGET_MS
                        retry.nextRetryAt = Math.min(retry.deadline, now + retryDelay(error, retry.retries++, now))
                        retry.failed = { id: file.attachment_id, reason: failure.reason }
                        this.fileRetry = retry
                        throw error
                    }
                    info.push('下载失败（' + failure.reason + '）' + (failure.retry ? '，已达批次重试上限' : ''))
                }
                parts.push({ type: 'text', text: '[文件 · ' + info.filter(Boolean).join(' · ') + ']' })
            }
        }
        if (this.fileRetry === retry) this.fileRetry = undefined
        return parts
    }
    register(server: McpServer, session: ApiSessionClient, cwd: string) {
        const guide = join(runtimePath(), 'skills', 'hamlet-agent', 'SKILL.md')
        const withGuide: Partial<Record<keyof typeof managedTools, string>> = {
            whoami: ` The Hamlet guide (in Chinese: what the system offers, how to brief a child, keeping and consolidating notes, doorbell examples) is at \`${guide}\`; read it before you first create agents, groups or doorbells.`,
            agent_create: ` See \`${guide}\` for how to write the first task.`,
            doorbell_create: ` See \`${guide}\` for complete scripts.`,
        }
        for (const name of managedToolNames()) {
            server.registerTool<any, any>(
                name,
                {
                    description: hamletToolDescriptions[name] + (withGuide[name] ?? ''),
                    inputSchema: managedTools[name] as z.ZodTypeAny,
                },
                async (raw: Record<string, unknown>) => {
                    try {
                        if (name === 'wait_message') {
                            // The native session controller handles the completed MCP item for this turn.
                            return { content: [{ type: 'text' as const, text: 'Yielding to the inbox. Continue on the next input.' }] }
                        }
                        let input: unknown = raw
                        if (name === 'message_to' || name === 'agent_steer') {
                            const p = managedTools[name].parse(raw)
                            const images = await this.uploadRefs(p.images, true, cwd)
                            const files = 'files' in p && p.files?.length
                                ? await this.uploadRefs(p.files, false, cwd)
                                : undefined
                            input = { ...p, images, files }
                        }
                        if (name === 'display_media') {
                            const p = managedTools.display_media.parse(raw)
                            const ref =
                                'attachment_id' in p.source
                                    ? ((await (
                                          await this.fetch('attachments/' + p.source.attachment_id + '/info')
                                      ).json()) as { attachment_id: string; name: string; mime: string })
                                    : await this.upload(resolve(cwd, p.source.path), false)
                            if (!['auto', 'file'].includes(p.kind) && !ref.mime.startsWith(p.kind + '/'))
                                throw new Error('Media type mismatch')
                            session.sendAgentMessage({
                                type: 'generated-image',
                                imageId: 'hamlet:' + ref.attachment_id,
                                fileName: ref.name,
                                title: p.title?.trim() || null,
                                mimeType: ref.mime,
                                id: randomUUID(),
                                source: { ingress: 'mcp', toolName: 'display_media' },
                            })
                            return { content: [{ type: 'text' as const, text: ref.attachment_id }] }
                        }
                        const response = await this.fetch('tool/' + name, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(input),
                        })
                        return { content: [{ type: 'text' as const, text: await response.text() }] }
                    } catch (error) {
                        return { isError: true, content: [{ type: 'text' as const, text: String(error) }] }
                    }
                },
            )
        }
    }
}
