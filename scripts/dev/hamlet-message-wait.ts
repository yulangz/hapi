// Run explicitly with Bun on Linux/macOS. Real Hub, Runner, Socket.IO,
// SQLite and installed Codex. The only model endpoint is a loopback fixture.
// Modes: ordered (default), interrupt, crash, lost-ack, burst. Use wait on 0.154/0.158,
// where a steer can remain buffered while the model yields via wait_message.
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { findTestOwnedProcesses, reapTestOwnedProcesses } from '../../cli/src/test/auditTestProcesses'

if (process.platform === 'win32') throw new Error('Requires POSIX shell commands and process cleanup')
const mode = process.argv[2] ?? 'ordered'
assert(['ordered', 'interrupt', 'crash', 'lost-ack', 'wait', 'burst'].includes(mode))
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
        const initial = requests.length === 1
        if (initial && mode === 'wait') {
            writeFileSync(join(home, 'started'), '')
            await waitFor('allow wait_message', () => existsSync(join(home, 'yield')))
        }
        if (mode === 'burst') {
            if (initial) writeFileSync(join(home, 'started'), '')
            await Bun.sleep(3000)
        }
        const item = initial && mode === 'wait' ? {
            type: 'function_call', namespace: 'mcp__hamlet', name: 'wait_message', call_id: 'call_' + id, arguments: '{}',
        } : initial && mode !== 'burst' ? {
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
    db.run('PRAGMA busy_timeout=5000')
    // A sender identity without a second execution. Exercise the real
    // authenticated tool APIs and receiver's native controller.
    const sender = crypto.randomUUID()
    db.run(`INSERT INTO hamlet_agents(id,namespace,parent_id,machine_id,request_id,name,description,launch_config,token)
            SELECT ?,namespace,id,machine_id,'test','sender','test',launch_config,? FROM hamlet_agents WHERE id=?`,
        [crypto.randomUUID(), sender, main])
    await waitFor('fixture turn', () => existsSync(join(home, 'started')))
    await checkDelivery(db, main, token, sender)
} finally {
    db?.close()
    model.stop(true)
    for (const child of children) child.kill()
    await Bun.sleep(300)
    const leftovers = await reapTestOwnedProcesses('HAMLET_TEST_MARKER=' + home)
    rmSync(home, { recursive: true, force: true })
    assert.equal(leftovers.length, 0)
}

