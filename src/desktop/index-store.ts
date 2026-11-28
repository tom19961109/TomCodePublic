import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import type { ApprovalMode, CachedValue, Conversation, Message, Project, Workspace } from './contracts'
import version from '../../version.json'

const retentionMs = 7 * 24 * 60 * 60 * 1000

export class IndexStore {
  private db: DatabaseSync

  constructor(private readonly root: string) {
    const directory = join(root, 'data')
    mkdirSync(directory, { recursive: true })
    this.db = new DatabaseSync(join(directory, 'tomcode.sqlite'))
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, profileId TEXT NOT NULL, projectId TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, updatedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS carried_messages (threadId TEXT PRIMARY KEY REFERENCES threads(id), messages TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS temporary_data (key TEXT PRIMARY KEY, value TEXT NOT NULL, savedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
    `)
    this.pruneTemporary()
  }

  workspace(detected: string): Workspace {
    const directory = join(this.root, 'profiles')
    mkdirSync(directory, { recursive: true })
    return {
      version: version.version,
      profiles: readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.name))
        .map((entry) => ({
          id: entry.name,
          name: this.setting('profileName:' + entry.name) || entry.name,
          approvalMode: this.approvalMode(entry.name),
        })),
      projects: this.db.prepare('SELECT id, name, path FROM projects ORDER BY name').all() as unknown as Project[],
      threads: this.db.prepare('SELECT id, profileId, projectId, title, updatedAt FROM threads ORDER BY updatedAt DESC').all() as unknown as Conversation[],
      executable: this.setting('executable') || detected,
    }
  }

  setting(key: string): string {
    return (this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value as string | undefined) || ''
  }

  saveSetting(key: string, value: string) {
    this.db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
  }

  private approvalMode(profile: string): ApprovalMode {
    const mode = this.setting('approvalMode:' + profile)
    return mode === 'auto' || mode === 'full' ? mode : 'ask'
  }

  pruneTemporary(now = Date.now()) {
    this.db.prepare('DELETE FROM temporary_data WHERE expiresAt <= ?').run(now)
  }

  temporary<T>(key: string): CachedValue<T> | null {
    this.pruneTemporary()
    const row = this.db.prepare('SELECT value, savedAt, expiresAt FROM temporary_data WHERE key = ?').get(key)
    return row ? { value: JSON.parse(String(row.value)) as T, savedAt: Number(row.savedAt), expiresAt: Number(row.expiresAt) } : null
  }

  saveTemporary<T>(key: string, value: T): CachedValue<T> {
    const savedAt = Date.now()
    this.pruneTemporary(savedAt)
    const expiresAt = savedAt + retentionMs
    this.db.prepare(`INSERT INTO temporary_data VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, savedAt=excluded.savedAt, expiresAt=excluded.expiresAt`)
      .run(key, JSON.stringify(value), savedAt, expiresAt)
    return { value, savedAt, expiresAt }
  }

  addProject(path: string) {
    const id = createHash('sha256').update(path.toLowerCase()).digest('hex')
    this.db.prepare('INSERT OR IGNORE INTO projects VALUES (?, ?, ?)').run(id, basename(path) || path, path)
  }

  project(id: string): Project {
    const project = this.db.prepare('SELECT id, name, path FROM projects WHERE id = ?').get(id)
    if (!project) throw new Error('找不到專案。')
    return project as unknown as Project
  }

  thread(id: string): Conversation {
    const thread = this.db.prepare('SELECT id, profileId, projectId, title, updatedAt FROM threads WHERE id = ?').get(id)
    if (!thread) throw new Error('找不到對話。')
    return thread as unknown as Conversation
  }

  addThread(conversation: Conversation, messages?: Message[]) {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(conversation.id, conversation.profileId, conversation.projectId, conversation.title, conversation.updatedAt)
      if (messages) {
        this.db.prepare('INSERT INTO carried_messages VALUES (?, ?)').run(conversation.id, JSON.stringify(messages))
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  carriedMessages(id: string): Message[] {
    const { messages } = this.db.prepare('SELECT messages FROM carried_messages WHERE threadId = ?').get(id) ?? {}
    return typeof messages === 'string' ? JSON.parse(messages) as Message[] : []
  }

  markUpdated(id: string) {
    this.db.prepare('UPDATE threads SET updatedAt = ? WHERE id = ?').run(Date.now(), id)
  }

  touch(thread: Conversation, prompt: string) {
    const title = thread.title === '新對話' ? prompt.replace(/\s+/g, ' ').slice(0, 56) : thread.title
    this.db.prepare('UPDATE threads SET title = ?, updatedAt = ? WHERE id = ?').run(title, Date.now(), thread.id)
  }
}
