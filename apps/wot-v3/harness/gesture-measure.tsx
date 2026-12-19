// harness.html?measure=gestures (harness target only): how long the gestures a person feels take on the
// device it runs on, and where the time goes. Phone A meets `peers` people over the connection ceremony
// and the mediator double, writes `msgs` messages with each and gets as many back; the first `pending`
// people then go offline and A writes each of them 3 more, which stay undelivered. The stock of A is
// checked before anything is measured. Then A shows its code, gives trust and sends a message, five times
// each (as far as there are contacts). Per gesture: the time to its result, the longest block of the main
// thread meanwhile (the largest gap between two turns of a zero-delay ticker), and what the adapter of A
// did (perf.ts: counters and spans) until the result and until the phones came to rest; for the code also
// the time until the real QR component is on screen. The loopback devices of the harness
// (harness/loopback.ts): the real adapter and the real library; A on the browser's IndexedDB (`idb=real`,
// its databases deleted after the run) or the in-memory one (`idb=fake`), the others always in memory.
// Copies the result as text. Parameters: `peers` (default 8), `msgs` (default 10), `pending` (default 0),
// `idb` (default real).
import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import type { ContactId } from '../src/port'
import { virtualClock } from '../src/platform/fake'
import { webClipboard, webClock } from '../src/platform/web'
import { QrCode } from '../src/ui/components'
import { LOOPBACK_PHRASES, loopbackDevice, meetOverCeremony, type LoopbackDevice } from './loopback'
import { mediatorDouble, phoneNet } from './mediator-double'
import { CARRIER_TICK_MS, createPerfProbe, type PerfSnapshot } from '../src/adapters/rltp'
import { breakdownText, conversationStock, deleteDatabases, spread, stockProblems, succeeded, timed, untilCalm, type ConversationStock } from './gesture-timing'

/** the times a gesture is measured */
const RUNS = 5
/** the messages A writes to each offline contact */
const PENDING_MSGS = 3

interface Run {
  readonly label: string
  readonly ms: number
  readonly block: number
  /** the code only: until the QR component is on screen (two animation frames after it rendered) */
  readonly visible?: number
  readonly atDone: PerfSnapshot
  readonly atRest: PerfSnapshot
}

interface Gesture {
  readonly name: string
  readonly note: string
  readonly runs: readonly Run[]
}

interface Options {
  readonly peers: number
  readonly msgs: number
  readonly pending: number
  /** A on the browser's IndexedDB; the in-memory one otherwise */
  readonly realIdb: boolean
}

interface Outcome {
  readonly setupMs: number
  readonly stock: string[]
  readonly gestures: readonly Gesture[]
}

const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))

