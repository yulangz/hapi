import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { useTranslation } from '@/lib/use-translation'
import { queryKeys } from '@/lib/query-keys'
import { ConfirmDialog } from './ui/ConfirmDialog'

export function MainAgentHandoff({ api, sessionId, isMain, onOpen }: {
    api: ApiClient
    sessionId: string
    isMain: boolean
    onOpen?: (id: string) => void | Promise<void>
}) {
    const { t } = useTranslation()
    const client = useQueryClient()
    const [dialog, setDialog] = useState<'start' | 'cancel' | null>(null)
    const [pending, setPending] = useState(false)
    const key = ['main-handoff', sessionId] as const
    const { data, isError, refetch } = useQuery({
        queryKey: key,
        queryFn: () => api.mainHandoff(sessionId),
        refetchInterval: query => {
            const state = query.state.data?.state
            return state === 'preparing' || state === 'delivering' ? 2500 : false
        },
    })
    if (!isMain && (!data || data.state === 'idle')) return null
    const cancel = dialog === 'cancel'
    const label = isError ? 'retry'
        : data?.state === 'received' ? 'open'
        : data?.state === 'delivering' ? 'delivering' : data?.state === 'preparing' ? 'preparing' : 'start'
    return (
        <>
            <button type="button"
                className="shrink-0 cursor-pointer rounded-lg border border-blue-700 bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:cursor-wait disabled:opacity-70 dark:border-blue-400"
                title={data?.state === 'incomplete' ? t('hamlet.handoff.incomplete') : undefined}
                disabled={!isError && (!data || label === 'delivering' || pending)}
                onClick={() => {
                    if (isError) void refetch()
                    else if (data?.state === 'received') void onOpen?.(data.agent_id)
                    else setDialog(label === 'preparing' ? 'cancel' : 'start')
                }}>
                {t(`hamlet.handoff.${label}`)}
            </button>
            <ConfirmDialog isOpen={!!dialog} onClose={() => setDialog(null)} isPending={pending}
                title={t(cancel ? 'hamlet.handoff.cancelTitle' : 'hamlet.handoff.title')}
                description={t(cancel ? 'hamlet.handoff.cancelBody' : 'hamlet.handoff.body')}
                confirmLabel={t(cancel ? 'hamlet.handoff.cancel' : 'hamlet.handoff.start')}
                confirmingLabel={t(cancel ? 'hamlet.handoff.cancel' : 'hamlet.handoff.start')}
                onConfirm={async () => {
                    setPending(true)
                    try {
                        await client.cancelQueries({ queryKey: key })
                        const result = await api.mainHandoff(sessionId, cancel ? 'DELETE' : 'POST')
                        client.setQueryData(key, result)
                        void client.invalidateQueries({ queryKey: queryKeys.sessions })
                    } finally {
                        setPending(false)
                        void refetch()
                    }
                }} />
        </>
    )
}
