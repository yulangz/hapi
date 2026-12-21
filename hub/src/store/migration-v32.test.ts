import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './index'

test('v31 inbox events preserve text and images and start with no regular files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hamlet-v32-'))
    const path = join(dir, 'test.db')
    try {
        new Store(path).close()
        const legacy = new Database(path)
        legacy.exec(`
            ALTER TABLE hamlet_events DROP COLUMN files;
            INSERT INTO hamlet_events(source,event_key,kind,text,images)
            VALUES('sender','key','message','hello','[{"attachment_id":"pic"}]');
            PRAGMA user_version=31;
        `)
        legacy.close()
        new Store(path).close()
        const db = new Database(path, { readonly: true })
        try {
            expect(db.query('SELECT text, images, files FROM hamlet_events').get()).toEqual({
                text: 'hello', images: '[{"attachment_id":"pic"}]', files: '[]'
            })
        } finally {
            db.close()
        }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
