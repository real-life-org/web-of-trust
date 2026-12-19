#!/usr/bin/env node
// The Pages 404 fallback (scripts/release/pages-404.html) and the Pages contract of
// .github/workflows/deploy.yml.
//
// WHY: deploy.yml builds the whole GitHub Pages site: the landing, the benchmark, the v3 web app at
// /app/, the simulator at /simulator/ and, at /demo/, the page that says the Gen-2 demo is retired.
// The Gen-2 demo (apps/demo, version 0.x) is neither built nor deployed, and no Gen-2 OTA bundle is
// published: an installed 0.x app keeps the bundle its last pointer names.
//
// Run: node scripts/release/test-pages-contract.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEPLOY = readFileSync(join(HERE, '..', '..', '.github', 'workflows', 'deploy.yml'), 'utf8')

let failed = 0
const ok = (msg) => console.log(`  ok   ${msg}`)
const fail = (msg, detail = '') => { console.log(`  FAIL ${msg}${detail ? ` — ${detail}` : ''}`); failed++ }
const check = (cond, msg, detail) => (cond ? ok(msg) : fail(msg, detail))

// ---- the 404 fallback ------------------------------------------------------------------------------
const page = readFileSync(join(HERE, 'pages-404.html'), 'utf8')
const code = /<script>([\s\S]*?)<\/script>/.exec(page)?.[1] ?? ''
/** what the fallback does for a URL: where it goes, what it leaves in sessionStorage */
function fallback(url) {
  const u = new URL(url)
  const stored = {}
  let target = null
  vm.runInNewContext(code, {
    location: { pathname: u.pathname, search: u.search, hash: u.hash, replace: (t) => { target = t } },
    sessionStorage: { setItem: (k, v) => { stored[k] = v } },
  })
  return { target, stored }
}
{
  const a = fallback('https://web-of-trust.de/app/some/path?x=1#frag')
  check(a.target === '/app/?x=1#frag', 'a path under /app/ goes to /app/ with its query and fragment', JSON.stringify(a))
  check(Object.keys(a.stored).length === 0, 'and leaves nothing in sessionStorage (the v3 app never reads it)', JSON.stringify(a.stored))
  const b = fallback('https://web-of-trust.de/app?x=1')
  check(b.target === '/app/?x=1' && Object.keys(b.stored).length === 0, '/app without the slash goes to /app/ with its query', JSON.stringify(b))
  const c = fallback('https://web-of-trust.de/application')
  check(c.target === '/', '/application is not the app (the landing takes it)', JSON.stringify(c))
  const d = fallback('https://web-of-trust.de/demo/contacts?y=2#z')
  check(d.target === '/demo/' && Object.keys(d.stored).length === 0, 'a path of the retired Gen-2 demo goes to /demo/ and leaves nothing behind', JSON.stringify(d))
  const d2 = fallback('https://web-of-trust.de/demo')
  check(d2.target === '/demo/', '/demo without the slash goes to /demo/', JSON.stringify(d2))
  const d3 = fallback('https://web-of-trust.de/demography')
  check(d3.target === '/', '/demography is not the demo (the landing takes it)', JSON.stringify(d3))
  const e = fallback('https://web-of-trust.de/blog/post-1')
  check(e.target === '/' && e.stored['spa-redirect'] === '/blog/post-1', 'the landing keeps its redirect through sessionStorage', JSON.stringify(e))
}

// ---- the deploy contract ---------------------------------------------------------------------------
const triggers = [...DEPLOY.slice(DEPLOY.indexOf('paths:'), DEPLOY.indexOf('workflow_dispatch:')).matchAll(/- '([^']+)'/g)].map((m) => m[1])
const covers = (path) => triggers.some((t) => t === path || (t.endsWith('/**') && (path === t.slice(0, -3) || path.startsWith(t.slice(0, -2)))))
for (const path of ['apps/landing', 'apps/benchmark', 'apps/wot-v3', 'pnpm-lock.yaml', 'scripts/release/demo-retired.html', 'scripts/release/pages-404.html', '.github/workflows/deploy.yml']) check(covers(path), `a change of ${path} starts the deploy`, triggers.join(' '))

// the Gen-2 demo is retired: not a trigger, not built, not copied, no OTA bundle published
check(!covers('apps/demo') && !covers('packages/wot-core'), 'a change of the Gen-2 demo or of the Gen-2 packages starts no deploy', triggers.join(' '))
check(!/--filter demo\b/.test(DEPLOY) && !DEPLOY.includes('apps/demo/dist'), 'deploy.yml builds and copies no Gen-2 demo')
check(!/gh release create/.test(DEPLOY) && !/bundle-(ios|android)/.test(DEPLOY), 'deploy.yml publishes no Gen-2 OTA bundle')
check(/cp scripts\/release\/demo-retired\.html combined\/demo\/index\.html/.test(DEPLOY), '/demo/ is the page that says the demo is retired')
{
  const retired = readFileSync(join(HERE, 'demo-retired.html'), 'utf8')
  check(/href="\/app\/"/.test(retired) && !/<script/.test(retired), 'that page leads to /app/ and runs no script')
}
check(!DEPLOY.includes('github.sha'), 'nothing in deploy.yml builds from github.sha (on a release: the tag, not main)')
// a release deploy (ota-v3-<n>) builds from main: tag A, newer Pages state B, publishing A late must not
// reset B (#527)
check(DEPLOY.includes("ref: ${{ github.event_name == 'release' && 'main' || github.ref }}"), 'a release deploy checks out main, not the tag')
{
  const at = DEPLOY.indexOf('- name: Keep the last Gen-2 OTA pointers')
  const block = at < 0 ? '' : DEPLOY.slice(at, DEPLOY.indexOf('\n      - name:', at + 1))
  check(!/\n\s+if:/.test(block) && /curl -fsS/.test(block) && /web-of-trust\.de\/updates\/\$\{channel\}\/latest\.json/.test(block), 'every deploy carries the last Gen-2 latest.json files over (curl -f: a missing one stops the deploy)')
}
check(/run: pnpm --filter wot-v3 build:web\n\s+env:\n\s+VITE_BASE_PATH: \/app\/\n\s+VITE_MEDIATOR_DID: \$\{\{ vars\.VITE_MEDIATOR_DID \}\}/.test(DEPLOY), 'the v3 web app is built for /app/ with the mediator of the store builds')
check(/cp -r apps\/wot-v3\/dist\/\. combined\/app\//.test(DEPLOY), 'it lands at combined/app/')
check(/cp scripts\/release\/pages-404\.html combined\/404\.html/.test(DEPLOY) && /cp scripts\/release\/pages-404\.html combined\/app\/404\.html/.test(DEPLOY) && !/printf '<!DOCTYPE html>/.test(DEPLOY), 'the 404 fallback is the tested file, at the root and under /app/')

console.log(failed ? `\n${failed} FAILED` : '\nall cases passed')
process.exit(failed ? 1 : 0)
