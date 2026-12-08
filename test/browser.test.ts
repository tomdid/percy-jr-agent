// The sandbox's browser and PR-image helpers in box/tools.mjs. The browser itself is not started
// here: the tests check the command line and the GitHub calls pr-image makes.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { parseArgs, run, MAX_RECORD_SECONDS } = await import(pathToFileURL(join(root, 'box', 'tools.mjs')).href)

test('browser screenshot and record read their options, with defaults', () => {
  assert.deepEqual(parseArgs(['browser', 'screenshot', 'example.com']), {
    command: 'browser', action: 'screenshot', url: 'https://example.com/', width: 1280, height: 800, wait: 1000, out: 'screenshot.png',
  })
  assert.deepEqual(parseArgs(['browser', 'record', 'https://example.com/a', '--scroll', '--seconds', '30', '--size', '1920x1080', '--click', 'Reject all', '--out', 'x.mp4']), {
    command: 'browser', action: 'record', url: 'https://example.com/a', scroll: true, seconds: 30, click: 'Reject all', out: 'x.mp4', width: 1920, height: 1080, wait: 1000,
  })
  assert.equal(parseArgs(['browser', 'screenshot', 'example.com', '--full-page']).fullPage, true)
  assert.equal(parseArgs(['browser', 'record', 'example.com']).seconds, 7)
})

test('browser refuses what it cannot do', () => {
  assert.ok(parseArgs(['browser']).error)
  assert.ok(parseArgs(['browser', 'click', 'example.com']).error)
  assert.ok(parseArgs(['browser', 'screenshot']).error)
  assert.ok(parseArgs(['browser', 'screenshot', 'a.com', 'b.com']).error)
  assert.ok(parseArgs(['browser', 'screenshot', 'javascript:alert(1)']).error)
  assert.ok(parseArgs(['browser', 'screenshot', 'a.com', '--scroll']).error, '--scroll is for record')
  assert.ok(parseArgs(['browser', 'screenshot', 'a.com', '--seconds', '3']).error)
  assert.ok(parseArgs(['browser', 'record', 'a.com', '--full-page']).error)
  assert.ok(parseArgs(['browser', 'record', 'a.com', '--seconds', String(MAX_RECORD_SECONDS + 1)]).error)
  assert.ok(parseArgs(['browser', 'record', 'a.com', '--seconds', '0']).error)
  assert.ok(parseArgs(['browser', 'record', 'a.com', '--scroll', '--script', 's.mjs']).error)
  assert.ok(parseArgs(['browser', 'record', 'a.com', '--size', 'big']).error)
  assert.ok(parseArgs(['browser', 'record', 'a.com', '--wait']).error)
})

test('pr-image takes one image and an optional repo', () => {
  assert.deepEqual(parseArgs(['pr-image', 'shot.png', '--repo', 'o/r']), { command: 'pr-image', path: 'shot.png', repo: 'o/r' })
  assert.deepEqual(parseArgs(['pr-image', 'shot.jpg']), { command: 'pr-image', path: 'shot.jpg' })
  assert.ok(parseArgs(['pr-image', 'clip.mp4']).error, 'videos go to Slack, not to the repo')
  assert.ok(parseArgs(['pr-image']).error)
  assert.ok(parseArgs(['pr-image', 'a.png', '--repo', 'not a repo']).error)
})

function fakeGitHub(branchExists: boolean) {
  const calls: { method: string; url: string; body?: any }[] = []
  const fetchImpl = async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET'
    calls.push({ method, url, ...(init.body ? { body: JSON.parse(init.body) } : {}) })
    const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (url.endsWith('/git/blobs')) return ok({ sha: 'blob1' }, 201)
    if (url.endsWith('/git/ref/heads/pr-media')) return branchExists ? ok({ object: { sha: 'parent1' } }) : ok({ message: 'Not Found' }, 404)
    if (url.endsWith('/git/commits/parent1')) return ok({ tree: { sha: 'tree0' } })
    if (url.endsWith('/git/trees')) return ok({ sha: 'tree1' }, 201)
    if (url.endsWith('/git/commits')) return ok({ sha: 'commit1' }, 201)
    if (url.endsWith('/git/refs') || url.endsWith('/git/refs/heads/pr-media')) return ok({}, 201)
    return ok({ message: 'unexpected' }, 500)
  }
  return { calls, fetchImpl }
}

test('pr-image makes the pr-media branch on first use and links the image by commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'primg-'))
  const file = join(dir, 'home page.png')
  writeFileSync(file, 'png')
  const { calls, fetchImpl } = fakeGitHub(false)
  const out = await run({ command: 'pr-image', path: file, repo: 'o/r' }, { env: { GH_TOKEN: 't' }, fetchImpl })
  assert.match(out, /!\[home-page\.png\]\(https:\/\/github\.com\/o\/r\/raw\/commit1\/\d{4}-\d\d-\d\d\/[a-z0-9]+-home-page\.png\)/)
  const commit = calls.find((c) => c.url.endsWith('/git/commits'))!
  assert.deepEqual(commit.body.parents, [], 'a new branch starts with no history from main')
  assert.equal(calls.find((c) => c.url.endsWith('/git/trees'))!.body.base_tree, undefined)
  assert.deepEqual(calls.at(-1), { method: 'POST', url: 'https://api.github.com/repos/o/r/git/refs', body: { ref: 'refs/heads/pr-media', sha: 'commit1' } })
})

test('pr-image adds to an existing pr-media branch without force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'primg-'))
  const file = join(dir, 'a.png')
  writeFileSync(file, 'png')
  const { calls, fetchImpl } = fakeGitHub(true)
  await run({ command: 'pr-image', path: file, repo: 'o/r' }, { env: { GH_TOKEN: 't' }, fetchImpl })
  assert.deepEqual(calls.find((c) => c.url.endsWith('/git/commits'))!.body.parents, ['parent1'])
  assert.equal(calls.find((c) => c.url.endsWith('/git/trees'))!.body.base_tree, 'tree0')
  assert.deepEqual(calls.at(-1), { method: 'PATCH', url: 'https://api.github.com/repos/o/r/git/refs/heads/pr-media', body: { sha: 'commit1' } })
})

test('pr-image needs GitHub to be on', async () => {
  await assert.rejects(run({ command: 'pr-image', path: 'a.png', repo: 'o/r' }, { env: {} }), /GH_TOKEN/)
})
