import { mkdtemp, mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import { attachmentFilename, HamletClient, managedTools } from './client'
import type { HamletBatch } from '@hamlet/protocol/hamlet'

const request = vi.hoisted(() => vi.fn())
vi.mock('node:fs/promises', async importOriginal => {
    const fs = await importOriginal<typeof import('node:fs/promises')>()
    return { ...fs, rename: vi.fn(fs.rename) }
})
vi.mock('@/api/hubProxy', () => ({ hubFetch: request }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }))
vi.mock('@/configuration', () => ({ configuration: { happyHomeDir: '', apiUrl: 'http://localhost' } }))
let dir: string
beforeEach(async () => {
    request.mockReset()
    dir = await mkdtemp(join(tmpdir(), 'hamlet-file-'))
    Object.assign(configuration, { happyHomeDir: join(dir, 'receiver') })
})
afterEach(async () => {
    vi.useRealTimers()
    await rm(dir, { recursive: true, force: true })
})

const target = { agent_id: 'child' }
function batch(files: { attachment_id: string; caption?: string }[]): HamletBatch {
    return { id: 'batch', events: [{
        seq: 1, kind: 'message', sender: 'main', text: '', images: [], files,
        created_at: 0, due_at: null, group_id: null,
    }] }
}

it('uploads relative files and forwards existing IDs without sending sender paths', async () => {
    const client = new HamletClient('test')
    const bytes = new Uint8Array([0, 255, 1, 2])
    await writeFile(join(dir, '数据.bin'), bytes)
    const fetch = vi.spyOn(client, 'fetch')
        .mockResolvedValueOnce(Response.json({ attachment_id: 'new' }))
        .mockResolvedValueOnce(Response.json({ event_id: 1 }))
    let send!: (input: unknown) => Promise<{ isError?: boolean }>
    client.register({
        registerTool(name: string, _: unknown, handler: typeof send) {
            if (name === 'message_to') send = handler
        },
    } as never, {} as never, dir)
    const forwarded = { attachment_id: 'old', caption: 'forwarded' }
    const result = await send({ target, files: [{ path: '数据.bin', caption: 'binary' }, forwarded] })
    expect(result.isError).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[0]).toMatchObject(['attachments', {
        body: bytes, headers: { 'X-Filename': encodeURIComponent('数据.bin') },
    }])
    expect(fetch.mock.calls[1][0]).toBe('tool/message_to')
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
        target, images: [], files: [{ attachment_id: 'new', caption: 'binary' }, forwarded],
    })
    expect(managedTools.message_to.safeParse({ target, files: [] }).success).toBe(false)
    expect(managedTools.message_to.safeParse({ target, files: [{ path: '' }] }).success).toBe(false)
})

it('delivers same-name files to distinct private absolute paths, including on redelivery', async () => {
    const client = new HamletClient('test')
    const name = '数据 1.zip'
    vi.spyOn(client, 'fetch').mockImplementation(async path => new Response(path, {
        headers: { 'X-Filename': encodeURIComponent(name) },
    }))
    const files = [{ attachment_id: 'one', caption: '结果' }, { attachment_id: 'two' }]
    const input = await client.input(batch(files), 'child')
    expect(await client.input(batch(files), 'child')).toEqual(input)
    expect(input[1].text).toContain('结果')
    for (const [i, file] of files.entries()) {
        const path = join(dir, 'receiver', 'hamlet-files', 'child', file.attachment_id, name)
        expect(input[i + 1].text).toContain(path)
        expect(await readFile(path, 'utf8')).toBe('attachments/' + file.attachment_id)
        expect((await stat(path)).mode & 0o777).toBe(0o600)
    }
})

