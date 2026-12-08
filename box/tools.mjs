#!/usr/bin/env node
// Claude's tools for its own Slack thread. Claude runs them with Bash:
//
//   node ~/.agent/tools.mjs upload <file> [--title "Title"] [--comment "A line about it"]
//   node ~/.agent/tools.mjs canvas <markdown-file> --title "Title"
//   node ~/.agent/tools.mjs search "<question or words>" [--limit 10]
//   node ~/.agent/tools.mjs routine create --cron "0 9 * * 1" [--tz Europe/London] [--model sonnet] --prompt "What to do"
//   node ~/.agent/tools.mjs routine list | pause <id> | resume <id> | delete <id>
//   node ~/.agent/tools.mjs follow-pr <PR link> | unfollow-pr <PR link>
//   node ~/.agent/tools.mjs code-channel create "<name>" | post <C…> "<text>" | status <C…> <status>
//   node ~/.agent/tools.mjs code-channel view <C…> <file> [--type html|diff|block_kit] [--name "Tab"] [--key k]
//   node ~/.agent/tools.mjs code-channel archive <C…> | summary "<text>"
//   node ~/.agent/tools.mjs browser screenshot <url> [--out f.png] [--full-page] [--size 1280x800] [--click "Text"] [--script f.mjs]
//   node ~/.agent/tools.mjs browser record <url> [--seconds 7] [--scroll] [--out f.mp4] [--size 1280x800] [--click "Text"] [--script f.mjs]
//   node ~/.agent/tools.mjs pr-image <png/jpg/gif> [--repo owner/repo]
//
// browser drives the headless Chromium that template/Dockerfile installs with Playwright. It runs
// in the sandbox only: no Worker call and no token. record keeps only what happens after the page
// has loaded and writes an H.264 mp4, which Slack plays inline.
//
// pr-image commits an image to the repo's `pr-media` branch (made on first use, never merged) and
// prints the Markdown that shows it in a PR description. It needs GitHub to be on for the turn.
//
// code-channel drives a Slack code channel (beta). There is no delete. A turn inside a code channel
// cannot open another one. If Slack says the feature is off, the thread is told once and the
// command says to keep working in the thread (src/code-channels.ts).
//
// follow-pr makes GitHub wake THIS thread when the PR's CI fails or a person reviews or comments on
// it, until it is merged or closed. Only PRs this bot opened can be followed (src/pr-follow.ts).
//
// routine works on THIS channel's routines only: the Worker takes the channel from the token. Each
// run posts a new thread in the channel and starts a turn there (src/routines.ts).
//
// search reads PUBLIC channels only: the Worker asks Slack for public channels and drops anything
// else before it answers (src/search.ts).
//
// Each calls a Worker door with this turn's `tools` token (AGENT_TOOLS_TOKEN). The Worker holds the
// Slack token and picks the channel and thread from the token, so these can only post into the
// thread this sandbox belongs to. The token cannot deliver the turn's answer or stop the turn.

import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

export const USAGE = [
  'Usage:',
  '  node ~/.agent/tools.mjs upload <file> [--title "Title"] [--comment "A line about it"]',
  '  node ~/.agent/tools.mjs canvas <markdown-file> --title "Title"',
  '  node ~/.agent/tools.mjs search "<question or words>" [--limit 10]',
  '  node ~/.agent/tools.mjs routine create --cron "0 9 * * 1" [--tz Europe/London] [--model sonnet] --prompt "What to do"',
  '  node ~/.agent/tools.mjs routine list',
  '  node ~/.agent/tools.mjs routine pause|resume|delete <id>',
  '  node ~/.agent/tools.mjs follow-pr <PR link>',
  '  node ~/.agent/tools.mjs unfollow-pr <PR link>',
  '  node ~/.agent/tools.mjs code-channel create "<name>"',
  '  node ~/.agent/tools.mjs code-channel post <channel id> "<text>"',
  '  node ~/.agent/tools.mjs code-channel view <channel id> <file> [--type html|diff|block_kit] [--name "Tab"] [--key key] [--base main] [--head branch]',
  '  node ~/.agent/tools.mjs code-channel status <channel id> processing|active|suspended',
  '  node ~/.agent/tools.mjs code-channel archive <channel id>',
  '  node ~/.agent/tools.mjs code-channel summary "<text>"',
  '  node ~/.agent/tools.mjs browser screenshot <url> [--out file.png] [--full-page] [--size 1280x800] [--click "Text"] [--wait ms] [--script file.mjs]',
  `  node ~/.agent/tools.mjs browser record <url> [--seconds 7] [--scroll] [--out file.mp4] [--size 1280x800] [--click "Text"] [--wait ms] [--script file.mjs]`,
  '  node ~/.agent/tools.mjs pr-image <image file> [--repo owner/repo]',
].join('\n')

