// scripts/check-ota-floor.sh (store builds): the floor of the live update reaches the newest OTA tag in
// the history of the build. Each case is a repository of its own with real tags.
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = path.resolve(__dirname, '../scripts/check-ota-floor.sh')
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ota-floor-'))
  made.push(dir)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: dir })
  git('init', '-q', '-b', 'main')
  const commit = (msg: string) => git('commit', '-q', '--allow-empty', '-m', msg)
  const floorFile = path.join(dir, 'ota-floor.ts')
  const run = (text: string) => {
    writeFileSync(floorFile, text)
    return spawnSync('bash', [SCRIPT], { cwd: dir, env: { ...process.env, OTA_FLOOR_FILE: floorFile }, encoding: 'utf8' })
  }
  return { dir, git, commit, run }
}
const floor = (n: number | string) => `// note\nexport const OTA_FLOOR = ${n}\n`

describe('scripts/check-ota-floor.sh', () => {
  it('passes without any OTA tag and with a floor at or above the newest one in the history', () => {
    const r = repo()
    r.commit('a')
    expect(r.run(floor(0)).status).toBe(0)
    r.git('tag', 'ota-v3-2')
    r.commit('b')
    r.git('tag', 'ota-v3-10')
    r.commit('c')
    expect(r.run(floor(10)).status).toBe(0)
    expect(r.run(floor(11)).status).toBe(0)
  })

  it('fails when an OTA tag in the history is above the floor (numbers, not text: 10 is above 9)', () => {
    const r = repo()
    r.commit('a')
    r.git('tag', 'ota-v3-10')
    r.commit('b')
    const out = r.run(floor(9))
    expect(out.status).not.toBe(0)
    expect(out.stderr).toContain('raise OTA_FLOOR to 10')
  })

  it('does not count an OTA tag that is not in the history of the build', () => {
    const r = repo()
    r.commit('a')
    r.git('checkout', '-q', '-b', 'side')
    r.commit('side')
    r.git('tag', 'ota-v3-5')
    r.git('checkout', '-q', 'main')
    expect(r.run(floor(0)).status).toBe(0)
  })

  it.each([
    ['no floor line', '// nothing\n'],
    ['two floor lines', floor(1) + floor(2)],
    ['a floor that is not a whole number', floor('1.5')],
    ['a negative floor', floor(-1)],
  ])('fails closed on %s', (_, text) => {
    const r = repo()
    r.commit('a')
    expect(r.run(text).status).not.toBe(0)
  })

  it('fails closed on a shallow clone', () => {
    const r = repo()
    r.commit('a')
    r.git('tag', 'ota-v3-3')
    r.commit('b')
    const shallow = mkdtempSync(path.join(tmpdir(), 'ota-floor-shallow-'))
    made.push(shallow)
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${r.dir}`, shallow])
    const floorFile = path.join(shallow, 'ota-floor.ts')
    writeFileSync(floorFile, floor(0))
    const out = spawnSync('bash', [SCRIPT], { cwd: shallow, env: { ...process.env, OTA_FLOOR_FILE: floorFile }, encoding: 'utf8' })
    expect(out.status).not.toBe(0)
    expect(out.stderr).toContain('shallow')
  })

  it('fails closed when git cannot list the tags: a failed query is not an empty list', () => {
    const r = repo()
    r.commit('a')
    // the empty list passes
    expect(r.run(floor(0)).status).toBe(0)
    // a git that answers everything but fails at listing the tags
    const bin = mkdtempSync(path.join(tmpdir(), 'ota-floor-git-'))
    made.push(bin)
    const real = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    writeFileSync(path.join(bin, 'git'), `#!/usr/bin/env bash\nif [ "$1" = tag ]; then echo "fatal: bad object" >&2; exit 128; fi\nexec "${real}" "$@"\n`)
    chmodSync(path.join(bin, 'git'), 0o755)
    const floorFile = path.join(r.dir, 'ota-floor.ts')
    writeFileSync(floorFile, floor(0))
    const out = spawnSync('bash', [SCRIPT], { cwd: r.dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OTA_FLOOR_FILE: floorFile }, encoding: 'utf8' })
    expect(out.status).not.toBe(0)
    expect(out.stderr).toContain('cannot list the OTA tags')
  })

  it('the floor of this source reads as the script expects', () => {
    const out = spawnSync('grep', ['-cE', '^export const OTA_FLOOR = [0-9]+$', path.resolve(__dirname, '../src/platform/capacitor/ota-floor.ts')], { encoding: 'utf8' })
    expect(out.stdout.trim()).toBe('1')
  })
})
