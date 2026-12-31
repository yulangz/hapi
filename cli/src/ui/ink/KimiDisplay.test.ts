import React, { act } from 'react'
import { PassThrough } from 'node:stream'
import { render, type Instance } from 'ink'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KimiDisplay } from './KimiDisplay'
import { MessageBuffer } from './messageBuffer'

describe('KimiDisplay terminal controls', () => {
    let instance: Instance | undefined

    afterEach(async () => {
        await act(async () => { instance?.unmount() })
        instance?.cleanup()
        instance = undefined
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    it.each(['remote', 'switch delay', 'draining', 'rapid keys'])('exits once on double Ctrl-C during %s', async phase => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const stdin = Object.assign(new PassThrough(), {
            isTTY: true, setRawMode: vi.fn(), ref: vi.fn(), unref: vi.fn()
        })
        const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 90, rows: 24 })
        let output = ''
        stdout.on('data', chunk => { output += chunk.toString() })
        const onExit = vi.fn()
        const onSwitchToLocal = vi.fn()
        await act(async () => {
            instance = render(React.createElement(KimiDisplay, {
                messageBuffer: new MessageBuffer(), onExit, onSwitchToLocal
            }), {
                stdin: stdin as unknown as NodeJS.ReadStream,
                stdout: stdout as unknown as NodeJS.WriteStream,
                stderr: stdout as unknown as NodeJS.WriteStream,
                exitOnCtrlC: false, patchConsole: false, debug: true
            })
        })
        expect(stdin.setRawMode).toHaveBeenCalledWith(true)
        const press = async (...keys: string[]) => act(async () => {
            for (const key of keys) {
                stdin.write(key)
                await new Promise<void>(resolve => setImmediate(resolve))
            }
        })
        const tick = async () => act(async () => { await vi.advanceTimersByTimeAsync(100) })
        if (phase === 'rapid keys') {
            // Separate keypresses can reach Ink before React replaces the input listener.
            await press(' ', ' ', ' ', ' ')
            await tick()
            expect(onSwitchToLocal).toHaveBeenCalledOnce()
            await press('\x03', '\x03')
            expect(onExit).toHaveBeenCalledOnce()
            return
        }
        if (phase !== 'remote') {
            await press(' ')
            await press(' ')
        }
        if (phase === 'draining') {
            await tick()
            expect(onSwitchToLocal).toHaveBeenCalledOnce()
            // Extra spaces must never turn a graceful switch into a forced abort.
            await press(' ')
            await press(' ')
            await tick()
        }

        output = ''
        await press('\x03')
        if (phase !== 'switch delay') await tick()
        expect(onExit).not.toHaveBeenCalled()
        const confirmation = output
        await press('\x03')
        // A switch started by RPC can finish before the display delay, even in 'remote'.
        expect(onExit).toHaveBeenCalledOnce()
        expect(confirmation).toContain('Press Ctrl-C again')
        if (phase === 'draining') expect(confirmation).toContain('Queued turns will not run')
        await press('\x03')
        await press('\x03')
        await tick()
        expect(onExit).toHaveBeenCalledOnce()
        expect(onSwitchToLocal).toHaveBeenCalledTimes(phase === 'draining' ? 1 : 0)
    })
})