const CODE_ACTIONS = ['create', 'post', 'view', 'status', 'archive', 'summary']
const VIEW_FLAGS = { '--type': 'type', '--name': 'tab', '--key': 'key', '--base': 'base', '--head': 'head' }

/** `code-channel <action> ...`: the Worker checks the channel ids, the sizes and the fields. */
function parseCodeChannel(rest) {
  const [action, ...args] = rest
  if (!CODE_ACTIONS.includes(action)) {
    return { error: action ? `unknown code-channel action ${action}; the actions are ${CODE_ACTIONS.join(', ')}` : `code-channel needs an action: ${CODE_ACTIONS.join(', ')}` }
  }
  const flags = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const name = VIEW_FLAGS[args[i]]
    if (name && action === 'view') {
      if (i + 1 >= args.length) return { error: `${args[i]} needs a value` }
      flags[name] = args[++i]
    } else if (args[i].startsWith('--')) {
      return { error: `unknown option ${args[i]} for code-channel ${action}` }
    } else {
      positional.push(args[i])
    }
  }
  const want = { create: ['name'], post: ['channel', 'text'], view: ['channel', 'path'], status: ['channel', 'status'], archive: ['channel'], summary: ['text'] }[action]
  if (positional.length !== want.length) return { error: `code-channel ${action} takes ${want.join(' and ')}; quote text` }
  const out = { command: 'code-channel', action }
  want.forEach((key, i) => (out[key] = positional[i]))
  if (action === 'view') {
    if (flags.type && !['html', 'diff', 'block_kit'].includes(flags.type)) return { error: '--type is html, diff or block_kit' }
    Object.assign(out, flags)
  }
  return out
}

/** The tab the Worker gets: a block_kit file is a JSON array of blocks (or `{ "blocks": [...] }`). */
export function viewFrom(cmd, fileText) {
  const view = { type: cmd.type ?? 'html' }
  if (cmd.tab) view.name = cmd.tab
  if (cmd.key) view.view_key = cmd.key
  if (view.type === 'block_kit') {
    let parsed
    try {
      parsed = JSON.parse(fileText)
    } catch {
      throw new Error(`${cmd.path} is not JSON; a block_kit tab is a JSON array of blocks`)
    }
    view.blocks = Array.isArray(parsed) ? parsed : parsed?.blocks
    return view
  }
  view.content = fileText
  if (view.type === 'diff') {
    if (cmd.base) view.base_branch = cmd.base
    if (cmd.head) view.head_branch = cmd.head
  }
  return view
}

const ROUTINE_FLAGS = { '--cron': 'cron', '--tz': 'timezone', '--model': 'model', '--prompt': 'prompt' }

/** `routine <action> ...`: the Worker checks the cron, the time zone and the model. */
function parseRoutine(rest) {
  const [action, ...args] = rest
  if (!['create', 'list', 'pause', 'resume', 'delete'].includes(action)) {
    return { error: action ? `unknown routine action ${action}` : 'routine needs an action: create, list, pause, resume or delete' }
  }
  const flags = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const name = ROUTINE_FLAGS[args[i]]
    if (name) {
      if (i + 1 >= args.length) return { error: `${args[i]} needs a value` }
      flags[name] = args[++i]
    } else if (args[i].startsWith('--')) {
      return { error: `unknown option ${args[i]}` }
    } else {
      positional.push(args[i])
    }
  }
  if (action === 'create') {
    if (positional.length) return { error: 'routine create takes only --cron, --tz, --model and --prompt; quote each value' }
    if (!flags.cron) return { error: 'routine create needs --cron, such as "0 9 * * 1" (Mondays 9:00)' }
    if (!flags.prompt?.trim()) return { error: 'routine create needs --prompt: what to do on each run' }
    return { command: 'routine', action, ...flags }
  }
  if (Object.keys(flags).length) return { error: `routine ${action} takes no options` }
  if (action === 'list') {
    if (positional.length) return { error: 'routine list takes nothing else' }
    return { command: 'routine', action }
  }
  if (positional.length !== 1) return { error: `routine ${action} takes one routine id` }
  return { command: 'routine', action, id: positional[0] }
}

