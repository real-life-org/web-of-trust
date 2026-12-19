#!/usr/bin/env node
// Selbsttest fuer test-release-cascade.mjs — verankert die Negativfaelle.
//
// WARUM: Ein Waechter, der nur auf der heilen Konfiguration gruen ist, beweist
// nichts. Genau das war der Befund am ersten Wurf: der Checker lief auch bei
// falsch verdrahteten extra-files und fehlenden release-please-Markern durch. Die
// Mutationen wurden danach zwar von Hand nachgewiesen — von Hand heisst: beim
// naechsten Umbau prueft sie niemand mehr.
//
// Dieser Selbsttest baut ein minimales, gueltiges Fixture-Repo, laesst den
// Checker darauf los (muss GRUEN sein) und mutiert es dann pro Fall gezielt
// kaputt (muss jeweils ROT werden). Der Checker haengt dafuer per
// RELEASE_CASCADE_ROOT an den Fixture-Baum statt an dieses Repo.
//
// Aufruf:  node scripts/release/test-release-cascade.selftest.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHECKER = join(HERE, 'test-release-cascade.mjs')

// --------------------------------------------------------------- Fixture-Bau
// Bewusst minimal, aber strukturgleich zum echten Repo: zwei Paket-Komponenten,
// die eine haengt per workspace:* an der anderen; keine App-Komponente; die zwei
// Workflows, wie sie sein sollen.
const BUILD_OK = `      - name: Build
        run: |
          if [[ "$TAG" =~ ^app-v([0-9]+)\\. ]] && [ "$((10#\${BASH_REMATCH[1]}))" -ge 3 ]; then
            apps/wot-v3/scripts/build-android.sh "$TAG"
          else
            echo "ABBRUCH" >&2
            exit 1
          fi

      - uses: actions/upload-artifact@v4
`
const VALID = () => ({
  'release-please-config.json': {
    packages: {
      'packages/core': { 'package-name': '@scope/core' },
      'packages/adapter': { 'package-name': '@scope/adapter' },
    },
    plugins: ['node-workspace'],
  },
  '.release-please-manifest.json': { 'packages/core': '1.0.0', 'packages/adapter': '0.3.0' },
  'packages/core/package.json': { name: '@scope/core', version: '1.0.0' },
  'packages/adapter/package.json': {
    name: '@scope/adapter',
    version: '0.3.0',
    dependencies: { '@scope/core': 'workspace:*' },
  },
  '.github/workflows/release-please.yml': 'jobs:\n  release-please:\n    steps:\n      - uses: googleapis/release-please-action@v4\n',
  '.github/workflows/build-on-tag.yml': BUILD_OK,
})

function buildFixture(mutate) {
  const files = VALID()
  if (mutate) mutate(files)
  const root = mkdtempSync(join(tmpdir(), 'cascade-fixture-'))
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue // "Datei fehlt"-Faelle
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  }
  return root
}

function runChecker(root) {
  const r = spawnSync(process.execPath, [CHECKER], {
    env: { ...process.env, RELEASE_CASCADE_ROOT: root },
    encoding: 'utf8',
  })
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

// ------------------------------------------------------------------ Faelle
// Jeder Fall bricht GENAU eine Invariante. Erwartung: der Checker wird rot.
const MUTATIONS = [
  ['Plugin node-workspace entfernt', (f) => {
    delete f['release-please-config.json'].plugins
  }],
  ['Konsumiertes Paket ist keine Komponente', (f) => {
    delete f['release-please-config.json'].packages['packages/core']
    delete f['.release-please-manifest.json']['packages/core']
  }],
  ['Konsumiertes Paket auf release-type simple', (f) => {
    f['release-please-config.json'].packages['packages/core']['release-type'] = 'simple'
  }],
  ['package.json driftet vom Manifest', (f) => {
    f['packages/core/package.json'].version = '9.9.9'
  }],
  ['Komponente fehlt im Manifest', (f) => {
    delete f['.release-please-manifest.json']['packages/adapter']
  }],
  ['App-Komponente wieder eingetragen', (f) => {
    f['release-please-config.json'].packages['apps/demo'] = { 'release-type': 'node', component: 'app' }
    f['.release-please-manifest.json']['apps/demo'] = '0.4.0'
    f['apps/demo/package.json'] = { name: 'demo', version: '0.4.0' }
  }],
  ['apps/demo nur im Manifest', (f) => {
    f['.release-please-manifest.json']['apps/demo'] = '0.4.0'
    f['apps/demo/package.json'] = { name: 'demo', version: '0.4.0' }
  }],
  ['release-please.yml liest apps/demo', (f) => {
    f['.github/workflows/release-please.yml'] += "    outputs:\n      app_tag: ${{ steps.release.outputs['apps/demo--tag_name'] }}\n"
  }],
  ['release-please.yml stoesst build-on-tag an', (f) => {
    f['.github/workflows/release-please.yml'] += '      - run: gh workflow run build-on-tag.yml -f tag="$APP_TAG"\n'
  }],
  ['build-on-tag baut Gen-2-Tags mit dem alten Skript', (f) => {
    f['.github/workflows/build-on-tag.yml'] = BUILD_OK.replace('echo "ABBRUCH" >&2\n            exit 1', 'scripts/release/build-android.sh "$TAG"')
  }],
  ['build-on-tag ohne Abbruch unter app-v3', (f) => {
    f['.github/workflows/build-on-tag.yml'] = BUILD_OK.replace('            exit 1\n', '')
  }],
  ['release-please.yml fehlt', (f) => {
    f['.github/workflows/release-please.yml'] = null
  }],
]

let failed = 0
const roots = []
const cleanup = () => roots.forEach((r) => rmSync(r, { recursive: true, force: true }))
process.on('exit', cleanup)

console.log('== Positivfall: gueltiges Fixture muss GRUEN sein ==')
{
  const root = buildFixture(null)
  roots.push(root)
  const { code, out } = runChecker(root)
  if (code === 0) {
    console.log('  ok   gueltiges Fixture → Exit 0')
  } else {
    failed++
    console.log('  FAIL gueltiges Fixture wurde ROT — der Checker ist zu streng oder das Fixture falsch')
    console.log(out.split('\n').filter((l) => l.includes('FAIL')).map((l) => `       ${l}`).join('\n'))
  }
}

console.log('\n== Negativfaelle: jede Verletzung muss ROT werden ==')
for (const [label, mutate] of MUTATIONS) {
  const root = buildFixture(mutate)
  roots.push(root)
  const { code } = runChecker(root)
  if (code !== 0) {
    console.log(`  ok   ${label} → ROT`)
  } else {
    failed++
    console.log(`  FAIL ${label} → blieb GRUEN (fail-open!)`)
  }
}

console.log(
  failed === 0
    ? `\nSelbsttest bestanden: 1 Positiv- und ${MUTATIONS.length} Negativfaelle verhalten sich korrekt.`
    : `\n${failed} Fall/Faelle falsch — der Waechter schuetzt seinen Vertrag nicht zuverlaessig.`,
)
process.exit(failed === 0 ? 0 : 1)
