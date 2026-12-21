import { extname } from 'node:path'

function truncateUtf8(text: string, maxBytes: number): string {
    let result = ''
    let bytes = 0
    for (const character of text) {
        const characterBytes = Buffer.byteLength(character)
        if (bytes + characterBytes > maxBytes) break
        result += character
        bytes += characterBytes
    }
    return result
}

export function fitFilenameToBytes(filename: string, maxBytes: number): string {
    const extension = extname(filename)
    const extensionBytes = Buffer.byteLength(extension)
    if (extension && extensionBytes <= maxBytes) {
        const stem = filename.slice(0, -extension.length)
        return `${truncateUtf8(stem, maxBytes - extensionBytes)}${extension}`
    }
    return truncateUtf8(filename, maxBytes) || 'upload'
}