export const MAX_RECORD_SECONDS = 120
const BROWSER_FLAGS = { '--out': 'out', '--size': 'size', '--click': 'click', '--wait': 'wait', '--script': 'script', '--seconds': 'seconds' }

/** `browser screenshot|record <url> ...`. Runs in the sandbox; nothing here reaches the Worker. */
function parseBrowser(rest) {
  const [action, ...args] = rest
  if (action !== 'screenshot' && action !== 'record') return { error: 'browser needs an action: screenshot or record' }
  const out = { command: 'browser', action }
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const name = BROWSER_FLAGS[args[i]]
    if (name) {
      if (i + 1 >= args.length) return { error: `${args[i]} needs a value` }
      out[name] = args[++i]
    } else if (args[i] === '--full-page' && action === 'screenshot') out.fullPage = true
    else if (args[i] === '--scroll' && action === 'record') out.scroll = true
    else if (args[i].startsWith('--')) return { error: `unknown option ${args[i]} for browser ${action}` }
    else positional.push(args[i])
  }
  if (positional.length !== 1) return { error: `browser ${action} takes one URL` }
  let url
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(positional[0]) ? positional[0] : `https://${positional[0]}`)
  } catch {
    return { error: `${positional[0]} is not a URL` }
  }
  if (!['http:', 'https:', 'file:'].includes(url.protocol)) return { error: 'the URL must be http, https or file' }
  out.url = url.href
  const size = /^(\d{3,4})x(\d{3,4})$/.exec(out.size ?? '1280x800')
  if (!size) return { error: '--size is WIDTHxHEIGHT, such as 1280x800' }
  out.width = Number(size[1])
  out.height = Number(size[2])
  delete out.size
  out.wait = out.wait === undefined ? 1000 : Number(out.wait)
  if (!Number.isInteger(out.wait) || out.wait < 0 || out.wait > 60000) return { error: '--wait is milliseconds, 0 to 60000' }
  if (action === 'screenshot') {
    if (out.seconds !== undefined) return { error: 'browser screenshot takes no --seconds' }
    out.out ??= 'screenshot.png'
  } else {
    out.seconds = out.seconds === undefined ? 7 : Number(out.seconds)
    if (!(out.seconds > 0 && out.seconds <= MAX_RECORD_SECONDS)) return { error: `--seconds is more than 0 and at most ${MAX_RECORD_SECONDS}` }
    if (out.scroll && out.script) return { error: 'use --scroll or --script, not both; a script can scroll itself' }
    out.out ??= 'recording.mp4'
  }
  return out
}

/** Reads the command line. Returns the command, or `{ error }` with what is wrong. */
export function parseArgs(argv) {
  const [command, ...rest] = argv
  if (command === 'browser') return parseBrowser(rest)
  if (command === 'pr-image') {
    const positional = []
    let repo
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--repo') {
        if (i + 1 >= rest.length) return { error: '--repo needs a value' }
        repo = rest[++i]
      } else if (rest[i].startsWith('--')) return { error: `unknown option ${rest[i]} for pr-image` }
      else positional.push(rest[i])
    }
    if (positional.length !== 1) return { error: 'pr-image takes one image file' }
    if (!/\.(png|jpe?g|gif|webp)$/i.test(positional[0])) return { error: 'pr-image takes a .png, .jpg, .gif or .webp; post videos to Slack and link them' }
    if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: '--repo is owner/repo' }
    return { command, path: positional[0], ...(repo ? { repo } : {}) }
  }
  if (command === 'routine') return parseRoutine(rest)
  if (command === 'code-channel') return parseCodeChannel(rest)
  if (command === 'follow-pr' || command === 'unfollow-pr') {
    // The Worker checks the link; here only its shape.
    if (rest.length !== 1 || rest[0].startsWith('--')) return { error: `${command} takes one PR link, such as https://github.com/owner/repo/pull/12` }
    return { command, pr: rest[0] }
  }
  const flags = {}
  const positional = []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--title' || arg === '--comment' || arg === '--limit') {
      if (i + 1 >= rest.length) return { error: `${arg} needs a value` }
      flags[arg.slice(2)] = rest[++i]
    } else if (arg.startsWith('--')) {
      return { error: `unknown option ${arg}` }
    } else {
      positional.push(arg)
    }
  }
  if (command !== 'search' && flags.limit !== undefined) return { error: `${command ?? 'that'} takes no --limit` }
  if (command === 'search') {
    if (positional.length !== 1 || !positional[0].trim()) return { error: 'search takes one query; quote it' }
    if (flags.title || flags.comment) return { error: 'search takes only --limit' }
    if (flags.limit === undefined) return { command, query: positional[0] }
    const limit = Number(flags.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) return { error: '--limit must be a whole number from 1 to 20' }
    return { command, query: positional[0], limit }
  }
  if (command === 'upload') {
    if (positional.length !== 1) return { error: 'upload takes one file' }
    return { command, path: positional[0], title: flags.title, comment: flags.comment }
  }
  if (command === 'canvas') {
    if (positional.length !== 1) return { error: 'canvas takes one markdown file' }
    if (!flags.title) return { error: 'canvas needs --title' }
    if (flags.comment) return { error: 'canvas takes no --comment' }
    return { command, path: positional[0], title: flags.title }
  }
  return { error: command ? `unknown command ${command}` : 'no command' }
}

