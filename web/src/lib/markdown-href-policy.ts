/**
 * Fail-closed policy for scheme-less markdown hrefs in chat.
 *
 * Product rule (#1452): never paint a clickable control that SPA-404s.
 * Prefer session file preview when the target looks like a workspace file;
 * known in-app routes stay navigable; everything else path-like is inert text.
 */

import type { FileSession } from '@/lib/markdown-file-context'

export type MarkdownHrefDecision =
    | { action: 'navigate' }
    | { action: 'file'; path: string; sessionId?: string }
    | { action: 'inert' }

const STATIC_SPA_PATHS = new Set([
    '/',
    '/browse',
    '/share',
    '/sessions',
    '/settings',
    '/settings/general',
    '/settings/display',
    '/settings/chat',
    '/settings/voice',
    '/settings/voice/voices',
    '/settings/voice/advanced',
    '/settings/machines',
    '/settings/about',
    '/settings/storage',
    '/settings/usage',
])

// /sessions/<id> plus known children only (files | file | terminal).
const SESSION_SPA_PATH =
    /^\/sessions\/[^/]+(?:\/(?:files|file|terminal))?\/?$/

export function splitHrefMeta(href: string): { path: string; suffix: string } {
    const hashIdx = href.indexOf('#')
    const queryIdx = href.indexOf('?')
    let cut = -1
    if (hashIdx >= 0 && queryIdx >= 0) cut = Math.min(hashIdx, queryIdx)
    else if (hashIdx >= 0) cut = hashIdx
    else if (queryIdx >= 0) cut = queryIdx
    if (cut < 0) return { path: href, suffix: '' }
    return { path: href.slice(0, cut), suffix: href.slice(cut) }
}

function stripLineSuffix(value: string): string {
    return value.replace(/:\d+(?::\d+)?$/, '')
}

function isWindowsAbsolutePath(value: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(value)
}

// Explicit Markdown links already signal intent. Only prose autolinks need
// the conservative extension list in remark-file-path-links.
export function hasFileExtension(path: string): boolean {
    return /\.[^./\\:\s]+$/.test(stripLineSuffix(path))
}

export function isKnownSpaHref(
    href: string,
    options: { baseUrl?: string } = {}
): boolean {
    if (href.startsWith('#') || href.startsWith('?')) return true
    if (href.startsWith('//')) return false
    const { path: raw } = splitHrefMeta(href)
    const path = raw.replace(/\/+$/, '') || '/'
    const rawBase = options.baseUrl ?? (import.meta.env.BASE_URL as string | undefined) ?? '/'
    const base = rawBase === '/' ? '' : rawBase.replace(/\/+$/, '')
    const routePath =
        base && (path === base || path.startsWith(`${base}/`))
            ? path.slice(base.length) || '/'
            : path
    if (STATIC_SPA_PATHS.has(routePath)) return true
    return SESSION_SPA_PATH.test(routePath)
}

export function inferHomeDir(workspacePath: string): string | null {
    if (workspacePath === '/root' || workspacePath.startsWith('/root/')) return '/root'
    const posix = workspacePath.match(/^(\/(?:home|Users)\/[^/]+)/)
    if (posix) return posix[1]
    const win = workspacePath.match(/^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/i)
    if (win) return win[1]
    return null
}

export function expandTildePath(path: string, workspacePath: string | null | undefined): string | null {
    if (path !== '~' && !path.startsWith('~/')) return null
    if (!workspacePath) return null
    const home = inferHomeDir(workspacePath)
    if (!home) return null
    if (path === '~') return home
    const sep = home.includes('\\') && !home.includes('/') ? '\\' : '/'
    const rest = path.slice(2).replace(/\\/g, '/')
    if (sep === '\\') return `${home}\\${rest.replace(/\//g, '\\')}`
    return `${home}/${rest}`
}

/** Lexically resolve `.` / `..`; return null if `..` escapes above the root. */
export function resolveLexicalPath(absPath: string): string | null {
    const norm = absPath.replace(/\\/g, '/')
    const absolute = norm.startsWith('/')
    const drive = /^[A-Za-z]:/.exec(norm)
    const parts = norm.split('/')
    const out: string[] = []
    for (const part of parts) {
        if (part === '' || part === '.') continue
        if (drive && part === drive[0]) {
            out.push(part)
            continue
        }
        if (part === '..') {
            if (out.length === 0) return null
            // Do not pop a Windows drive root segment.
            if (out.length === 1 && /^[A-Za-z]:$/.test(out[0]!)) return null
            out.pop()
            continue
        }
        out.push(part)
    }
    if (absolute) return `/${out.join('/')}`
    if (drive) {
        const [root, ...rest] = out
        return rest.length === 0 ? `${root}\\` : `${root}\\${rest.join('\\')}`
    }
    return out.join('/')
}