it('sanitizes filenames but rejects unsafe IDs and linked directories without dropping the next file', async () => {
    const client = new HamletClient('test')
    const base = join(dir, 'receiver', 'hamlet-files', 'child')
    await mkdir(base, { recursive: true })
    await symlink(dir, join(base, 'linked'))
    vi.spyOn(client, 'fetch').mockImplementation(async path => new Response('ok', {
        headers: { 'X-Filename': encodeURIComponent(path.endsWith('/bad') ? '../outside' : 'result') },
    }))
    const input = await client.input(batch(['bad', 'linked', '..', 'good'].map(attachment_id => ({ attachment_id }))), 'child')
    expect(await readFile(join(base, 'bad', '.._outside'), 'utf8')).toBe('ok')
    for (const part of input.slice(2, 4)) expect(part.text).toContain('下载失败')
    await expect(stat(join(dir, 'result'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(base, 'outside'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(input[4].text).toContain(join(base, 'good', 'result'))
})

it('preserves legal colons and fits filenames to the receiving filesystem', async () => {
    const name = 'report 10:30.csv'
    expect(attachmentFilename(name, false)).toBe(name)
    expect(attachmentFilename(name, true)).toBe('report 10_30.csv')
    expect(attachmentFilename('a*?"<>|.csv. ', true)).toBe('a______.csv')
    expect(attachmentFilename('CON.txt', true)).toBe('_CON.txt')
    for (const bad of ['', '.', '..']) expect(attachmentFilename(bad)).toBe('attachment')
    const long = attachmentFilename('数据'.repeat(80) + '.csv')
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(255)
    expect(long).toMatch(/^[数据]+\.csv$/)
    request.mockResolvedValueOnce(new Response('data', { headers: { 'X-Filename': encodeURIComponent(name) } }))
    const input = await new HamletClient('test').input(batch([{ attachment_id: 'id' }]), 'child')
    const path = join(dir, 'receiver', 'hamlet-files', 'child', 'id', attachmentFilename(name))
    expect(input[1].text).toContain(path)
    expect(await readFile(path, 'utf8')).toBe('data')
})

it.each([400, 403, 404, 410, 413, 422])('explains HTTP %i and still delivers the remaining files', async status => {
    request.mockResolvedValueOnce(new Response('private response', { status }))
        .mockResolvedValueOnce(new Response('ok'))
    const input = await new HamletClient('test').input(batch([{ attachment_id: 'missing' }, { attachment_id: 'next' }]), 'child')
    expect(input[1].text).toContain('HTTP ' + status)
    expect(input[1].text).not.toContain('private response')
    expect(logger.debug).toHaveBeenCalledWith('[Hamlet] File download', 'missing', 'HTTP ' + status)
    expect(input[2].text).toContain(join('next', 'attachment'))
})

it.each([408, 429, 503, 'network', 'timeout'])('leaves the batch available for retry after %s', async failure => {
    const client = new HamletClient('test')
    const pending = batch([{ attachment_id: 'one' }, { attachment_id: 'two' }])
    request.mockResolvedValueOnce(new Response('first'))
    if (typeof failure === 'number') request.mockResolvedValueOnce(new Response('busy', { status: failure }))
    else request.mockRejectedValueOnce(new Error(failure))
    await expect(client.input(pending, 'child')).rejects.toThrow()
    request.mockResolvedValueOnce(new Response('second'))
    const retry = await client.input(pending, 'child')
    expect(request).toHaveBeenCalledTimes(3)
    expect(request.mock.calls[2][0]).toMatch(/attachments\/two$/)
    expect(retry[1].text).toContain(join('one', 'attachment'))
    expect(retry[2].text).toContain(join('two', 'attachment'))
    expect(await readFile(join(dir, 'receiver', 'hamlet-files', 'child', 'two', 'attachment'), 'utf8')).toBe('second')
})

it('reports rename EPERM without blocking the next attachment or leaving a partial file', async () => {
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EPERM' }))
    request.mockResolvedValueOnce(new Response('locked')).mockResolvedValueOnce(new Response('ok'))
    const input = await new HamletClient('test').input(batch([{ attachment_id: 'locked' }, { attachment_id: 'next' }]), 'child')
    expect(input[1].text).toContain('EPERM')
    expect(input[2].text).toContain(join('next', 'attachment'))
    const { readdir } = await import('node:fs/promises')
    expect(await readdir(join(dir, 'receiver', 'hamlet-files', 'child', 'locked'))).toEqual([])
})

it.each(['network', '503'])('bounds repeated %s failures across the batch and resets for a new batch', async failure => {
    vi.useFakeTimers()
    const client = new HamletClient('test')
    const pending = batch([{ attachment_id: 'broken' }, { attachment_id: 'also-broken' }])
    pending.events.push({ ...pending.events[0], seq: 2, text: 'next message', files: [] })
    request.mockImplementation(async () => {
        if (failure === '503') return new Response('busy', { status: 503 })
        throw Object.assign(new Error('offline'), { code: 'ECONNRESET' })
    })
    for (const delay of [2, 4, 8, 16, 32, 60, 60, 60, 58]) {
        await expect(client.input(pending, 'child')).rejects.toThrow()
        const calls = request.mock.calls.length
        vi.advanceTimersByTime(delay * 1000 - 1)
        expect(await client.batch()).toBeNull()
        expect(request).toHaveBeenCalledTimes(calls)
        vi.advanceTimersByTime(1)
        request.mockResolvedValueOnce(Response.json(pending))
        expect(await client.batch()).toEqual(pending)
    }
    const input = await client.input(pending, 'child')
    for (const part of input.slice(1, 3)) {
        expect(part.text).toContain('重试上限')
        expect(part.text).toContain(failure === '503' ? 'HTTP 503' : 'ECONNRESET')
    }
    expect(input[3].text).toContain('next message')
    await expect(client.input({ ...pending, id: 'next' }, 'child')).rejects.toThrow()
})

it('downloads an earlier file again if it was removed before the retry', async () => {
    const client = new HamletClient('test')
    const pending = batch([{ attachment_id: 'one' }, { attachment_id: 'two' }])
    request.mockResolvedValueOnce(new Response('first')).mockRejectedValueOnce(new Error('offline'))
    await expect(client.input(pending, 'child')).rejects.toThrow()
    const path = join(dir, 'receiver', 'hamlet-files', 'child', 'one', 'attachment')
    await rm(path)
    request.mockResolvedValueOnce(new Response('first')).mockResolvedValueOnce(new Response('second'))
    await client.input(pending, 'child')
    expect(await readFile(path, 'utf8')).toBe('first')
})

it.each(['90', 'Wed, 21 Oct 2015 07:29:30 GMT'])('honors Retry-After %s across heartbeat polls', async header => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2015-10-21T07:28:00Z'))
    const client = new HamletClient('test')
    const pending = batch([{ attachment_id: 'large' }])
    request.mockResolvedValueOnce(new Response('busy', { status: 429, headers: { 'Retry-After': header } }))
    await expect(client.input(pending, 'child')).rejects.toThrow()
    vi.advanceTimersByTime(89_999)
    expect(await client.batch()).toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    request.mockResolvedValueOnce(Response.json(pending)).mockResolvedValueOnce(new Response('success'))
    const parts = await client.input((await client.batch())!, 'child')
    expect(parts[1].text).toContain(join('large', 'attachment'))
})

it('releases a batch at the deadline without violating a longer Retry-After', async () => {
    vi.useFakeTimers()
    const client = new HamletClient('test')
    const pending = batch([{ attachment_id: 'large' }])
    request.mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '600' } }))
    await expect(client.input(pending, 'child')).rejects.toThrow()
    vi.advanceTimersByTime(300_000)
    request.mockResolvedValueOnce(Response.json(pending))
    const parts = await client.input((await client.batch())!, 'child')
    expect(parts[1].text).toContain('重试上限')
    expect(request).toHaveBeenCalledTimes(2)
})