/** Runs one parsed command against the Worker. Returns what to print; throws with the reason. */
export async function run(cmd, { env = process.env, fetchImpl = fetch } = {}) {
  if (cmd.command === 'browser') return runBrowser(cmd)
  if (cmd.command === 'pr-image') return prImage(cmd, { env, fetchImpl })
  if (!env.AGENT_API_URL || !env.AGENT_TOOLS_TOKEN || !env.TURN_ID) {
    throw new Error('these tools only work inside a turn (AGENT_API_URL, AGENT_TOOLS_TOKEN and TURN_ID are not set)')
  }
  const auth = { authorization: `Bearer ${env.AGENT_TOOLS_TOKEN}`, 'x-turn-id': env.TURN_ID }

  if (cmd.command === 'upload') {
    const size = statSync(cmd.path).size
    const res = await fetchImpl(new URL('/sandbox/upload', env.AGENT_API_URL), {
      method: 'POST',
      headers: {
        ...auth,
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        // Headers carry only ASCII, and a name or comment can be anything; the Worker decodes them.
        'x-filename': encodeURIComponent(basename(cmd.path)),
        ...(cmd.title ? { 'x-title': encodeURIComponent(cmd.title) } : {}),
        ...(cmd.comment ? { 'x-comment': encodeURIComponent(cmd.comment) } : {}),
      },
      body: readFileSync(cmd.path),
    })
    const out = await answer(res)
    return `Posted ${basename(cmd.path)} in the thread${out.permalink ? `: ${out.permalink}` : '.'}`
  }

  if (cmd.command === 'search') {
    const res = await fetchImpl(new URL('/sandbox/search', env.AGENT_API_URL), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: env.TURN_ID, query: cmd.query, ...(cmd.limit ? { limit: cmd.limit } : {}) }),
    })
    const out = await answer(res)
    return formatResults(cmd.query, Array.isArray(out.results) ? out.results : [])
  }

  if (cmd.command === 'routine') {
    const { command, ...fields } = cmd
    const res = await fetchImpl(new URL('/sandbox/routines', env.AGENT_API_URL), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: env.TURN_ID, ...fields }),
    })
    const out = await answer(res)
    if (cmd.action === 'list') return formatRoutines(Array.isArray(out.routines) ? out.routines : [])
    if (cmd.action === 'delete') return `Deleted routine ${cmd.id}. It will not run again.`
    const r = out.routine ?? {}
    if (cmd.action === 'create') {
      return [
        `Made routine ${r.id}: \`${r.cron}\` in ${r.timezone}${r.model ? `, on ${r.model}` : ''}.`,
        `Next run: ${r.nextRun ?? 'never'}. Each run posts a new thread in this channel.`,
        `Tell the person the schedule in words and the time zone, and that \`routine pause ${r.id}\` or \`routine delete ${r.id}\` stops it.`,
      ].join('\n')
    }
    return cmd.action === 'pause' ? `Paused routine ${r.id}.` : `Resumed routine ${r.id}. Next run: ${r.nextRun ?? 'never'}.`
  }

  if (cmd.command === 'follow-pr' || cmd.command === 'unfollow-pr') {
    const action = cmd.command === 'follow-pr' ? 'follow' : 'unfollow'
    const res = await fetchImpl(new URL('/sandbox/follow-pr', env.AGENT_API_URL), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: env.TURN_ID, action, pr: cmd.pr }),
    })
    const out = await answer(res)
    if (action === 'unfollow') return `Stopped following ${cmd.pr}. GitHub will not wake this thread for it any more.`
    return [
      `Following ${cmd.pr}. A failed check, a review or a comment from a person wakes this thread (at most 3 times a day);`,
      'a merge or close ends it with a note.',
      ...(out.webhook === false ? ['WARNING: the GitHub webhook secret is not set, so nothing will arrive yet. Say so in your reply.'] : []),
    ].join(' ')
  }

  if (cmd.command === 'code-channel') {
    const { action } = cmd
    const payload = { turnId: env.TURN_ID, action }
    for (const field of ['name', 'channel', 'text', 'status']) if (cmd[field] !== undefined) payload[field] = cmd[field]
    if (action === 'view') payload.view = viewFrom(cmd, readFileSync(cmd.path, 'utf8'))
    const res = await fetchImpl(new URL('/sandbox/code-channel', env.AGENT_API_URL), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = await res.json().catch(() => ({}))
    // Feature off is not a failure to retry: the thread was told, and Claude carries on there.
    if (body.fallback) return `NOT AVAILABLE: ${body.hint ?? 'Slack code channels are off here. Keep working in this thread.'}`
    const out = await answer(res, body)
    return codeChannelLine(action, out)
  }

  const res = await fetchImpl(new URL('/sandbox/canvas', env.AGENT_API_URL), {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ turnId: env.TURN_ID, title: cmd.title, markdown: readFileSync(cmd.path, 'utf8') }),
  })
  const out = await answer(res)
  return `Made the canvas and posted its link in the thread${out.permalink ? `: ${out.permalink}` : '.'}`
}

