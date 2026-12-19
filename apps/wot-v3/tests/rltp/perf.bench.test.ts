// @vitest-environment node
// Latency of the gestures a person feels (show the own code, give trust) on a phone that already holds
// several contacts with a history, over the mediator double and the connection ceremony, as the app runs.
// Measures the time to `done` and the longest block of the event loop while the gesture runs.
// Run: WOT_PERF=1 pnpm vitest run tests/rltp/perf.bench.test.ts --project unit (WOT_PERF_PEERS, WOT_PERF_MSGS
// set the size; WOT_PERF_PROFILE=<dir> writes a CPU profile per gesture). Off in the normal suite.
import { describe, it } from 'vitest'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { Session } from 'node:inspector/promises'
import { writeFileSync } from 'node:fs'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import type { ContactId, Loadable, ReadStore } from '../../src/port'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, meetOverCeremony, type LoopbackDevice } from '../../harness/loopback'
import { mediatorDouble, phoneNet } from '../../harness/mediator-double'
import { CARRIER_TICK_MS } from '../../src/adapters/rltp'

const value = <T>(s: ReadStore<Loadable<T>>): T => {
  const v = s.get()
  if (v.status !== 'ready') throw new Error(`store ${v.status}`)
  return v.value
}

/** a refused or failed command is no measurement */
const ok = (r: { ok: boolean; error?: unknown }, step: string) => {
  if (!r.ok) throw new Error(`${step} failed: ${JSON.stringify(r.error)}`)
}

const PEERS = Number(process.env.WOT_PERF_PEERS ?? 6)
const MSGS = Number(process.env.WOT_PERF_MSGS ?? 10)

async function measure<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const h = monitorEventLoopDelay({ resolution: 1 })
  h.enable()
  const prof = process.env.WOT_PERF_PROFILE ? new Session() : null
  if (prof) {
    prof.connect()
    await prof.post('Profiler.enable')
    await prof.post('Profiler.setSamplingInterval', { interval: 200 })
    await prof.post('Profiler.start')
  }
  const t0 = performance.now()
  const r = await fn()
  const ms = performance.now() - t0
  h.disable()
  if (prof) {
    const { profile } = await prof.post('Profiler.stop')
    writeFileSync(`${process.env.WOT_PERF_PROFILE}/${label.trim().replace(/[^a-z0-9]+/gi, '-')}.cpuprofile`, JSON.stringify(profile))
    prof.disconnect()
  }
  process.stderr.write(`PERF ${label.padEnd(28)} done ${ms.toFixed(0).padStart(6)} ms   longest block ${(h.max / 1e6).toFixed(0).padStart(5)} ms\n`)
  return r
}

describe.runIf(process.env.WOT_PERF === '1')('gesture latency', () => {
  it('show code and give trust on a phone with contacts', { timeout: 900_000 }, async () => {
    const med = mediatorDouble()
    const clock = virtualClock(Date.now(), 'UTC')
    const phones: LoopbackDevice[] = []
    const make = async (id: string, words: string, seed: number) => {
      const net = phoneNet(med.net)
      const d = await loopbackDevice({ carrier: { mediator: { did: med.did, net: net.net } }, id, name: id, words, clock, seed, ceremony: 'shared-connect' })
      phones.push(d)
      return d
    }
    const settle = async () => {
      let last = ''
      let calm = 0
      for (let i = 0; i < 2000 && calm < 2; i++) {
        await med.settled()
        for (const p of phones) await p.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
        const busy = phones.reduce((n, p) => n + (p.port.session()?.transportBusy() ?? 0) + (p.port.session()?.holderBusy() ?? 0) + (p.port.session()?.timerBusy() ?? 0), 0)
        const now = JSON.stringify(phones.map((p) => p.port.session()?.models()?.revision))
        calm = busy === 0 && now === last ? calm + 1 : 0
        last = now
      }
    }
    const A = await make('A', LOOPBACK_PHRASES[0], 31)
    const ids: ContactId[] = []
    const t0 = performance.now()
    for (let i = 0; i < PEERS; i++) {
      const P = await make(`P${i}`, generateMnemonic(wordlist), 100 + i * 7)
      const { bAtA, aAtB } = await meetOverCeremony(A, P, settle)
      ids.push(bAtA)
      // the relationship carries messages once each side's first document arrived over the carrier, on its ticks
      for (let t = 0; t < 3; t++) {
        clock.advance(CARRIER_TICK_MS)
        await settle()
      }
      for (let m = 0; m < MSGS; m++) {
        ok(await A.port.trust.send(`c:${bAtA}`, `hello ${m} from A`, `d-${i}-${m}`).done, `A's message ${m} to P${i}`)
        ok(await P.port.trust.send(`c:${aAtB}`, `hello ${m} back`, `e-${i}-${m}`).done, `P${i}'s message ${m} to A`)
      }
      await settle()
    }
    process.stderr.write(`PERF setup: ${PEERS} contacts, ${MSGS * 2} messages each, ${((performance.now() - t0) / 1000).toFixed(1)} s; contacts at A: ${value(A.port.stores.contacts).length}\n`)

    for (let round = 0; round < 3; round++) {
      ok(await measure(`showCard #${round}`, () => A.port.trust.showCard().done), `showCard #${round}`)
      await settle()
    }
    for (let round = 0; round < 3; round++) {
      const id = ids[round]!
      ok(await measure(`giveTrust #${round}`, () => A.port.trust.giveTrust(id).done), `giveTrust #${round}`)
      await measure(`  settle after trust`, settle)
    }
    ok(await measure('send message', () => A.port.trust.send(`c:${ids[0]}`, 'one more', 'last').done), 'send message')
  })
})
