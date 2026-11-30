import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {mkdirSync, lstatSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {Binding, Turn} from './types.ts';
import {ChannelError} from './diagnostics.ts';

export interface Notification {id: string; projectId: string; text: string}
type NotificationState = 'queued' | 'unconfirmed' | 'delivered' | 'rejected';

export interface SavedTurn extends Turn {state: 'unknown' | 'accepted' | 'completed'; notice?: string}

export class ChannelStore {
    private readonly db: DatabaseSync;
    private readonly lock?: DatabaseSync;

    constructor(directory: string, private readonly key: Buffer, role: 'receiver' | 'producer' | 'reader' = 'receiver') {
        if (key.length !== 32) throw new ChannelError('CHANNEL_KEY_INVALID', '需要 32 字节状态密钥。');
        mkdirSync(directory, {mode: 0o700, recursive: true});
        const info = lstatSync(directory);
        if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.())
            throw new ChannelError('CHANNEL_STATE_PERMISSIONS', '状态目录须由当前用户所有，权限为 0700。');
        if (role === 'receiver') this.lock = new DatabaseSync(join(directory, 'owner.sqlite'), {timeout: 0});
        try {
            this.lock?.exec('BEGIN IMMEDIATE');
            this.db = new DatabaseSync(join(directory, 'channel.sqlite'), {timeout: 3000, readOnly: role === 'reader'});
            if (role === 'receiver') {
                try {this.initialize();} catch (error) {this.db.close(); throw error;}
            }
        } catch (error) {this.lock?.close(); throw error;}
    }

    private initialize() {
        this.db.exec(`
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS inbound (id TEXT PRIMARY KEY, received INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, data TEXT NOT NULL, state TEXT NOT NULL, notice TEXT, created INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, data BLOB NOT NULL, state TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS notification_state ON notifications(state);
        `);
    }

    close() {try {this.db.close();} finally {this.lock?.close();}}

    get<T>(key: string): T | undefined {
        const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
        if (!row) return undefined;
        return this.decrypt<T>(key, row.value as Uint8Array);
    }

    private decrypt<T>(key: string, bytes: Uint8Array): T {
        const data = Buffer.from(bytes);
        const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
        decipher.setAAD(Buffer.from(key));
        decipher.setAuthTag(data.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')) as T;
    }

    private encrypt(key: string, value: unknown) {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', this.key, iv);
        cipher.setAAD(Buffer.from(key));
        const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]);
    }

    put(key: string, value: unknown): void {
        this.db.prepare('INSERT INTO kv VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run(key, this.encrypt(key, value));
    }

    pair(credentials: unknown, target: string, binding: Binding, preferences?: unknown) {
        this.transaction(() => {
            this.put('wechat', credentials);
            this.put('target', target);
            this.binding = binding;
            this.put('context', null);
            if (preferences) this.put('preferences', preferences);
        });
    }

    updatePreferences(binding: Binding, preferences: unknown) {
        this.transaction(() => {
            if (this.binding?.projectId !== binding.projectId) this.put('sessionChoices', null);
            this.binding = binding;
            this.put('preferences', preferences);
        });
    }

    unlink() {
        this.transaction(() => {
            this.db.prepare("DELETE FROM kv WHERE key IN ('wechat','target','binding','context','confirmation','cursor','preferences','menuSeen','sessionChoices')").run();
            this.db.prepare("UPDATE turns SET state = 'completed' WHERE state != 'completed'").run();
            this.db.prepare("UPDATE notifications SET state = 'rejected' WHERE state = 'queued'").run();
        });
    }

    get binding() {return this.get<Binding | null>('binding') ?? undefined;}
    set binding(binding: Binding | undefined) {this.put('binding', binding ?? null);}
    get cursor() {return this.get<string>('cursor') ?? '';}
    set cursor(cursor: string) {this.put('cursor', cursor);}

    claim(id: string, context: string): boolean {
        return this.transaction(() => {
            const fresh = !!this.db.prepare('INSERT OR IGNORE INTO inbound VALUES (?, ?)').run(id, Date.now()).changes;
            if (fresh) this.put('context', context);
            return fresh;
        });
    }

    private transaction<T>(work: () => T): T {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = work();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {this.db.exec('ROLLBACK'); throw error;}
    }

    begin(turn: Turn) {
        this.db.prepare("INSERT INTO turns VALUES (?, ?, 'unknown', NULL, ?)").run(turn.id, JSON.stringify(turn), Date.now());
    }

    accepted(id: string) {this.db.prepare("UPDATE turns SET state = 'accepted' WHERE id = ?").run(id);}
    complete(id: string) {this.db.prepare("UPDATE turns SET state = 'completed' WHERE id = ?").run(id);}
    notice(id: string, text: string) {this.db.prepare('UPDATE turns SET notice = ? WHERE id = ?').run(text, id);}

    turn(id: string): SavedTurn | undefined {
        const row = this.db.prepare('SELECT data, state, notice FROM turns WHERE id = ?').get(id);
        return row && decodeTurn(row);
    }

    enqueue(notice: Notification) {
        this.db.prepare("INSERT OR IGNORE INTO notifications VALUES (?, ?, 'queued')")
            .run(notice.id, this.encrypt('notification:' + notice.id, notice));
        const saved = this.notification(notice.id);
        if (!saved || saved.notice.projectId !== notice.projectId || saved.notice.text !== notice.text)
            throw new ChannelError('CHANNEL_NOTICE_ID_CONFLICT', '该通知 ID 已用于其他内容。');
        return saved.state;
    }

    notification(id: string) {
        const row = this.db.prepare('SELECT data, state FROM notifications WHERE id = ?').get(id);
        return row && {notice: this.decrypt<Notification>('notification:' + id, row.data as Uint8Array), state: row.state as NotificationState};
    }

    notifications(limit: number): string[] {
        return this.db.prepare("SELECT id FROM notifications WHERE state = 'queued' ORDER BY rowid LIMIT ?")
            .all(limit).map(row => String(row.id));
    }

    notificationState(id: string, state: NotificationState) {
        this.db.prepare('UPDATE notifications SET state = ? WHERE id = ?').run(state, id);
    }

    pending(projects: string[]): SavedTurn[] {
        return this.db.prepare(`SELECT data, state, notice FROM turns
            WHERE (state = 'accepted' OR (state = 'unknown' AND created > ?))
            AND json_extract(data, '$.projectId') IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
            .all(Date.now() - 600_000, JSON.stringify(projects)).map(decodeTurn);
    }
}

function decodeTurn(row: Record<string, unknown>): SavedTurn {
    return {...JSON.parse(String(row.data)), state: row.state, notice: row.notice ?? undefined};
}
