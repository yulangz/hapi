// Run explicitly with Bun on Linux/macOS. Real Hub, Runner, Socket.IO,
// SQLite and installed Codex. The only model endpoint is a loopback fixture.
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { reapTestOwnedProcesses } from '../../cli/src/test/auditTestProcesses'

if (process.platform === 'win32') throw new Error('Requires POSIX shell commands and process cleanup')
const home = mkdtempSync(join(tmpdir(), 'hamlet-wait-test-'))
const root = resolve(import.meta.dir, '../..')
const dbPath = join(home, 'hamlet.db')
const codex = join(home, 'codex')
const url = 'http://127.0.0.1:' + (() => {
    const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const port = probe.port
    probe.stop()
    return port
})()
const accessToken = crypto.randomUUID()
const env = {
    PATH: process.env.PATH, HOME: home, CODEX_HOME: codex, HAMLET_HOME: home, DB_PATH: dbPath,
    HAMLET_TEST_MARKER: home, CLI_API_TOKEN: accessToken, HAMLET_API_URL: url, HAMLET_PUBLIC_URL: url,
    HAMLET_LISTEN_PORT: new URL(url).port, HAMLET_LISTEN_HOST: '127.0.0.1',
    HAMLET_IOS_PUSH: 'off', HAMLET_ANDROID_PUSH: 'off', HAMLET_MESSAGE_HIGH_WAIT_SECONDS: '1',
}
const children: Bun.Subprocess[] = []
function start(pkg: string, args: string[]) {
    children.push(Bun.spawn([process.execPath, 'src/index.ts', ...args], {
        cwd: join(root, pkg), env, stdout: 'ignore', stderr: 'inherit',
    }))
}
async function waitFor(what: string, check: () => Promise<boolean> | boolean) {
    const until = Date.now() + 30_000
    while (Date.now() < until) {
        if (await check()) return
        if (children.some(p => p.exitCode !== null)) throw new Error('Fixture process exited during ' + what)
        await Bun.sleep(100)
    }
    throw new Error('Timed out waiting for ' + what)
}
async function post<T>(path: string, body: unknown, token?: string) {
    const res = await fetch(url + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(path + ' ' + await res.text())
    return res.json() as Promise<T>
}

const requests: string[] = []
const model = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
        if (!request.url.endsWith('/responses')) return new Response(null, { status: 404 })
        const body = await request.json() as { input: unknown; tools: { name: string }[] }
        requests.push(JSON.stringify(body.input))
        const id = crypto.randomUUID()
        const exec = (body.tools ?? []).some(t => t.name === 'exec_command')
        const command = 'touch ' + JSON.stringify(join(home, 'started')) + ' && sleep 6 && touch ' + JSON.stringify(join(home, 'finished'))
        const item = requests.length === 1 ? {
            type: 'function_call', name: exec ? 'exec_command' : 'shell_command', call_id: 'call_' + id,
            arguments: JSON.stringify(exec ? { cmd: command, yield_time_ms: 10_000 } : { command }),
        } : { type: 'message', role: 'assistant', id: 'msg_' + id, content: [{ type: 'output_text', text: 'DONE' }] }
        const events = [
            { type: 'response.created', response: { id } },
            { type: 'response.output_item.done', item },
            { type: 'response.completed', response: { id, usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } },
        ]
        return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
            { headers: { 'Content-Type': 'text/event-stream' } })
    },
})
let db: Database | undefined
try {
    mkdirSync(codex)
    const cwd = join(home, 'agents/main/ns-default')
    writeFileSync(join(codex, 'config.toml'), `model_provider = "mock"
check_for_update_on_startup = false
[model_providers.mock]
name = "Isolated"
base_url = "http://127.0.0.1:${model.port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[analytics]
enabled = false
[feedback]
enabled = false
[projects."${cwd}"]
trust_level = "trusted"
`)
    start('hub', ['--no-relay'])
    await waitFor('Hub', () => fetch(url + '/health').then(r => r.ok, () => false))
    start('cli', ['runner', 'start-sync'])
    const { token } = await post<{ token: string }>('/api/auth', { accessToken })
    let main = ''
    await waitFor('Runner', async () => {
        try {
            main = (await post<{ agent_id: string }>('/api/hamlet/main', { prompt: 'Run the fixture command', model: 'mock-model' }, token)).agent_id
            return Boolean(main)
        } catch (error) {
            if (!String(error).includes('Start Hamlet Runner')) throw error
            return false
        }
    })
    db = new Database(dbPath)
    // A sender identity without a second execution. Exercise the real
    // authenticated tool APIs and receiver's native controller.
    const sender = crypto.randomUUID()
    db.run(`INSERT INTO hamlet_agents(id,namespace,parent_id,machine_id,request_id,name,description,launch_config,token)
            SELECT ?,namespace,id,machine_id,'test','sender','test',launch_config,? FROM hamlet_agents WHERE id=?`,
        [crypto.randomUUID(), sender, main])
    await waitFor('long command', () => existsSync(join(home, 'started')))
    const ids: number[] = []
    for (const [text, priority] of [['WAIT_A', 'normal'], ['WAIT_B', 'low'], ['WAIT_C', 'high'], ['WAIT_D', 'normal']]) {
        const result = await post<{ event_id: number }>('/hamlet/tool/message_to', { target: { agent_id: main }, text, priority, request_id: text }, sender)
        ids.push(result.event_id)
        if (text === 'WAIT_A') await Bun.sleep(300)
    }
    // Inspect the private test database, without adding any sender-side tools.
    const snapshot = db.query<{ batch: string; pushed_at: number; created_at: number }, [string]>(`
        SELECT i.batch,c.pushed_at,e.created_at FROM hamlet_inbox i
        JOIN hamlet_message_queue q USING(agent,event) JOIN hamlet_events e ON e.seq=i.event
        JOIN hamlet_message_cooldowns c ON c.agent=i.agent
        WHERE i.agent=? AND q.state='consumed' ORDER BY i.event`)
    await waitFor('native acceptance', () => snapshot.all(main).length === 4)
    assert(!existsSync(join(home, 'finished')), 'must steer while the command runs')
    const rows = snapshot.all(main)
    assert.equal(new Set(rows.map(r => r.batch)).size, 1)
    assert.match(rows[0].batch, /^hamlet:due:/)
    assert(rows[2].created_at > rows[0].created_at, 'high priority must arrive later')
    assert(rows[2].pushed_at >= rows[2].created_at + 1000, 'must respect the configured high-priority deadline')
    await waitFor('command and follow-up model input', () => existsSync(join(home, 'finished')) && requests.length >= 2)
    assert.match(requests[1], /WAIT_A.*WAIT_B.*WAIT_C.*WAIT_D/)
    assert.equal(requests[1].match(/WAIT_[ABCD]/g)?.length, 4)
    assert.equal(db.query("SELECT * FROM messages WHERE local_id LIKE 'hamlet-event:%'").all().length, 5)
    // A new low-priority message gets a natural turn even during cooldown.
    const last = await post<{ event_id: number }>('/hamlet/tool/message_to', {
        target: { agent_id: main }, text: 'WAIT_E', priority: 'low',
    }, sender)
    const remaining = db.query('SELECT 1 FROM hamlet_message_queue WHERE agent=?')
    await waitFor('idle cleanup after natural follow-up', () => requests.length >= 3 && !remaining.get(main))
    assert.deepEqual(db.query('SELECT pushed_at FROM hamlet_message_cooldowns WHERE agent=?').get(main),
        { pushed_at: rows[0].pushed_at })
    assert(last.event_id > ids[3])
    assert.match(requests[2], /WAIT_E/)
    assert.equal(requests[2].match(/WAIT_[ABCD]/g)?.length, 4)
    console.log('PASS: single ordered ABCD snapshot, command completed, E delivered naturally during cooldown')
} finally {
    db?.close()
    model.stop(true)
    for (const child of children) child.kill()
    await Bun.sleep(300)
    const leftovers = await reapTestOwnedProcesses('HAMLET_TEST_MARKER=' + home)
    rmSync(home, { recursive: true, force: true })
    assert.equal(leftovers.length, 0)
}
