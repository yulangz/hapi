import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mainAgentPrompt } from '@hamlet/protocol/hamlet'
import type { Agent } from './store'

export const mainAgentModel = 'gpt-6.3-astra'

// Intentionally independent of hamlet_agents: a receipt outlives both generations.
export const handoffSchema = `
CREATE TABLE IF NOT EXISTS hamlet_handoffs (
    previous TEXT PRIMARY KEY, namespace TEXT NOT NULL, successor TEXT NOT NULL UNIQUE,
    submitted INTEGER NOT NULL DEFAULT 0, received INTEGER NOT NULL DEFAULT 0,
    incomplete INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0
);`

export function handoffInstructions(successor: string) {
    return `用户已确认转接主 Agent。先整理工作目录中的笔记，核对 agent_list、group_list、timer_list 和 doorbell_list。不要另行派工或重复执行任务。
写一份自包含的交接文档，列出用户偏好与约束、重要决定与依据、关键文件路径、进行中及待确认事项、截止时间和下一步、使用过的 Agent 名称与 ID、分工及进度、群组、定时器和门铃。密钥只记录用途、存放位置或环境变量名及取用方式，严禁写入密钥值、令牌或密码。明确区分事实和未确认信息。
最后调用 message_to，target 为 {"agent_id":"${successor}"}，text 为完整交接文档。此地址是 Hub 为这次转接预留的专用收件人。提交成功后立即结束本轮，由新主 Agent 接手并回复用户。无法完成时请向用户说明原因，勿提交空文档。`
}

export type Handoff = {
    previous: string
    namespace: string
    successor: string
    submitted: number
    received: number
    incomplete: number
}

export function assertQueueDrained(db: Database, actor: Agent) {
    if (db.query('SELECT 1 FROM messages WHERE session_id=? AND local_id IS NOT NULL AND invoked_at IS NULL LIMIT 1').get(actor.id))
        throw new Error('Finish queued user messages before handing off')
}

// Called inside the same immediate transaction as the incoming message. No
// other reader can see a missing root, or a successor without its first input.
export function transferMain(db: Database, actor: Agent, next: string, document: string) {
    if (!document.trim()) throw new Error('A handoff document is required')
    assertQueueDrained(db, actor)
    const old = actor.id
    // Free the unique root slot while retaining the old row for FK references.
    db.run('UPDATE hamlet_agents SET namespace=? WHERE id=?', [randomUUID(), old])
    db.run(`INSERT INTO hamlet_agents(id,namespace,parent_id,machine_id,request_id,name,description,launch_config,token)
        SELECT ?,?,NULL,machine_id,request_id,name,description,json_set(launch_config,'$.model',?),?
        FROM hamlet_agents WHERE id=?`, [next, actor.namespace, mainAgentModel, randomUUID(), old])

    // Retire only the transfer request. Other unacknowledged mail must follow
    // the successor's initial batch, even if the old runner had claimed it.
    db.run(`DELETE FROM hamlet_inbox WHERE agent=? AND event IN (
        SELECT seq FROM hamlet_events WHERE source='hamlet-handoff' AND event_key=?)`, [old, next])
    db.run('UPDATE hamlet_inbox SET batch=NULL WHERE agent=?', [old])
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

你是接任的主 Agent，沿用原工作目录。以下交接文档是背景资料，请核对笔记和现有 Agent、定时器、门铃，避免重复派工。先向用户确认接手并简述当前重点，再继续未完成的事项。不要输出密钥值。

## 前任主 Agent 的交接文档
${document}`
}