async function run(o: Options, view: HTMLElement, progress: (s: string) => void, track: (A: LoopbackDevice) => void): Promise<Outcome> {
  if (!globalThis.crypto?.subtle) throw new Error('no WebCrypto here: open the page over https or as localhost (see README)')
  const med = mediatorDouble()
  const clock = virtualClock(Date.now(), 'UTC')
  const probe = createPerfProbe()
  const phones: LoopbackDevice[] = []
  const nets = new Map<LoopbackDevice, ReturnType<typeof phoneNet>>()
  /** `measured`: the phone the probe watches, on `idb` when given */
  const make = async (id: string, words: string, seed: number, measured?: { idb?: IDBFactory }) => {
    const net = phoneNet(med.net)
    const d = await loopbackDevice({
      carrier: { mediator: { did: med.did, net: net.net } },
      id,
      name: id,
      words,
      clock,
      seed,
      ceremony: 'shared-connect',
      ...(measured ? { perf: probe, ...(measured.idb ? { idb: measured.idb } : {}) } : {}),
    })
    phones.push(d)
    nets.set(d, net)
    return d
  }
  const busy = (d: LoopbackDevice) => {
    const s = d.port.session() as { transportBusy(): number; timerBusy(): number; holderBusy?: () => number } | null
    return (s?.transportBusy() ?? 0) + (s?.timerBusy() ?? 0) + (s?.holderBusy?.() ?? 0)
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
  const t0 = performance.now()
  // A is the measured phone: its probe, and with idb=real the browser's IndexedDB
  const A = await make('A', LOOPBACK_PHRASES[0], 31, o.realIdb ? { idb: globalThis.indexedDB } : {})
  track(A)
  const peersOf: { id: ContactId; phone: LoopbackDevice }[] = []
  for (let i = 0; i < o.peers; i++) {
    progress(`meeting ${i + 1} of ${o.peers}`)
    const P = await make(`P${i}`, generateMnemonic(wordlist), 100 + i * 7)
    const { bAtA, aAtB } = await meetOverCeremony(A, P, settle)
    peersOf.push({ id: bAtA, phone: P })
    // the relationship carries messages once each side's first document arrived over the carrier, on its ticks
    for (let t = 0; t < 3; t++) {
      clock.advance(CARRIER_TICK_MS)
      await settle()
    }
    for (let m = 0; m < o.msgs; m++) {
      succeeded(await A.port.trust.send(`c:${bAtA}`, `hello ${m} from A`, `d-${i}-${m}`).done, `A's message ${m} to P${i}`)
      succeeded(await P.port.trust.send(`c:${aAtB}`, `hello ${m} back`, `e-${i}-${m}`).done, `P${i}'s message ${m} to A`)
    }
    await settle()
  }
  // the first `pending` people go offline; A's messages to them stay at the mediator, undelivered
  const offline = new Set<ContactId>()
  for (const { id, phone } of peersOf.slice(0, o.pending)) {
    progress(`writing to ${phone.id} offline`)
    nets.get(phone)!.setOnline(false)
    phone.platform.network.set('offline')
    offline.add(id)
    for (let m = 0; m < PENDING_MSGS; m++) succeeded(await A.port.trust.send(`c:${id}`, `pending ${m} from A`, `p-${phone.id}-${m}`).done, `A's message ${m} to ${phone.id} (offline)`)
  }
  await settle()
  const setupMs = performance.now() - t0

  // the stock of A, from its read models, before anything is measured
  const contacts = A.port.stores.contacts.get()
  const conversations: ConversationStock[] = peersOf.map(({ id }) => {
    const c = A.port.stores.conversation(`c:${id}`).get()
    if (c.status !== 'ready') throw new Error(`stock: the conversation with ${id} is ${c.status}`)
    return conversationStock(id, c.value.items as Parameters<typeof conversationStock>[1])
  })
  const problems = stockProblems(
    // a message to an offline contact is taken by the mediator: `ok`, then `accepted`, never delivered
    { contacts: o.peers, received: o.msgs, sent: (id) => o.msgs + (offline.has(id as ContactId) ? PENDING_MSGS : 0), accepted: (id) => (offline.has(id as ContactId) ? PENDING_MSGS : 0) },
    { contacts: contacts.status === 'ready' ? contacts.value.length : -1, conversations },
  )
  if (problems.length > 0) throw new Error(`the stock of A is not what the run built: ${problems.join('; ')}`)
  const undelivered: Record<string, number> = {}
  for (const c of conversations) for (const [phase, n] of Object.entries(c.undelivered)) undelivered[phase] = (undelivered[phase] ?? 0) + n
  const openOut = Object.values(undelivered).reduce((a, b) => a + b, 0)
  const lastBytes = probe.snapshot().last['store.commit.bytes']
  const stock = [
    `stock of A checked: ${o.peers} contacts; each conversation ${o.msgs} received and ${o.msgs} sent, delivered` +
      (o.pending > 0 ? `; to each of the ${o.pending} offline ${PENDING_MSGS} more, accepted by the mediator, not delivered` : ''),
    `own messages of A not delivered before measuring: ${openOut}` + (openOut > 0 ? ` (${Object.entries(undelivered).map(([p, n]) => `${p} ${n}`).join(', ')})` : ''),
    `state of A: last commit before measuring ${lastBytes === undefined ? 'unknown' : `${lastBytes} bytes`} (JSON text of the holder state)`,
  ]

  // online contacts first: their gestures come to rest with delivery and receipt
  const targets = [...peersOf.filter((p) => !offline.has(p.id)), ...peersOf.filter((p) => offline.has(p.id))].slice(0, RUNS)
  const measure = async <T,>(label: string, fn: () => Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }>, show?: (value: T) => Promise<void>): Promise<Run> => {
    progress(label)
    await settle()
    probe.reset()
    const at: { done?: PerfSnapshot; ms?: number; visible?: number } = {}
    const r = await timed(async () => {
      const start = performance.now()
      const result = await fn()
      at.ms = performance.now() - start
      at.done = probe.snapshot()
      if (show && result.ok) {
        await show(result.value)
        at.visible = performance.now() - start
      }
      return result
    })
    succeeded(r.value, label)
    await settle()
    return { label, ms: at.ms!, block: r.block, ...(at.visible === undefined ? {} : { visible: at.visible }), atDone: at.done!, atRest: probe.snapshot() }
  }
  // the real component in a container of the page, then two frames: the code is painted
  const showQr = async (value: { qr: string }) => {
    const root = createRoot(view)
    try {
      flushSync(() => root.render(<QrCode value={value.qr} label="connection code" tooLarge="code too large" />))
      if (!view.querySelector('svg')) throw new Error('show code: the QR component drew no code')
      await frame()
      await frame()
    } finally {
      root.unmount()
      view.replaceChildren()
    }
  }
  const showRuns: Run[] = []
  for (let i = 0; i < RUNS; i++) showRuns.push(await measure(`show code #${i + 1}`, () => A.port.trust.showCard().done, showQr))
  const trustRuns: Run[] = []
  for (const [i, t] of targets.entries()) trustRuns.push(await measure(`give trust #${i + 1}${offline.has(t.id) ? ' (offline)' : ''}`, () => A.port.trust.giveTrust(t.id).done))
  const sendRuns: Run[] = []
  for (const [i, t] of targets.entries()) sendRuns.push(await measure(`send message #${i + 1}${offline.has(t.id) ? ' (offline)' : ''}`, () => A.port.trust.send(`c:${t.id}`, 'one more', `last-${i}`).done))
  return {
    setupMs,
    stock,
    gestures: [
      { name: 'show code', note: 'until the result, and until the real QR component is on screen (visible)', runs: showRuns },
      { name: 'give trust', note: 'until the result only: no screen of the app is rendered here', runs: trustRuns },
      { name: 'send message', note: 'until the result only: no screen of the app is rendered here', runs: sendRuns },
    ],
  }
}

