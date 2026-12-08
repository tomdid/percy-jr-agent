// When a deploy rebuilds the sandbox template (scripts/build-template-if-changed.mjs).
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { templateChange } = await import(pathToFileURL(join(root, 'scripts', 'build-template-if-changed.mjs')).href)

/** A fake git: `parent` says whether HEAD~1 exists (after `deepen` fetches, if given); `diff` is git diff's exit code. */
function fakeGit({ parent = true, deepen = false, diff = 0 }) {
  const calls: string[] = []
  let fetched = false
  const run = (...args: string[]) => {
    calls.push(args[0])
    if (args[0] === 'rev-parse') return { status: parent || (deepen && fetched) ? 0 : 1 }
    if (args[0] === 'fetch') return (fetched = true), { status: 0 }
    return { status: diff }
  }
  return { run, calls }
}

test('builds only when template/ changed', () => {
  assert.equal(templateChange(fakeGit({ diff: 0 }).run), 'same')
  assert.equal(templateChange(fakeGit({ diff: 1 }).run), 'changed')
})

test('a shallow clone fetches one more commit before it decides', () => {
  const g = fakeGit({ parent: false, deepen: true, diff: 1 })
  assert.equal(templateChange(g.run), 'changed')
  assert.ok(g.calls.includes('fetch'))
})

test('when it cannot tell, it says so, and the script builds', () => {
  assert.equal(templateChange(fakeGit({ parent: false }).run), 'unknown')
  assert.equal(templateChange(fakeGit({ diff: 128 }).run), 'unknown')
})
