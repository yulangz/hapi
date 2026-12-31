import { describe, expect, it } from 'vitest'
import { parseDshCommandOptions } from './dsh'

describe('parseDshCommandOptions', () => {
    it('forces remote mode and accepts an existing HAPI row', () => {
        expect(parseDshCommandOptions([
            '--hapi-starting-mode', 'remote',
            '--existing-session-id', 'hapi-session'
        ])).toEqual({
            startingMode: 'remote',
            existingSessionId: 'hapi-session'
        })
    })

    it('passes resume through for capability negotiation', () => {
        expect(parseDshCommandOptions(['--resume', 'native-id']).resumeSessionId).toBe('native-id')
    })

    it('rejects model and HAPI permission controls configured by the server', () => {
        expect(() => parseDshCommandOptions(['--model', 'deepseek-v4-pro']))
            .toThrow('configured by the ACP server')
        expect(() => parseDshCommandOptions(['--yolo']))
            .toThrow('permission policy')
    })
})
