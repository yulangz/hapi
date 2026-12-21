import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { configuration } from '@/configuration'
import { HamletClient, managedTools } from './client'
import type { HamletBatch } from '@hamlet/protocol/hamlet'

vi.mock('@/configuration', () => ({ configuration: { happyHomeDir: '' } }))
let dir: string
beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hamlet-file-'))
    Object.assign(configuration, { happyHomeDir: join(dir, 'receiver') })
})
afterEach(async () => {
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

it('rejects unsafe names and linked directories without dropping the next file', async () => {
    const client = new HamletClient('test')
    const base = join(dir, 'receiver', 'hamlet-files', 'child')
    await mkdir(base, { recursive: true })
    await symlink(dir, join(base, 'linked'))
    vi.spyOn(client, 'fetch').mockImplementation(async path => new Response('ok', {
        headers: { 'X-Filename': encodeURIComponent(path.endsWith('/bad') ? '../outside' : 'result') },
    }))
    const input = await client.input(batch(['bad', 'linked', '..', 'good'].map(attachment_id => ({ attachment_id }))), 'child')
    for (const part of input.slice(1, 4)) expect(part.text).toContain('下载失败')
    await expect(stat(join(dir, 'result'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(base, 'outside'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(input[4].text).toContain(join(base, 'good', 'result'))
})