/** Search results as Claude reads them: where, when, who, the text, and the link to cite. */
export function formatResults(query, results) {
  if (!results.length) return `No public-channel messages found for "${query}". Private channels and DMs are never searched.`
  const lines = [`${results.length} result(s) for "${query}", from public channels only:`, '']
  for (const r of results) {
    const when = /^\d+(\.\d+)?$/.test(r.ts ?? '') ? new Date(Number(r.ts) * 1000).toISOString().replace('T', ' ').slice(0, 16) : '?'
    lines.push(`[${when}] #${r.channelName || r.channelId || '?'} <@${r.user || '?'}>`, r.text || '(no text)')
    if (r.permalink) lines.push(r.permalink)
    lines.push('')
  }
  // Every field blank is what a change in Slack's answer looks like, not what "found it" looks like.
  if (results.every((r) => !r.text && !r.ts)) lines.push('WARNING: every result came back empty. Say so rather than treat it as an answer.')
  return lines.join('\n').trimEnd()
}

/** A channel's routines as Claude reads them. */
export function formatRoutines(routines) {
  if (!routines.length) return 'This channel has no routines.'
  const lines = [`${routines.length} routine(s) in this channel:`, '']
  for (const r of routines) {
    const by = r.createdBy ? ` by <@${r.createdBy}>` : ''
    const when = r.status === 'paused' ? 'paused' : `next ${r.nextRun ?? 'never'}`
    lines.push(`${r.id} · \`${r.cron}\` ${r.timezone}${r.model ? ` · ${r.model}` : ''} · ${when}${by}`)
    const prompt = String(r.prompt ?? '')
    lines.push(`  ${prompt.length > 200 ? `${prompt.slice(0, 200)}…` : prompt}`, '')
  }
  return lines.join('\n').trimEnd()
}

/** What Claude reads after a code-channel action worked. */
export function codeChannelLine(action, out) {
  const ch = out.channel ? `<#${out.channel}>` : 'the channel'
  if (action === 'create') {
    return [
      `Opened code channel ${out.channel} (${ch}).${out.originLinked === false ? ` It is not linked to this thread (${out.originError}).` : ''}`,
      out.invited === false ? 'The person who asked could not be invited; tell them the channel name.' : '',
      `Use its id with post, view, status and archive.`,
    ].filter(Boolean).join(' ')
  }
  if (action === 'post') return `Posted in ${ch}.`
  if (action === 'view') return `Set the tab in ${ch}${out.view_key ? ` (key ${out.view_key}; reuse it to replace this tab)` : ''}.`
  if (action === 'status') return `Set ${ch} to ${out.status}.`
  if (action === 'archive') return `Closed and archived ${ch}.`
  return `Posted the summary in the thread this channel was opened from.`
}

