import assert from 'node:assert/strict'
import test from 'node:test'
import { workspacesOverlap } from '../src/desktop/contracts.ts'

test('locks the same or nested Windows working directory', () => {
  assert.equal(workspacesOverlap('D:\\Projects\\Site', 'd:/projects/site/'), true)
  assert.equal(workspacesOverlap('D:\\Projects', 'D:\\Projects\\Site'), true)
  assert.equal(workspacesOverlap('D:\\Projects\\Site', 'D:\\Projects'), true)
  assert.equal(workspacesOverlap('D:\\', 'D:\\Projects\\Site'), true)
  assert.equal(workspacesOverlap('\\\\server\\share', '\\\\server\\share\\nested'), true)
})

test('permits independent workspaces even when folder names share a prefix', () => {
  assert.equal(workspacesOverlap('D:\\Projects\\Site', 'D:\\Projects\\Site-Next'), false)
  assert.equal(workspacesOverlap('D:\\Projects', 'C:\\Projects'), false)
  assert.equal(workspacesOverlap('\\\\server\\share', '\\\\server\\shared'), false)
})
