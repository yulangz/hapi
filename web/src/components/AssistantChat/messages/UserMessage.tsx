import { createContext, useContext, useState } from 'react'
import type { HamletChatSource } from '@hamlet/protocol/hamlet'
import { MessagePrimitive, useAuiState, type TextMessagePart } from '@assistant-ui/react'
import { useHappyChatContext } from '@/components/AssistantChat/context'
import type { HappyChatMessageMetadata } from '@/lib/assistant-runtime'
import { MessageStatusIndicator } from '@/components/AssistantChat/messages/MessageStatusIndicator'
import { MessageAttachments } from '@/components/AssistantChat/messages/MessageAttachments'
import { UserBubbleContent, getUserBubbleClassName, shouldShowMessageStatus } from '@/components/AssistantChat/messages/user-bubble'
import { GeneratedImageCard } from './ToolMessage'
import { CliOutputBlock } from '@/components/CliOutputBlock'
import { getConversationMessageAnchorId } from '@/chat/outline'
import { MessageActions } from '@/components/AssistantChat/messages/MessageActions'
import { useTranslation } from '@/lib/use-translation'

export const HamletInputExpansion = createContext<{
    grouped: boolean
    expanded: boolean
    toggle: () => void
} | null>(null)

const inputAccents = {
    initial: 'border-violet-500 bg-violet-500/10',
    message: 'border-sky-500 bg-sky-500/10',
    doorbell: 'border-emerald-500 bg-emerald-500/10',
    timer: 'border-amber-500 bg-amber-500/10',
    handoff: 'border-teal-500 bg-teal-500/10',
    dream: 'border-indigo-500 bg-indigo-500/10',
}

function HamletInput({ source, text, elementId, collapsible }: {
    source: HamletChatSource
    text: string
    elementId: string
    collapsible: boolean
}) {
    const { t } = useTranslation()
    const expansion = useContext(HamletInputExpansion)
    const [open, setOpen] = useState(false)
    const expanded = expansion?.expanded ?? open
    const toggle = expansion?.toggle ?? (() => setOpen(value => !value))
    const visible = !collapsible || expanded
    const attachments = [...source.images, ...(source.files ?? [])]
    const label = [source.priority === 'urgent' && t('hamlet.input.urgentCount', { count: 1 }), t(`hamlet.input.${source.kind}`), source.sender, source.group].filter(Boolean).join(' · ')

    return (
        <>
            <div className={`min-w-0 max-w-[92%] rounded-r-lg border-l-2 px-3 py-2 ${inputAccents[source.kind]}`}>
                {collapsible ? (
                    <button type="button" aria-expanded={expanded} onClick={toggle}
                        className="block w-full cursor-pointer break-words text-left text-xs font-semibold">
                        <span aria-hidden="true">{expanded ? '▾' : '▸'} </span>{label}
                    </button>
                ) : (
                    <div className="break-words text-xs font-semibold">{label}</div>
                )}
                {visible && text && <div className="happy-chat-text mt-1 whitespace-pre-wrap break-words">{text}</div>}
                {visible && attachments.map((attachment, index) => (
                    <figure key={index} className="mt-2">
                        <GeneratedImageCard block={{ kind: 'generated-image', id: attachment.id, localId: null,
                            imageId: 'hamlet:' + attachment.id, createdAt: 0, fileName: attachment.name,
                            mimeType: index < source.images.length ? attachment.mime : 'application/octet-stream' }} />
                        {attachment.caption && <figcaption className="text-sm">{attachment.caption}</figcaption>}
                    </figure>
                ))}
            </div>
            {visible && <MessageActions align="start" copyText={text} messageElementId={elementId} />}
        </>
    )
}