// ---- browser: headless Chromium through Playwright, all inside the sandbox ----

/** Playwright from the project, or the copy template/Dockerfile installs globally. */
async function loadPlaywright() {
  try {
    return await import('playwright')
  } catch {}
  const { createRequire } = await import('node:module')
  for (const dir of ['/usr/local/lib/node_modules/', '/usr/lib/node_modules/']) {
    try {
      return createRequire(dir)('playwright')
    } catch {}
  }
  throw new Error(
    'Playwright is not installed in this sandbox (the template predates it). Install it for this thread: ' +
      'sudo npm i -g --prefix /usr/local playwright && sudo PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright playwright install --with-deps --only-shell chromium ' +
      '&& sudo apt-get install -y ffmpeg, then run this again with PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright',
  )
}

/** A user script: `export default async ({ page, context }) => { ... }`, run after the page loads. */
async function loadScript(path) {
  const { resolve } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const mod = await import(pathToFileURL(resolve(path)).href)
  if (typeof mod.default !== 'function') throw new Error(`${path} must export default async ({ page, context }) => { ... }`)
  return mod.default
}

async function openPage(context, cmd) {
  const page = await context.newPage()
  // networkidle can wait forever on a busy page; carry on once the page has loaded.
  await page.goto(cmd.url, { waitUntil: 'load', timeout: 60000 })
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {})
  if (cmd.click) {
    const clicked = await page.getByRole('button', { name: cmd.click }).first().click({ timeout: 5000 }).then(() => true, () => false)
      || await page.getByText(cmd.click, { exact: true }).first().click({ timeout: 3000 }).then(() => true, () => false)
    if (!clicked) console.error(`note: found nothing to click for "${cmd.click}"; carrying on`)
  }
  if (cmd.wait) await page.waitForTimeout(cmd.wait)
  return page
}

/** Scrolls from top to bottom evenly over `ms`, the way a person reads down a page. */
async function smoothScroll(page, ms) {
  const start = Date.now()
  const end = await page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - innerHeight))
  while (Date.now() - start < ms) {
    const t = Math.min(1, (Date.now() - start) / ms)
    await page.evaluate((y) => window.scrollTo(0, y), Math.round(end * t))
    await page.waitForTimeout(16)
  }
  await page.evaluate((y) => window.scrollTo(0, y), end)
}

