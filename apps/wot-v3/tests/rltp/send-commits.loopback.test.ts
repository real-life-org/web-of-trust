// @vitest-environment node
// What the store commits of one sent message are (harness.html?measure=gestures, the probe's timeline): A
// and P meet over the connection ceremony and the mediator double, as in the measurement; A sends a
// message with a probe attached. Every store commit of A lies inside exactly one labelled holder call
// (the gate's attribution, gate.ts `inHolder`), and the calls the commits of one send belong to are the
// same for two sends. The test's name says which they are; WOT_TIMELINE=1 prints the timelines.
import { describe, expect, it } from 'vitest'
import type { ContactId } from '../../src/port'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, meetOverCeremony, type LoopbackDevice } from '../../harness/loopback'
import { mediatorDouble, phoneNet } from '../../harness/mediator-double'
import { CARRIER_TICK_MS, createPerfProbe, type PerfSnapshot } from '../../src/adapters/rltp'
import { commitRows, timelineText, untilCalm } from '../../harness/gesture-timing'

const T0 = Date.parse('2026-12-20T10:00:00Z')

/** the commits of one send, in order: the label and method of the holder call, without its number and
 *  queue note. The act; the mediator's answer that it took the document (`accepted`, a report of the
 *  lease); the recipient's receipt coming in (`delivered`, an envelope the holder takes in). The hand-over
 *  to the carrier commits nothing */
const SEND_COMMITS = ['act send sendMessage', 'transport report accepted report', 'transport receive receive']

/** a commit's call without its number and what queued behind it: `#7 act send sendMessage (1 queued
 *  behind)` is `act send sendMessage` */
const callOf = (owner: string) => owner.replace(/^#\d+ /, '').replace(/ \(\d+ queued behind\)$/, '')

/** each commit of the timeline inside exactly one call: the call its start names, whose `call.start` lies
 *  before the commit's start and whose `call.end` after the commit's end; and no other call is named */
function commitsInCalls(s: PerfSnapshot): string[] {
  const problems: string[] = []
  const t = s.timeline
  t.forEach((e, i) => {
    if (e.name !== 'store.commit.start') return
    const m = /^in #(\d+) /.exec(e.detail)
    if (!m) {
      problems.push(`commit at ${i} in no labelled call: ${e.detail}`)
      return
    }
    const n = m[1]!
    const start = t.findIndex((x) => x.name === 'call.start' && x.detail.startsWith(`#${n} `))
    const end = t.findIndex((x) => x.name === 'call.end' && x.detail.startsWith(`#${n} `))
    const commitEnd = t.findIndex((x, j) => j > i && x.name === 'store.commit.end')
    if (start < 0 || start > i) problems.push(`commit at ${i}: call #${n} did not start before it`)
    if (end < 0 || end < commitEnd) problems.push(`commit at ${i}: call #${n} did not end after it`)
  })
  return problems
}

async function world() {
  const med = mediatorDouble()
  const clock = virtualClock(T0, 'UTC')
  const probe = createPerfProbe()
  const phones: LoopbackDevice[] = []
  const make = async (id: string, words: string, seed: number, measured: boolean) => {
    const net = phoneNet(med.net)
    const d = await loopbackDevice({ carrier: { mediator: { did: med.did, net: net.net } }, id, name: id, words, clock, seed, ceremony: 'shared-connect', ...(measured ? { perf: probe } : {}) })
    phones.push(d)
    return d
  }
  const busy = (d: LoopbackDevice) => {
    const s = d.port.session()
    return (s?.transportBusy() ?? 0) + (s?.timerBusy() ?? 0) + (s?.holderBusy() ?? 0)
  }
  const settle = async () => {
    let last = ''
    await untilCalm(
      async () => {
        await med.settled()
        for (const p of phones) await p.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
      },
      () => {
        const now = JSON.stringify(phones.map((p) => p.port.session()?.models()?.revision))
        const calm = phones.every((p) => busy(p) === 0) && now === last
        last = now
        return calm
      },
      2000,
      'the phones',
    )
  }
  const A = await make('A', LOOPBACK_PHRASES[0], 31, true)
  const P = await make('P', LOOPBACK_PHRASES[1], 47, false)
  const { bAtA } = await meetOverCeremony(A, P, settle)
  // the relationship carries messages once each side's first document arrived over the carrier, on its ticks
  for (let t = 0; t < 3; t++) {
    clock.advance(CARRIER_TICK_MS)
    await settle()
  }
  return { A, probe, settle, to: bAtA }
}

/** one send of A, measured as the page does: until done, then until rest */
async function send(w: Awaited<ReturnType<typeof world>>, to: ContactId, draft: string): Promise<PerfSnapshot> {
  await w.settle()
  w.probe.reset()
  w.probe.mark('gesture.start', draft)
  const r = await w.A.port.trust.send(`c:${to}`, 'one more', draft).done
  w.probe.mark('gesture.done', r.ok ? 'ok' : 'failed')
  if (!r.ok) throw new Error(`send failed: ${JSON.stringify(r.error)}`)
  await w.settle()
  w.probe.mark('gesture.rest')
  return w.probe.snapshot()
}

describe('the store commits of one sent message', () => {
  it(`lie each inside one labelled holder call, the same for two sends: ${SEND_COMMITS.join(' / ')}`, { timeout: 120_000 }, async () => {
    const w = await world()
    const runs = [await send(w, w.to, 'first'), await send(w, w.to, 'second')]
    for (const [i, s] of runs.entries()) {
      if (process.env.WOT_TIMELINE === '1') process.stderr.write(`\nsend ${i + 1}\n${timelineText(s.timeline, s.dropped, 'gesture.rest').join('\n')}\n`)
      expect(s.dropped).toBe(0)
      expect(commitsInCalls(s)).toEqual([])
      const rows = commitRows(s.timeline)
      expect(rows.length).toBe(s.counts['store.commit'])
      expect(rows.map((r) => callOf(r.owner))).toEqual(SEND_COMMITS)
      // the act's commit lies before done; where the others fall depends on the timing of the carrier
      expect(rows[0]!.beforeDone).toBe(true)
      if (process.env.WOT_TIMELINE === '1') process.stderr.write(`send ${i + 1} commits before done: ${rows.map((r) => `${callOf(r.owner)} ${r.beforeDone ? 'before' : 'after'}`).join(', ')}\n`)
    }
  })
})