export function HappyUserMessage() {
    const ctx = useHappyChatContext()
    const inExpandedGroup = useContext(HamletInputExpansion)?.grouped
    const { t } = useTranslation()
    const role = useAuiState((s) => s.message.role)
    const messageId = useAuiState((s) => s.message.id)
    const elementId = getConversationMessageAnchorId(messageId)
    const text = useAuiState((s) => {
        if (s.message.role !== 'user') return ''
        return s.message.content.find((part): part is TextMessagePart => part.type === 'text')?.text ?? ''
    })
    const status = useAuiState((s) => {
        if (s.message.role !== 'user') return undefined
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.status
    })
    const localId = useAuiState((s) => {
        if (s.message.role !== 'user') return null
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.localId ?? null
    })
    const attachments = useAuiState((s) => {
        if (s.message.role !== 'user') return undefined
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.attachments
    })
    const source = useAuiState(({ message }) => (message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined)?.hamlet)
    const isCliOutput = useAuiState((s) => {
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.kind === 'cli-output'
    })
    const steered = useAuiState(({ message }) => (
        message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
    )?.steered === true)
    const cliText = useAuiState((s) => {
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        if (custom?.kind !== 'cli-output') return ''
        return s.message.content.find((part): part is TextMessagePart => part.type === 'text')?.text ?? ''
    })
    if (role !== 'user') return null
    const canRetry = status === 'failed' && typeof localId === 'string' && Boolean(ctx.onRetryMessage)
    const onRetry = canRetry ? () => ctx.onRetryMessage!(localId) : undefined
    const showStatus = shouldShowMessageStatus(status)

    const history = ctx.metadata?.capabilities?.conversationHistory
    const hasNativePoint = typeof localId === 'string'
        && localId.length > 0
        && ctx.metadata?.conversationHistoryPoints?.[localId] === true
    const isLatestBoundary = ctx.isLatestCompletedBoundary?.(messageId) === true
    const showCurrentFork = Boolean(
        history?.forkCurrent
        && isLatestBoundary
        && !ctx.disabled
        && ctx.onForkConversation
    )
    const showHistoricalFork = Boolean(
        history?.forkAtMessage
        && hasNativePoint
        && !isLatestBoundary
        && !ctx.disabled
        && ctx.onForkConversation
    )
    const showFork = showCurrentFork || showHistoricalFork
    const showRewind = Boolean(
        history?.rewindToMessage
        && hasNativePoint
        && !ctx.disabled
        && ctx.onRewindConversation
    )

    if (source) {
        return (
            <MessagePrimitive.Root id={elementId} data-hamlet-message-role="user" data-hamlet-input={source.kind}
                className="happy-message flex flex-col items-start scroll-mt-4">
                <HamletInput key={messageId} source={source} text={text} elementId={elementId}
                    collapsible={ctx.hamletMain === true && !inExpandedGroup} />
            </MessagePrimitive.Root>
        )
    }

    if (isCliOutput) {
        return (
            <MessagePrimitive.Root
                id={elementId}
                data-hamlet-message-role="user"
                className="happy-message scroll-mt-4 px-1 min-w-0 max-w-full overflow-x-hidden"
            >
                <div className="ml-auto w-full max-w-[92%]">
                    <CliOutputBlock text={cliText} />
                    <MessageActions align="end" copyText={cliText} messageElementId={elementId} />
                </div>
            </MessagePrimitive.Root>
        )
    }

    const hasText = text.length > 0
    const hasAttachments = attachments && attachments.length > 0

    return (
        <MessagePrimitive.Root
            id={elementId}
            data-hamlet-message-role="user"
            className="happy-message flex flex-col items-end scroll-mt-4"
        >
            <div className={getUserBubbleClassName(status)}>
                <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                        {hasText ? <UserBubbleContent text={text} /> : null}
                        {hasAttachments ? <MessageAttachments attachments={attachments} /> : null}
                    </div>
                    {showStatus && (
                        <div className="happy-message-actions-first-line flex shrink-0 items-center gap-1">
                            {showStatus ? <MessageStatusIndicator status={status} onRetry={onRetry} /> : null}
                        </div>
                    )}
                </div>
                {steered ? (
                    <span
                        title={t('queuedMessages.steeredBadgeTitle')}
                        className="mt-1 inline-flex items-center gap-0.5 text-[10px] leading-none text-[var(--app-hint)]"
                    >
                        {t('queuedMessages.steeredBadge')}
                    </span>
                ) : null}
            </div>
            <MessageActions
                align="end"
                copyText={hasText ? text : undefined}
                messageElementId={elementId}
                showFork={showFork}
                showRewind={showRewind}
                historyActionPending={ctx.historyActionPending}
                onFork={showCurrentFork
                    ? () => ctx.onForkConversation!()
                    : showHistoricalFork && localId
                        ? () => ctx.onForkConversation!(localId)
                        : undefined}
                onRewind={showRewind && localId
                    ? () => ctx.onRewindConversation!(localId)
                    : undefined}
            />
        </MessagePrimitive.Root>
    )
}
