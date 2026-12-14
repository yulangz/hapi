import { createContext } from 'react'
import type { SessionSummary } from '@/types/api'

export type FileSession = Pick<SessionSummary, 'id' | 'active' | 'metadata'>

export const MarkdownFileContext = createContext<{
    sessions: readonly FileSession[]
    source?: { sessionId: string; path: string }
} | null>(null)
