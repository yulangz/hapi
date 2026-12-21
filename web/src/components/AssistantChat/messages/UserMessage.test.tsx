import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { HamletChatSource } from '@hamlet/protocol/hamlet'
import { HappyUserMessage } from './UserMessage'

const context = { hamletMain: true }
const message = {
    id: 'first',
    role: 'user',
    content: [{ type: 'text', text: 'event body' }],
    metadata: { custom: { hamlet: undefined as HamletChatSource | undefined } },
}

vi.mock('@assistant-ui/react', () => ({
    MessagePrimitive: { Root: 'div' },
    useAuiState: (select: (state: { message: typeof message }) => unknown) => select({ message }),
}))
vi.mock('@/components/AssistantChat/context', () => ({ useHappyChatContext: () => context }))
vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/components/LazyRainbowText', () => ({ LazyRainbowText: ({ text }: { text: string }) => <span>{text}</span> }))
vi.mock('./ToolMessage', () => ({ GeneratedImageCard: ({ block }: { block: { imageId: string; fileName: string; mimeType: string } }) =>
    <span data-testid={block.imageId}>{block.mimeType === 'application/octet-stream' ? block.fileName : 'image'}</span> }))
vi.mock('./MessageActions', () => ({ MessageActions: () => <span>actions</span> }))

beforeEach(() => {
    context.hamletMain = true
    message.id = 'first'
    message.metadata.custom.hamlet = {
        kind: 'message', sender: 'worker', group: 'team',
        images: [{ id: 'file', name: 'file.png', mime: 'image/png' }],
    }
})

it.each(['timer', 'doorbell', 'message', 'dream', 'handoff', 'initial'] as const)('toggles main agent %s inputs', kind => {
    message.metadata.custom.hamlet!.kind = kind
    const { rerender } = render(<HappyUserMessage />)
    const toggle = screen.getByRole('button', { name: `hamlet.input.${kind} · worker · team` })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('event body')).toBeNull()
    expect(screen.queryByText('image')).toBeNull()
    expect(screen.queryByText('actions')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('event body')).toBeTruthy()
    expect(screen.getByText('image')).toBeTruthy()
    expect(screen.getByText('actions')).toBeTruthy()
    fireEvent.click(toggle)
    expect(screen.queryByText('event body')).toBeNull()
    fireEvent.click(toggle)
    message.id = 'second'
    rerender(<HappyUserMessage />)
    expect(screen.queryByText('event body')).toBeNull()
})

it('keeps child agent inputs expanded', () => {
    context.hamletMain = false
    render(<HappyUserMessage />)
    expect(screen.getByText('event body')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
})

it('keeps ordinary user messages visible in the main session', () => {
    message.metadata.custom.hamlet = undefined
    render(<HappyUserMessage />)
    expect(screen.getByText('event body')).toBeTruthy()
})

it('renders received file cards and captions when a main inbox message is expanded', () => {
    message.metadata.custom.hamlet!.images = []
    message.metadata.custom.hamlet!.files = [{ id: 'csv', name: '数据.csv', mime: 'application/octet-stream', caption: '结果' }]
    render(<HappyUserMessage />)
    expect(screen.queryByText('结果')).toBeNull()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('结果')).toBeTruthy()
    expect(screen.getByTestId('hamlet:csv')).toHaveTextContent('数据.csv')
})
