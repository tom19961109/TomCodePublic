import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createGitWorktree, gitWorktreeRoot, inspectGit } from '../src/desktop/git-worktrees.ts'

test('creates a Git worktree only in a fresh sibling path', async (context) => {
  const temporary = realpathSync(tmpdir())
  const parent = mkdtempSync(join(temporary, 'tomcode-git-'))
  context.after(() => {
    if (realpathSync(parent).startsWith(join(temporary, 'tomcode-git-'))) {
      rmSync(parent, { force: true, recursive: true })
    }
  })
  const source = join(parent, 'source')
  const nested = join(source, 'nested')
  mkdirSync(nested, { recursive: true })
  const git = (project: string, ...args: string[]) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  git(source, 'init', '-b', 'main')
  git(source, '-c', 'user.name=TomCode Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Fixture')

  assert.equal(await gitWorktreeRoot(nested), realpathSync(source))
  assert.deepEqual(await inspectGit(nested), { root: realpathSync(source), branch: 'main', bases: ['HEAD', 'refs/heads/main'] })
  await assert.rejects(createGitWorktree(nested, nested, 'inside', 'HEAD'), /工作樹以外/)
  await assert.rejects(createGitWorktree(nested, parent, 'invalid-ref', '--force'), /基準分支/)
  assert.equal(existsSync(join(parent, 'source-invalid-ref')), false)

  const worktree = await createGitWorktree(nested, parent, 'feature', 'refs/heads/main')
  assert.equal(worktree, realpathSync(join(parent, 'source-feature')))
  assert.equal(await gitWorktreeRoot(worktree), worktree)
  assert.equal(git(worktree, 'branch', '--show-current'), 'codex/feature')
  assert.equal(git(source, 'branch', '--show-current'), 'main')
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), git(source, 'rev-parse', 'HEAD'))
  await assert.rejects(createGitWorktree(nested, parent, 'feature', 'HEAD'), /已存在/)
})
