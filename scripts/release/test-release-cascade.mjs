#!/usr/bin/env node
// Vertrag der release-please-Kette nach der Abloesung der Gen-2-App.
//
// WARUM ES DEN GIBT: release-please veroeffentlicht die Gen-2-Pakete (wot-core,
// die Adapter, die Dienste), auf denen der Real Life Stack laeuft. Die Gen-2-App
// (apps/demo, Version 0.x) war frueher eine eigene Komponente (component "app",
// Tag app-v*); ein Fix in einem Paket kaskadierte auf sie und stiess ueber
// release-please.yml build-on-tag an. Diese App ist abgeloest. Die App ist
// apps/wot-v3, veroeffentlicht von Hand mit einem app-v3.*-Tag.
//
// Geprueft wird deshalb zweierlei:
//   1. Die Paketkette traegt: node-workspace aktiv, jede workspace:*-Abhaengigkeit
//      einer Komponente ist selbst eine node-Komponente (sonst kaskadiert ein Fix
//      nicht), Manifest und package.json stimmen ueberein.
//   2. Kein Weg fuehrt mehr zur Gen-2-App: keine App-Komponente und kein apps/demo
//      in Konfiguration und Manifest, kein App-Anstoss in release-please.yml, und
//      build-on-tag baut einen Tag unter app-v3 nicht, sondern bricht ab.
//
// Was er NICHT ist: ein End-to-End-release-please-Lauf (braucht Netz + Token).
//
// Aufruf:  node scripts/release/test-release-cascade.mjs
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// Normalerweise das Repo-Wurzelverzeichnis. RELEASE_CASCADE_ROOT haengt den
// Checker an einen anderen Baum — genau das braucht der Selbsttest, der ihn gegen
// praeparierte Fixtures laufen laesst (siehe test-release-cascade.selftest.mjs).
const ROOT =
  process.env.RELEASE_CASCADE_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const readJson = (p) => JSON.parse(read(p))
const readIf = (p) => (existsSync(join(ROOT, p)) ? read(p) : null)

let failed = 0
const ok = (msg) => console.log(`  ok   ${msg}`)
const fail = (msg) => { console.log(`  FAIL ${msg}`); failed++ }
const check = (cond, msg, detail = '') => cond ? ok(msg) : fail(`${msg}${detail ? ` — ${detail}` : ''}`)

const config = readJson('release-please-config.json')
const manifest = readJson('.release-please-manifest.json')
const packages = config.packages ?? {}
const resolvedType = (path) => packages[path]?.['release-type'] ?? 'node'

console.log('== Paketkette: node-workspace ==')
check(
  Array.isArray(config.plugins) && config.plugins.includes('node-workspace'),
  'Plugin node-workspace aktiv',
  `plugins=${JSON.stringify(config.plugins ?? null)}`,
)

const componentByName = new Map()
for (const p of Object.keys(packages)) {
  const pj = join(p, 'package.json')
  if (existsSync(join(ROOT, pj))) componentByName.set(readJson(pj).name, p)
}
for (const p of Object.keys(packages)) {
  const pj = join(p, 'package.json')
  if (!existsSync(join(ROOT, pj))) continue
  const j = readJson(pj)
  const deps = { ...(j.dependencies ?? {}), ...(j.peerDependencies ?? {}) }
  for (const [dep, spec] of Object.entries(deps)) {
    if (!String(spec).startsWith('workspace:')) continue
    const path = componentByName.get(dep)
    if (!path) { fail(`${p} haengt an ${dep}, das KEINE release-please-Komponente ist — ein Fix dort kaskadiert nicht`); continue }
    check(resolvedType(path) === 'node', `${p} → ${dep} (${path}) ist node`, `aufgeloest: "${resolvedType(path)}"`)
  }
}

console.log('\n== Versionen konsistent (Manifest / package.json) ==')
for (const [path, version] of Object.entries(manifest)) {
  const pjPath = join(path, 'package.json')
  if (!existsSync(join(ROOT, pjPath))) { fail(`${path}: package.json fehlt`); continue }
  const pj = readJson(pjPath)
  check(pj.version === version, `${path}: package.json ${pj.version} == Manifest ${version}`)
}
for (const path of Object.keys(packages)) {
  check(path in manifest, `${path} steht im Manifest`)
}

console.log('\n== Kein Weg zur Gen-2-App ==')
const appComponents = Object.keys(packages).filter((p) => packages[p].component === 'app')
check(appComponents.length === 0, 'keine Komponente mit component "app" (Tag app-v*)', appComponents.join(', '))
check(!('apps/demo' in packages) && !('apps/demo' in manifest), 'apps/demo ist weder in der Konfiguration noch im Manifest')

const rp = readIf('.github/workflows/release-please.yml')
check(rp !== null, 'release-please.yml existiert')
if (rp !== null) {
  check(!/apps\/demo--/.test(rp), 'release-please.yml liest keine Ausgabe von apps/demo')
  check(!/build-on-tag/.test(rp.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')), 'release-please.yml stoesst build-on-tag nicht an')
}

const bot = readIf('.github/workflows/build-on-tag.yml')
check(bot !== null, 'build-on-tag.yml existiert')
if (bot !== null) {
  check(!/scripts\/release\/build-android\.sh/.test(bot), 'build-on-tag ruft den Gen-2-Build nicht auf')
  const at = bot.indexOf('- name: Build\n')
  const block = at < 0 ? '' : bot.slice(at, bot.indexOf('\n      - ', at + 1))
  check(/-ge 3/.test(block) && /else[\s\S]*exit 1/.test(block), 'build-on-tag bricht bei einem Tag unter app-v3 ab')
}

console.log(
  failed === 0
    ? '\nAlle Kaskaden-Invarianten erfuellt.'
    : `\n${failed} Verletzung(en).`,
)
process.exit(failed === 0 ? 0 : 1)
