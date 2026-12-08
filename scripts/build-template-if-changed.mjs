// Rebuilds the sandbox template when a deploy brings a change to template/. Workers Builds runs it
// after the Worker deploys, with its deploy command set to:
//
//   npm run deploy && npm run template:build:changed
//
// It compares the deployed commit with the one before it (HEAD~1: for a merge, that is main before
// the merge, so the diff is the whole PR). When it cannot tell, it builds: a build too many costs a
// few minutes, a build too few leaves sandboxes on an old image.
//
// Needs SANDBOX_PROVIDER and SANDBOX_API_KEY as BUILD variables (Settings > Build > Variables and
// secrets). The Worker's runtime secrets are not visible to a build.
//
// FORCE_TEMPLATE_BUILD=1 builds whatever changed.

import { execFileSync, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const git = (...args) => spawnSync('git', args, { encoding: 'utf8' })

/** 'changed', 'same' or 'unknown'. */
export function templateChange(run = git) {
  if (run('rev-parse', '--verify', '--quiet', 'HEAD~1').status !== 0) {
    // A shallow clone has no parent; ask for one more commit.
    run('fetch', '--deepen=1', '--quiet')
    if (run('rev-parse', '--verify', '--quiet', 'HEAD~1').status !== 0) return 'unknown'
  }
  const diff = run('diff', '--quiet', 'HEAD~1', 'HEAD', '--', 'template/')
  if (diff.status === 0) return 'same'
  if (diff.status === 1) return 'changed'
  return 'unknown'
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const change = process.env.FORCE_TEMPLATE_BUILD === '1' ? 'forced' : templateChange()
  if (change === 'same') {
    console.log('template/ did not change in this deploy; the sandbox template stays as it is.')
    process.exit(0)
  }
  console.log(`template/: ${change === 'unknown' ? 'cannot tell whether it changed, so building' : change}.`)
  if (!process.env.SANDBOX_PROVIDER || !process.env.SANDBOX_API_KEY) {
    console.error('Cannot build the sandbox template: set SANDBOX_PROVIDER and SANDBOX_API_KEY as BUILD variables in Workers Builds.')
    process.exit(1)
  }
  execFileSync('npm', ['run', 'template:build'], { stdio: 'inherit' })
}
