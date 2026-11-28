import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { workspacesOverlap, type GitWorkspace } from './contracts.ts'

const run = promisify(execFile)

async function git(path: string, args: string[], timeout = 6000) {
  const child = await run('git', ['-C', path, ...args], { encoding: 'utf8', timeout, windowsHide: true })
  return child.stdout.trim()
}

export async function gitWorktreeRoot(path: string) {
  try { return realpathSync(await git(path, ['rev-parse', '--show-toplevel'])) }
  catch { return null }
}

export async function inspectGit(path: string): Promise<GitWorkspace | null> {
  const root = await gitWorktreeRoot(path)
  if (!root) return null
  const [branch, head, refs] = await Promise.all([
    git(root, ['branch', '--show-current']),
    git(root, ['rev-parse', '--verify', 'HEAD']).catch(() => ''),
    git(root, ['for-each-ref', '--count=100', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes']),
  ])
  const bases = refs.split(/\r?\n/).filter(ref => ref && !ref.endsWith('/HEAD'))
  if (head) bases.unshift('HEAD')
  return { root, branch: branch || head.slice(0, 8), bases }
}

export async function createGitWorktree(source: string, parent: string, name: string, base: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) throw new Error('工作樹名稱限用 1 至 40 個小寫英數或連字號。')
  const info = await inspectGit(source)
  if (!info) throw new Error('這個專案沒有可用的 Git 儲存庫。')
  if (!info.bases.includes(base)) throw new Error('找不到基準分支，請重新開啟工作樹設定。')
  const destination = join(realpathSync(parent), `${basename(info.root) || 'worktree'}-${name}`)
  if (workspacesOverlap(info.root, destination)) throw new Error('請選擇目前工作樹以外的父資料夾。')
  if (existsSync(destination)) throw new Error('目的地資料夾已存在，請換一個名稱或位置。')
  try { await git(info.root, ['worktree', 'add', '-b', 'codex/' + name, '--', destination, base], 120000) }
  catch { throw new Error('Git 無法建立工作樹。請檢查基準分支、名稱和目的地權限。') }
  return realpathSync(destination)
}