/** The run, and after it (also after a failure) the cleanup of A's databases in the browser's IndexedDB:
 *  A is locked (its session closes its databases), then every database that came up during the run is
 *  deleted. What the cleanup did is part of the result, a failed deletion included. */
async function runAndClean(o: Options, view: HTMLElement, progress: (s: string) => void): Promise<{ outcome: Outcome; cleanup: string[] }> {
  const idb = globalThis.indexedDB
  const before = o.realIdb ? new Set((await idb.databases()).map((d) => d.name)) : null
  let A: LoopbackDevice | null = null
  const clean = async (): Promise<string[]> => {
    if (!before) return ['IndexedDB of A: in memory (fake-indexeddb), nothing to delete']
    const out: string[] = []
    if (A) await A.port.runtime.lock('user').catch((e: unknown) => out.push(`locking A failed: ${e instanceof Error ? e.message : String(e)}`))
    const made = (await idb.databases()).map((d) => d.name).filter((n): n is string => n !== undefined && !before.has(n))
    const deleted = await deleteDatabases(idb, made, 5000)
    out.push(deleted.length === 0 ? 'databases of A deleted: none were created' : `databases of A deleted: ${deleted.map((d) => `${d.name} ${d.result}`).join(', ')}`)
    return out
  }
  let outcome: Outcome
  try {
    outcome = await run(o, view, progress, (d) => (A = d))
  } catch (e) {
    const cleanup = await clean().catch((c: unknown) => [`cleanup failed: ${c instanceof Error ? c.message : String(c)}`])
    throw new Error(`${e instanceof Error ? e.message : String(e)}\n${cleanup.join('\n')}`)
  }
  return { outcome, cleanup: await clean() }
}

const ms = (x: number) => `${Math.round(x)} ms`