function human(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`
}

async function runBrowser(cmd) {
  const { mkdtempSync, rmSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { dirname, join, resolve } = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '/opt/ms-playwright'
  const { chromium } = await loadPlaywright()
  const script = cmd.script ? await loadScript(cmd.script) : null
  const out = resolve(cmd.out)
  mkdirSync(dirname(out), { recursive: true })
  const viewport = { width: cmd.width, height: cmd.height }
  const browser = await chromium.launch()
  try {
    if (cmd.action === 'screenshot') {
      const context = await browser.newContext({ viewport })
      const page = await openPage(context, cmd)
      if (script) await script({ page, context })
      await page.screenshot({ path: out, fullPage: Boolean(cmd.fullPage) })
      await context.close()
      return `Saved ${out} (${human(statSync(out).size)}, ${cmd.width}x${cmd.height}${cmd.fullPage ? ', full page' : ''}). Post it with: node ~/.agent/tools.mjs upload ${cmd.out}`
    }

    const dir = mkdtempSync(join(tmpdir(), 'rec-'))
    try {
      const context = await browser.newContext({ viewport, recordVideo: { dir, size: viewport } })
      const opened = Date.now()
      const page = await openPage(context, cmd)
      // The video starts when the page opens; skip the blank page and the loading. Its clock starts
      // a little after ours, so the cut is early and the hold below makes sure the start is kept.
      const skip = Math.max(0, (Date.now() - opened) / 1000 - 0.3)
      const hold = Math.min(1000, cmd.seconds * 100)
      await page.waitForTimeout(hold)
      if (script) await script({ page, context })
      else if (cmd.scroll) await smoothScroll(page, cmd.seconds * 1000 - hold)
      else await page.waitForTimeout(cmd.seconds * 1000 - hold)
      await page.waitForTimeout(400)
      const video = page.video()
      await context.close()
      const raw = await video.path()
      // H.264 at CRF 20 keeps text sharp; yuv420p and faststart make it play in Slack and browsers.
      execFileSync('ffmpeg', [
        '-loglevel', 'error', '-y', '-ss', skip.toFixed(2), '-i', raw,
        ...(script ? [] : ['-t', String(cmd.seconds + 0.4)]),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', out,
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString().trim())
    const size = statSync(out).size
    return [
      `Saved ${out} (${seconds.toFixed(1)} s, ${human(size)}, ${cmd.width}x${cmd.height} H.264).`,
      size > 50 * 1024 * 1024
        ? 'WARNING: it is over the 50 MB upload limit. Record fewer seconds or a smaller --size.'
        : `Post it with: node ~/.agent/tools.mjs upload ${cmd.out} --title "..." and link that Slack file in a PR; GitHub cannot take a video by API.`,
    ].join(' ')
  } finally {
    await browser.close()
  }
}

// ---- pr-image: an image in the repo's pr-media branch, for a PR description ----

export const PR_MEDIA_BRANCH = 'pr-media'

/** The repo of the git checkout in the current folder, as owner/repo. */
async function currentRepo() {
  const { execFileSync } = await import('node:child_process')
  let remote = ''
  try {
    remote = execFileSync('git', ['remote', 'get-url', 'origin'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch {}
  const m = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote)
  if (!m) throw new Error('pr-image needs --repo owner/repo outside a clone of a GitHub repo')
  return m[1]
}

async function prImage(cmd, { env, fetchImpl }) {
  if (!env.GH_TOKEN) throw new Error('pr-image needs GitHub to be on for this turn (GH_TOKEN is not set)')
  const repo = cmd.repo ?? (await currentRepo())
  const api = (path, init = {}) =>
    fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'slack-agent', ...(init.body ? { 'content-type': 'application/json' } : {}) },
    })
  const json = async (res, what) => {
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`GitHub refused to ${what}: ${res.status} ${body.message ?? ''}`.trim())
    return body
  }
  const name = basename(cmd.path).replace(/[^\w.-]+/g, '-')
  const path = `${new Date().toISOString().slice(0, 10)}/${Math.random().toString(36).slice(2, 8)}-${name}`
  const blob = await json(await api('/git/blobs', { method: 'POST', body: JSON.stringify({ content: readFileSync(cmd.path).toString('base64'), encoding: 'base64' }) }), 'store the image')

  const ref = await api(`/git/ref/heads/${PR_MEDIA_BRANCH}`)
  let parent = null
  if (ref.ok) parent = (await ref.json()).object.sha
  else if (ref.status !== 404) await json(ref, `read the ${PR_MEDIA_BRANCH} branch`)
  const baseTree = parent ? (await json(await api(`/git/commits/${parent}`), 'read the branch')).tree.sha : undefined
  const tree = await json(
    await api('/git/trees', { method: 'POST', body: JSON.stringify({ ...(baseTree ? { base_tree: baseTree } : {}), tree: [{ path, mode: '100644', type: 'blob', sha: blob.sha }] }) }),
    'make a tree',
  )
  const commit = await json(
    await api('/git/commits', { method: 'POST', body: JSON.stringify({ message: `PR media: ${path}`, tree: tree.sha, parents: parent ? [parent] : [] }) }),
    'commit the image',
  )
  if (parent) await json(await api(`/git/refs/heads/${PR_MEDIA_BRANCH}`, { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) }), 'move the branch')
  else await json(await api('/git/refs', { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${PR_MEDIA_BRANCH}`, sha: commit.sha }) }), `make the ${PR_MEDIA_BRANCH} branch`)

  // A commit sha, not the branch name, so the link keeps working whatever happens to the branch.
  const url = `https://github.com/${repo}/raw/${commit.sha}/${path}`
  return [`Stored ${name} in ${repo}@${PR_MEDIA_BRANCH}. Put this in the PR description:`, '', `![${name}](${url})`].join('\n')
}

async function answer(res, parsed) {
  const body = parsed ?? (await res.json().catch(() => ({})))
  if (!res.ok || !body.ok) throw new Error(`the Worker refused: ${body.error ?? res.status}${body.hint ? `. ${body.hint}` : ''}`)
  return body
}

// Run only when started as a program, so the tests can import the functions above.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cmd = parseArgs(process.argv.slice(2))
  if (cmd.error) {
    console.error(`${cmd.error}\n\n${USAGE}`)
    process.exit(2)
  }
  try {
    console.log(await run(cmd))
  } catch (err) {
    console.error(String(err?.message ?? err))
    process.exit(1)
  }
}
