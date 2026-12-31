import { AGENT_MESSAGE_PAYLOAD_TYPE, isObject } from '@hamlet/protocol'
import type { Store } from '../store'

/** Older managed Runners sent the optional display title in place of fileName.
 * Restore the name for live messages, history and exports using the same grant as
 * the download route. Do not fetch bytes or rewrite stored messages. */
export function restoreDisplayMediaName(store: Store, sessionId: string, message: unknown): unknown {
    if (!isObject(message) || message.role !== 'agent') return message
    const content = message.content
    if (!isObject(content) || content.type !== AGENT_MESSAGE_PAYLOAD_TYPE) return message
    const data = content.data
    if (!isObject(data) || data.type !== 'generated-image' || data.title !== undefined
        || typeof data.imageId !== 'string' || !data.imageId.startsWith('hamlet:')) return message

    const asset = store.hamlet.attachment(data.imageId.slice('hamlet:'.length), sessionId)
    if (!asset || data.fileName === asset.name) return message
    return {
        ...message,
        content: { ...content, data: { ...data, fileName: asset.name, title: data.fileName } }
    }
}