export function isWithinWorkspace(absPath: string, workspacePath: string): boolean {
    const target = resolveLexicalPath(absPath)
    const root = resolveLexicalPath(workspacePath)
    if (!target || !root) return false
    const normTarget = target.replace(/\\/g, '/').replace(/\/+$/, '')
    const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
    // Windows filesystems are case-insensitive; compare folded when both sides
    // are drive-qualified so `c:\Users\…` matches `C:\Users\…`.
    const windows = isWindowsAbsolutePath(normTarget) && isWindowsAbsolutePath(normRoot)
    const comparableTarget = windows ? normTarget.toLowerCase() : normTarget
    const comparableRoot = windows ? normRoot.toLowerCase() : normRoot
    return comparableTarget === comparableRoot || comparableTarget.startsWith(`${comparableRoot}/`)
}

type LinkOptions = {
    workspacePath?: string | null
    sourceFile?: string
    machineId?: string
    sessions?: readonly FileSession[]
}

// Never send an escaping path to the current session. A sibling directory
// may already be accessible through another session on this same machine.
function resolveRelativeFile(path: string, options: LinkOptions): MarkdownHrefDecision {
    const source = options.sourceFile?.replaceAll('\\', '/') ?? ''
    const relative = source.slice(0, source.lastIndexOf('/') + 1) + path.replaceAll('\\', '/')
    const absolute = relative.startsWith('/') || isWindowsAbsolutePath(relative)
    if (!absolute && !relative.split('/').includes('..')) {
        const target = source ? resolveLexicalPath(relative) : relative
        return target ? { action: 'file', path: target } : { action: 'inert' }
    }
    const root = options.workspacePath
    if (!root) return { action: 'inert' }
    const target = resolveLexicalPath(absolute ? relative : root + '/' + relative)
    if (!target) return { action: 'inert' }
    if (isWithinWorkspace(target, root)) return { action: 'file', path: target }
    if (!options.machineId) return { action: 'inert' }

    let covering: { id: string; root: string } | undefined
    for (const { active, metadata, id } of options.sessions ?? []) {
        if (!active || !metadata?.path || metadata.machineId !== options.machineId) continue
        if (isWithinWorkspace(target, metadata.path) && (!covering || metadata.path.length > covering.root.length)) {
            covering = { id, root: metadata.path }
        }
    }
    return covering ? { action: 'file', path: target, sessionId: covering.id } : { action: 'inert' }
}

/**
 * Classify a scheme-less markdown href for the chat <A> renderer.
 *
 * Resolve against the source note or the chat workspace, when available.
 */
export function classifyNoSchemeHref(
    href: string,
    options: LinkOptions = {}
): MarkdownHrefDecision {
    const trimmed = href.trim()
    if (!trimmed) return { action: 'inert' }

    // Protocol-relative URLs keep browser navigation (existing policy).
    if (trimmed.startsWith('//')) return { action: 'navigate' }

    if (isKnownSpaHref(trimmed)) return { action: 'navigate' }

    const { path: rawPath } = splitHrefMeta(trimmed)
    // mdast→hast percent-encodes spaces etc.; compare against literal workspace.
    let decodedPath: string
    try {
        decodedPath = decodeURIComponent(rawPath)
    } catch {
        return { action: 'inert' }
    }
    const path = stripLineSuffix(decodedPath)
    if (!hasFileExtension(path) || path.includes('\0') || path.startsWith('\\') || path.startsWith('//')) {
        return { action: 'inert' }
    }
    const windows = isWindowsAbsolutePath(path)
    if ((windows ? path.slice(2) : path).includes(':')) return { action: 'inert' }
    if (!windows && !path.startsWith('/') && !path.startsWith('~/')) {
        return resolveRelativeFile(path, options)
    }

    const root = options.workspacePath
    const expanded = path.startsWith('~/') ? expandTildePath(path, root) : path
    const target = expanded && resolveLexicalPath(expanded)
    if (!root || !target || !isWithinWorkspace(target, root)) return { action: 'inert' }
    return { action: 'file', path: target }
}