async function checkDelivery(db: Database, main: string, token: string, sender: string) {
    const send = (text: string, priority: string) => post<{ event_id: number }>('/hamlet/tool/message_to',
        { target: { agent_id: main }, text, priority, request_id: text }, sender)
    const remaining = db.query('SELECT 1 FROM hamlet_message_queue WHERE agent=?')
    if (mode === 'burst') {
        for (let i = 1; i <= 6; i++) {
            if (i > 1) await Bun.sleep(1500)
            await send('BURST_' + i, 'urgent')
        }
        await waitFor('urgent burst drained', () => requests.at(-1)!.includes('BURST_6') && !remaining.get(main))
        assert.deepEqual(requests.at(-1)!.match(/BURST_\d/g), ['BURST_1', 'BURST_2', 'BURST_3', 'BURST_4', 'BURST_5', 'BURST_6'])
        assert(requests.length < 7, 'some urgent messages should be batched')
        assert(requests.some(input => input.includes('DONE') && !input.includes('BURST_6')), 'sampling must progress mid-burst')
        console.log('PASS: six urgent messages in order, sampling progressed during burst, requests:', requests.length)
        return
    }
    if (mode === 'lost-ack') {
        // Withhold Hub confirmation even after the native input is durable.
        db.exec(`CREATE TRIGGER drop_confirmation BEFORE UPDATE OF state ON hamlet_message_queue
            WHEN NEW.state='consumed' BEGIN SELECT RAISE(ABORT, 'fixture dropped confirmation'); END`)
    }
    if (mode === 'ordered') {
        await send('WAIT_A', 'normal')
        await Bun.sleep(300)
        await send('WAIT_B', 'low')
        await send('WAIT_C', 'high')
        await send('WAIT_D', 'normal')
    } else await send('WAIT_A', 'urgent')

    // Wait for actual RPC success, before Codex takes the buffered input.
    const ledger = Bun.file(join(home, 'codex-runtimes', 'queues', main + '.queue.json'))
    await waitFor('steer submission', async () => {
        const entries = await ledger.json() as Record<string, { state: string }>
        return Object.entries(entries).some(([id, row]) => id.startsWith('hamlet:due:') && row.state === 'submitted')
    })
    assert(!existsSync(join(home, 'finished')), 'must steer while the command runs')
    const snapshot = db.query<{ batch: string; created_at: number; state: string; target_turn: string }, [string]>(`
        SELECT i.batch,e.created_at,q.state,q.target_turn FROM hamlet_inbox i
        JOIN hamlet_message_queue q USING(agent,event) JOIN hamlet_events e ON e.seq=i.event
        WHERE i.agent=? ORDER BY i.event`).all(main)
    assert.equal(snapshot.length, mode === 'ordered' ? 4 : 1)
    assert.equal(new Set(snapshot.map(r => r.batch)).size, 1)
    assert.match(snapshot[0].batch, /^hamlet:due:/)
    assert(snapshot.every(r => r.state === 'uncertain' && r.target_turn))
    const mirrored = () => db.query("SELECT * FROM messages WHERE local_id LIKE 'hamlet-event:%'").all().length
    assert.equal(mirrored(), 1, 'buffered input must not appear in chat')
    if (mode === 'ordered') {
        assert(snapshot[2].created_at > snapshot[0].created_at)
        assert(Date.now() >= snapshot[2].created_at + 1000)
        await waitFor('command and follow-up input', () => existsSync(join(home, 'finished')) && requests.length >= 2 && mirrored() === 5)
        assert.match(requests[1], /WAIT_A.*WAIT_B.*WAIT_C.*WAIT_D/)
        assert.equal(requests[1].match(/WAIT_[ABCD]/g)?.length, 4)
        const clock = db.query('SELECT pushed_at FROM hamlet_message_cooldowns WHERE agent=?')
        const pushed = clock.get(main)
        assert(pushed)
        await send('WAIT_E', 'low')
        await waitFor('idle cleanup after natural follow-up', () => requests.length >= 3 && !remaining.get(main))
        assert.deepEqual(clock.get(main), pushed)
        assert.match(requests[2], /WAIT_E/)
        assert.equal(requests[2].match(/WAIT_[ABCD]/g)?.length, 4)
        console.log('PASS: single ordered ABCD snapshot, command completed, E delivered naturally during cooldown')
    } else {
        if (mode === 'interrupt') await post('/api/sessions/' + main + '/abort', {}, token)
        if (mode === 'lost-ack') {
            await waitFor('native input with unconfirmed Hub claim', async () =>
                requests.length >= 2 && requests[1].includes('WAIT_A') &&
                (await ledger.json() as Record<string, { state: string }>)[snapshot[0].batch]?.state === 'consumed')
            assert(remaining.get(main))
            assert.equal(mirrored(), 1)
        }
        if (mode === 'crash' || mode === 'lost-ack') {
            const servers = findTestOwnedProcesses('HAMLET_TEST_MARKER=' + home)
                .filter(p => /(?:^|\/)codex app-server /.test(p.command))
            assert.equal(servers.length, 1, 'expected exactly one test-owned native server')
            process.kill(servers[0].pid, 'SIGKILL')
            await waitFor('replacement app-server', () => findTestOwnedProcesses('HAMLET_TEST_MARKER=' + home)
                .some(p => p.pid !== servers[0].pid && /(?:^|\/)codex app-server /.test(p.command)))
            if (mode === 'lost-ack') db.exec('DROP TRIGGER drop_confirmation')
        }
        if (mode === 'wait') writeFileSync(join(home, 'yield'), '')
        const recipient = db.query<{ token: string }, [string]>('SELECT token FROM hamlet_agents WHERE id=?').get(main)!
        await post('/hamlet/tool/timer_create', { text: 'WAIT_TIMER', due_at: new Date().toISOString() }, recipient.token)
        await send('WAIT_F', 'urgent')
        await waitFor('recovery, later urgent and reminder', () => {
            const last = requests.at(-1)!
            return last.includes('WAIT_A') && last.includes('WAIT_TIMER') && last.includes('WAIT_F') && !remaining.get(main)
        })
        assert.match(requests.at(-1)!, /WAIT_A.*WAIT_F/)
        for (const label of ['WAIT_A', 'WAIT_TIMER', 'WAIT_F']) {
            assert.equal(requests.at(-1)!.split(label).length - 1, 1)
        }
        assert.equal(mirrored(), 4)
        if (mode === 'wait') {
            const files = Array.from(new Bun.Glob('**/rollout-*.jsonl').scanSync({ cwd: codex, absolute: true }))
            const history = (await Promise.all(files.map(file => Bun.file(file).text()))).join('\n')
            assert(history.includes('Yielding to the inbox.'), 'native wait_message must have completed')
            assert(history.includes('"type":"turn_aborted"'), 'wait_message must have ended the turn')
        }
        console.log('PASS:', mode, 'recovered original, urgent follow-up and reminder exactly once')
    }
}
