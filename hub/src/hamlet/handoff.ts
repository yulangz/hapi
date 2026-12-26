import type { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { defaultAgentModel, mainAgentPrompt } from '@hamlet/protocol/hamlet'
import type { Agent } from './store'

// Intentionally independent of hamlet_agents: a receipt outlives both generations.
export const handoffSchema = `
CREATE TABLE IF NOT EXISTS hamlet_handoffs (
    previous TEXT PRIMARY KEY, namespace TEXT NOT NULL, successor TEXT NOT NULL UNIQUE,
    submitted INTEGER NOT NULL DEFAULT 0, received INTEGER NOT NULL DEFAULT 0,
    incomplete INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0
);`

// A cancelled or retried turn must never pick up another attempt's notes.
export function handoffFile(successor: string) {
    const suffix = createHash('sha256').update(successor).digest('hex').slice(0, 16)
    return `./handoff-${suffix}.md`
}

export function handoffInstructions(successor: string) {
    return `我要换一位助理秘书，请把手头的工作交接给下一位。先整理工作目录里的笔记，核对现有 Agent、群组、定时器和门铃。交接期间不要另行派工。
请把交接文档写到当前工作目录的 ${handoffFile(successor)}，文件权限设为 600。写清我的偏好和约束、重要决定及依据、关键文件路径、待办事项、截止时间和下一步。列出用过的 Agent 名称、ID、分工和进度，注明哪些信息还需要确认。已记录的密钥也要交接。
写完核对一遍，保存后结束本轮即可。不要在回复中粘贴文档。若无法完成，请说明原因，不要留下半成品。`
}

// The main agent runs on the Hub machine. Check the local file only at the
// end of its preparation turn, never while the agent is still writing it.
export function handoffReady(actor: Agent, successor: string) {
    const path = join(JSON.parse(actor.launch_config).directory, handoffFile(successor))
    let fd: number | undefined
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const info = fstatSync(fd)
        if (!info.isFile() || info.nlink !== 1 || !info.size) return false
        if (process.platform !== 'win32') fchmodSync(fd, 0o600)
        // Only inspect a bounded prefix. Never copy the document into the transcript.
        const prefix = Buffer.alloc(4096)
        const length = readSync(fd, prefix, 0, prefix.length, 0)
        return prefix.toString('utf8', 0, length).trim().length > 0
    } catch {
        return false
    } finally {
        if (fd !== undefined) closeSync(fd)
    }
}

export type Handoff = {
    previous: string
    namespace: string
    successor: string
    submitted: number
    received: number
    incomplete: number
}

export function hasQueuedInput(db: Database, actor: Agent) {
    return Boolean(db.query('SELECT 1 FROM messages WHERE session_id=? AND local_id IS NOT NULL AND invoked_at IS NULL LIMIT 1').get(actor.id))
}

// Called inside the same immediate transaction as the outgoing turn acknowledgement. No
// other reader can see a missing root, or a successor without its first input.
export function transferMain(db: Database, actor: Agent, next: string) {
    const old = actor.id
    // Free the unique root slot while retaining the old row for FK references.
    db.run('UPDATE hamlet_agents SET namespace=? WHERE id=?', [randomUUID(), old])
    db.run(`INSERT INTO hamlet_agents(id,namespace,parent_id,machine_id,request_id,name,description,launch_config,token)
        SELECT ?,?,NULL,machine_id,request_id,name,description,json_set(launch_config,'$.model',?),?
        FROM hamlet_agents WHERE id=?`, [next, actor.namespace, defaultAgentModel, randomUUID(), old])

    // Retire only the transfer request. Other unacknowledged mail must follow
    // the successor's initial batch, even if the old runner had claimed it.
    db.run(`DELETE FROM hamlet_inbox WHERE agent=? AND event IN (
        SELECT seq FROM hamlet_events WHERE source='hamlet-handoff' AND event_key=?)`, [old, next])
    db.run('UPDATE hamlet_inbox SET batch=NULL WHERE agent=?', [old])
    db.run('UPDATE hamlet_message_deliveries SET agent=? WHERE agent=? AND delivered_at IS NULL', [next, old])
    for (const [table, column] of [
        ['agents', 'parent_id'], ['groups', 'owner'], ['members', 'agent'], ['timers', 'owner'],
        ['doorbells', 'owner'], ['attachment_access', 'agent'], ['inbox', 'agent'],
        ['cleanup', 'requested_by'], ['notifications', 'agent'],
    ]) {
        db.run(`UPDATE hamlet_${table} SET ${column}=? WHERE ${column}=?`, [next, old])
    }
    db.run('DELETE FROM hamlet_agents WHERE id=?', [old])
    db.run('UPDATE hamlet_handoffs SET submitted=1 WHERE previous=?', [old])
    return `${mainAgentPrompt}

你是接任的助理秘书，沿用原工作目录。请先阅读 ${handoffFile(next)} 中的交接文档，核对笔记、现有 Agent、定时器和门铃，避免重复派工。将后续需要的信息整理到原有记录里，确认交接完成后只删除这份临时交接文档。若读取或交接失败，请保留文件并告诉我原因。
接手后请向我简述当前重点，再继续未完成的事项。`
}