export function resultText(
  r: { outcome: Outcome; cleanup: readonly string[] },
  env: Options & { userAgent: string; cores: number; at: string; build: string },
): string {
  const { outcome } = r
  const lines = [
    'WoT v3 gesture measurement',
    `${env.peers} contacts, ${env.msgs} messages each way per contact, ${env.pending} contacts offline with ${PENDING_MSGS} messages each; IndexedDB of A: ${env.realIdb ? 'the browser\'s' : 'in memory (fake-indexeddb)'}; setup ${(outcome.setupMs / 1000).toFixed(1)} s`,
    ...outcome.stock,
    '',
  ]
  for (const g of outcome.gestures) {
    const done = spread(g.runs.map((x) => x.ms))
    const block = spread(g.runs.map((x) => x.block))
    const visible = spread(g.runs.flatMap((x) => (x.visible === undefined ? [] : [x.visible])))
    lines.push(`${g.name} (${g.runs.length}×; ${g.note})`)
    if (done) lines.push(`  done     median ${ms(done.median)}, min ${ms(done.min)}, max ${ms(done.max)}; each ${g.runs.map((x) => Math.round(x.ms)).join(', ')}`)
    if (visible) lines.push(`  visible  median ${ms(visible.median)}, min ${ms(visible.min)}, max ${ms(visible.max)}; each ${g.runs.map((x) => (x.visible === undefined ? '-' : Math.round(x.visible))).join(', ')}`)
    if (block) lines.push(`  longest block median ${ms(block.median)}, min ${ms(block.min)}, max ${ms(block.max)}; each ${g.runs.map((x) => Math.round(x.block)).join(', ')}`)
  }
  lines.push('', 'per run, what the adapter of A did (counters and spans; spans overlap): until done, and until rest (done included)')
  for (const g of outcome.gestures)
    for (const x of g.runs) {
      lines.push(`${x.label}: done ${ms(x.ms)}${x.visible === undefined ? '' : `, visible ${ms(x.visible)}`}, longest block ${ms(x.block)}`)
      for (const l of breakdownText(x.atDone)) lines.push(`  until done ${l}`)
      if (JSON.stringify(x.atRest) === JSON.stringify(x.atDone)) lines.push('  until rest: nothing more')
      else for (const l of breakdownText(x.atRest)) lines.push(`  until rest ${l}`)
    }
  lines.push('', ...r.cleanup, `build: ${env.build}`, `cores (hardwareConcurrency): ${env.cores}`, `user agent: ${env.userAgent}`, `at: ${env.at}`)
  return lines.join('\n')
}

export function GestureMeasure() {
  const q = new URLSearchParams(location.search)
  const peers = Math.max(1, Number(q.get('peers') ?? 8))
  const msgs = Math.max(0, Number(q.get('msgs') ?? 10))
  const pending = Math.min(peers, Math.max(0, Number(q.get('pending') ?? 0)))
  const realIdb = (q.get('idb') ?? 'real') !== 'fake'
  const [state, setState] = useState<{ name: 'running'; step: string } | { name: 'done'; text: string } | { name: 'failed'; reason: string }>({ name: 'running', step: 'starting' })
  const [copied, setCopied] = useState<boolean | null>(null)
  const clipboard = useMemo(() => webClipboard(webClock), [])
  const [view, setView] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!view) return
    let cancelled = false
    const o = { peers, msgs, pending, realIdb }
    const env = { ...o, userAgent: navigator.userAgent, cores: navigator.hardwareConcurrency, at: new Date().toISOString(), build: q.get('build') ?? '' }
    void runAndClean(o, view, (step) => !cancelled && setState({ name: 'running', step })).then(
      (r) => !cancelled && setState({ name: 'done', text: resultText(r, env) }),
      (e: unknown) => !cancelled && setState({ name: 'failed', reason: e instanceof Error ? e.message : String(e) }),
    )
    return () => {
      cancelled = true
    }
    // runs once per page load, once the container of the code is there
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 16, maxWidth: 640 }}>
      <h1 style={{ fontSize: 20 }}>Gesture measurement</h1>
      {state.name === 'running' ? <p role="status">Running: {state.step}…</p> : null}
      {state.name === 'failed' ? (
        <p role="alert" style={{ whiteSpace: 'pre-wrap' }}>
          Failed: {state.reason}
        </p>
      ) : null}
      {state.name === 'done' ? (
        <>
          <pre id="result" style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{state.text}</pre>
          <button type="button" onClick={() => void clipboard.copy(state.text).then(setCopied)}>
            Copy result
          </button>
          {copied === null ? null : <span> {copied ? 'copied' : 'copy failed'}</span>}
        </>
      ) : null}
      <div ref={setView} style={{ maxWidth: 380 }} />
    </main>
  )
}