it('continues a slow download beyond a minute while chunks keep arriving', async () => {
    vi.useFakeTimers()
    const client = new HamletClient('test')
    request.mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
        pull(stream) {
            vi.advanceTimersByTime(20_000)
            if (init.signal.aborted) throw new Error('aborted')
            stream.enqueue(new Uint8Array([1, 2]))
            if (++chunks === 5) stream.close()
        },
    }, { highWaterMark: 0 })))
    let chunks = 0
    await client.input(batch([{ attachment_id: 'slow' }]), 'child')
    const path = join(dir, 'receiver', 'hamlet-files', 'child', 'slow', 'attachment')
    expect(await readFile(path)).toEqual(Buffer.from([1, 2, 1, 2, 1, 2, 1, 2, 1, 2]))
    expect(vi.getTimerCount()).toBe(0)
})

it('aborts a stalled body after 30 seconds and removes the temporary file', async () => {
    vi.useFakeTimers()
    const client = new HamletClient('test')
    request.mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
        pull(stream) {
            init.signal.addEventListener('abort', () => stream.error(new Error('idle')))
            vi.advanceTimersByTime(30_000)
        },
    }, { highWaterMark: 0 })))
    await expect(client.input(batch([{ attachment_id: 'stalled' }]), 'child')).rejects.toThrow('idle')
    const { readdir } = await import('node:fs/promises')
    expect(await readdir(join(dir, 'receiver', 'hamlet-files', 'child', 'stalled'))).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
})
