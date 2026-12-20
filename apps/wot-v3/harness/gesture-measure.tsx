// harness.html?measure=gestures (harness target only): how long the gestures a person feels take on the
// device it runs on, and where the time goes. Phone A meets `peers` people over the connection ceremony
// and the mediator double, writes `msgs` messages with each and gets as many back; the first `pending`
// people then go offline and A writes each of them 3 more, which stay undelivered. The stock of A is
// checked before anything is measured. Then A shows its code, gives trust and sends a message, five times
// each (as far as there are contacts). Per gesture: the time to its result, the longest block of the main
// thread meanwhile (the largest gap between two turns of a zero-delay ticker), and what the adapter of A
// did (perf.ts: counters and spans) until the result and until the phones came to rest; for the code also
// the time until the real QR component is on screen, for the message the time until it shows in A's real
// conversation screen, sent from its composer (send-visible.tsx). The loopback devices of the harness
// (harness/loopback.ts): the real adapter and the real library; A on the browser's IndexedDB (`idb=real`,
// in databases of its own under a prefix of the run, deleted after it; harness/measure-scope.ts) or the
// in-memory one (`idb=fake`), the others always in memory.
// A is the only owner of its databases in a run, so its holder store answers reads from memory
// (store-idb.ts, exclusive); `reads=row` measures the row check per read instead.
// Copies the result as text. Parameters: `peers` (default 8), `msgs` (default 10), `pending` (default 0),
// `idb` (default real), `reads` (default memory; `row`).
import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import type { ContactId, ConversationKey } from '../src/port'
import { conversationScreen, frame } from './send-visible'
import { virtualClock } from '../src/platform/fake'
import { webClipboard, webClock } from '../src/platform/web'
import { QrCode } from '../src/ui/components'
import { LOOPBACK_PHRASES, loopbackDevice, meetOverCeremony, type LoopbackDevice } from './loopback'
import { mediatorDouble, phoneNet } from './mediator-double'
import { CARRIER_TICK_MS, createPerfProbe, type PerfSnapshot } from '../src/adapters/rltp'
import { measureScope } from './measure-scope'
import { measureCounts, breakdownText, phaseTally, commitRows, commitTableText, conversationStock, spreadText, stockProblems, succeeded, timed, timelineText, untilCalm, watchVisibility, type ConversationStock } from './gesture-timing'

/** the times a gesture is measured */
const RUNS = 5
/** the messages A writes to each offline contact */
const PENDING_MSGS = 3

interface Run {
  readonly label: string
  /** the contact the gesture went to was online or offline; null for a gesture without one */
  readonly where: 'online' | 'offline' | null
  readonly ms: number
  readonly block: number
  /** the code only: until the QR component is on screen (two animation frames after it rendered; its
   *  removal afterwards not included) */
  readonly visible?: number
  /** the message only: the delivery phase the conversation showed for it when it first appeared */
  readonly visiblePhase?: string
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
  /** A's holder store answers reads from memory (exclusive); a row check per read otherwise */
  readonly memoryReads: boolean
}

interface Outcome {
  readonly setupMs: number
  readonly stock: string[]
  readonly gestures: readonly Gesture[]
}

/** `idb`: the factory of A (the run's scope of the browser's IndexedDB); the in-memory one when null */
async function run(o: Options, idb: IDBFactory | null, view: HTMLElement, progress: (s: string) => void, track: (A: LoopbackDevice) => void): Promise<Outcome> {
  if (!globalThis.crypto?.subtle) throw new Error('no WebCrypto here: open the page over https or as localhost (see README)')
  const med = mediatorDouble()
  const clock = virtualClock(Date.now(), 'UTC')
  const probe = createPerfProbe()
  const phones: LoopbackDevice[] = []
  const nets = new Map<LoopbackDevice, ReturnType<typeof phoneNet>>()
  /** `measured`: the phone the probe watches, on `idb` when given */
  const make = async (id: string, words: string, seed: number, measured?: { idb?: IDBFactory; exclusive: boolean }) => {
    const net = phoneNet(med.net)
    const d = await loopbackDevice({
      carrier: { mediator: { did: med.did, net: net.net } },
      id,
      name: id,
      words,
      clock,
      seed,
      ceremony: 'shared-connect',
      ...(measured ? { perf: probe, exclusive: measured.exclusive, ...(measured.idb ? { idb: measured.idb } : {}) } : {}),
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
  // A is the measured phone: its probe, and with idb=real the run's scope of the browser's IndexedDB.
  // Its databases are its own (a fresh in-memory IndexedDB, or names under the run's prefix that no one
  // else opens), so it may answer reads from memory as the app does under the Web Lock
  const A = await make('A', LOOPBACK_PHRASES[0], 31, { exclusive: o.memoryReads, ...(idb ? { idb } : {}) })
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
  /** the ids of the messages A wrote while their recipients were offline */
  const open: string[] = []
  for (const { id, phone } of peersOf.slice(0, o.pending)) {
    progress(`writing to ${phone.id} offline`)
    nets.get(phone)!.setOnline(false)
    phone.platform.network.set('offline')
    offline.add(id)
    for (let m = 0; m < PENDING_MSGS; m++) open.push(succeeded(await A.port.trust.send(`c:${id}`, `pending ${m} from A`, `p-${phone.id}-${m}`).done, `A's message ${m} to ${phone.id} (offline)`).messageId)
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
  // the open messages as the sync of A counts them (`pendingOut` of its last attempt): a digest, not delivered
  const pendingOut = probe.snapshot().last['sync.pendingOut']
  const problems = stockProblems(
    // a message to an offline contact is taken by the mediator: `ok`, then `accepted`, never delivered
    { contacts: o.peers, received: o.msgs, sent: (id) => o.msgs + (offline.has(id as ContactId) ? PENDING_MSGS : 0), accepted: (id) => (offline.has(id as ContactId) ? PENDING_MSGS : 0), open },
    { contacts: contacts.status === 'ready' ? contacts.value.length : -1, conversations, pendingOut },
  )
  if (problems.length > 0) throw new Error(`the stock of A is not what the run built: ${problems.join('; ')}`)
  const undelivered: Record<string, number> = {}
  for (const c of conversations) for (const [phase, n] of Object.entries(c.undelivered)) undelivered[phase] = (undelivered[phase] ?? 0) + n
  const openOut = Object.values(undelivered).reduce((a, b) => a + b, 0)
  const lastChars = probe.snapshot().last['store.commit.chars']
  const stock = [
    `stock of A checked: ${o.peers} contacts; each conversation ${o.msgs} received and ${o.msgs} sent, delivered` +
      (o.pending > 0 ? `; to each of the ${o.pending} offline ${PENDING_MSGS} more, accepted by the mediator, not delivered` : ''),
    `own messages of A not delivered before measuring: ${openOut}` + (openOut > 0 ? ` (${Object.entries(undelivered).map(([p, n]) => `${p} ${n}`).join(', ')}), exactly the ones written while offline` : ''),
    `open messages the sync of A reads a delivery status for (sync.pendingOut of its last attempt): ${pendingOut ?? 'none counted'}`,
    `state of A: last commit before measuring ${lastChars === undefined ? 'unknown' : `${lastChars} characters`} (JSON text of the holder state)`,
  ]

  // online contacts first: their gestures come to rest with delivery and receipt
  const targets = [...peersOf.filter((p) => !offline.has(p.id)), ...peersOf.filter((p) => offline.has(p.id))].slice(0, RUNS)
  const measure = async <T,>(
    label: string,
    to: ContactId | null,
    fn: (start: number) => Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }>,
    show?: (value: T) => Promise<() => void>,
    /** a gesture whose screen shows it while it runs (the message): read after rest, its `visible` in
     *  `performance.now()` time, and the phase shown then */
    watched?: () => Promise<{ visible?: number; phase?: string }>,
  ): Promise<Run> => {
    const where = to === null ? null : offline.has(to) ? 'offline' : 'online'
    label = `${label}${where === 'offline' ? ' (offline)' : ''}`
    progress(label)
    await settle()
    probe.reset()
    probe.mark('gesture.start', label)
    const at: { done?: PerfSnapshot; ms?: number; visible?: number; start?: number; remove?: () => void } = {}
    let r: Awaited<ReturnType<typeof timed<Awaited<ReturnType<typeof fn>>>>>
    try {
      r = await timed(async () => {
        const start = performance.now()
        at.start = start
        const result = await fn(start)
        at.ms = performance.now() - start
        probe.mark('gesture.done', result.ok ? 'ok' : 'failed')
        at.done = probe.snapshot()
        if (show && result.ok) {
          at.remove = await show(result.value)
          at.visible = performance.now() - start
        }
        return result
      })
    } finally {
      at.remove?.()
    }
    succeeded(r.value, label)
    await settle()
    probe.mark('gesture.rest')
    // the screen's two frames may end after the device is at rest: waited for here, after the rest mark
    const w = await watched?.()
    if (watched && w?.visible === undefined) throw new Error(`${label}: the message did not show in the conversation in time`)
    if (w?.visible !== undefined) at.visible = w.visible - at.start!
    return { label, where, ms: at.ms!, block: r.block, ...(at.visible === undefined ? {} : { visible: at.visible }), ...(w?.phase === undefined ? {} : { visiblePhase: w.phase }), atDone: at.done!, atRest: probe.snapshot() }
  }
  // the real component in a container of the page, then two frames: the code is painted. Returns its
  // removal, which the measurement runs after taking the time
  const showQr = async (value: { qr: string }): Promise<() => void> => {
    const root = createRoot(view)
    const remove = () => {
      root.unmount()
      view.replaceChildren()
    }
    try {
      flushSync(() => root.render(<QrCode value={value.qr} label="connection code" tooLarge="code too large" />))
      if (!view.querySelector('svg')) throw new Error('show code: the QR component drew no code')
      await frame()
      await frame()
      return remove
    } catch (e) {
      remove()
      throw e
    }
  }
  const showRuns: Run[] = []
  for (let i = 0; i < RUNS; i++) showRuns.push(await measure(`show code #${i + 1}`, null, () => A.port.trust.showCard().done, showQr))
  const trustRuns: Run[] = []
  for (const [i, t] of targets.entries()) trustRuns.push(await measure(`give trust #${i + 1}`, t.id, () => A.port.trust.giveTrust(t.id).done))
  const sendRuns: Run[] = []
  // the message as a person sends it: the real conversation screen of A, the text typed into its composer, the
  // send button tapped (useDraft, as in the app); `visible` when the new text is in the thread and two frames
  // passed, the phase shown then, and each change of the shown phase on the timeline until rest
  for (const [i, t] of targets.entries()) {
    // a minute later than what came before, as a person writes (its effects settle before the measurement):
    // own messages of the same millisecond have no fixed order in the thread, and the delivery line stands
    // under the last of a run
    clock.advance(60_000)
    const text = `measured message ${i + 1} ${Math.random().toString(36).slice(2, 8)}`
    const screen = await conversationScreen(A, `c:${t.id}` as ConversationKey, view, text, probe)
    try {
      sendRuns.push(await measure(`send message #${i + 1}`, t.id, () => screen.tap(), undefined, screen.seen))
    } finally {
      screen.remove()
    }
  }
  return {
    setupMs,
    stock,
    gestures: [
      { name: 'show code', note: 'until the result, and until the real QR component is on screen (visible)', runs: showRuns },
      { name: 'give trust', note: 'until the result only: no screen of the app is rendered here', runs: trustRuns },
      { name: 'send message', note: 'until the result, and until the new message shows in the real conversation screen (visible), sent from its composer', runs: sendRuns },
    ],
  }
}

/** The run, and after it (also after a failure, also one while A was set up) the cleanup of A's
 *  databases in the browser's IndexedDB. With idb=real A works under a prefix of this run (measure-scope.ts),
 *  made before A opens anything: the run never opens, lists or deletes a database outside it. A is locked
 *  when it was set up (its session closes its databases), then every database under the prefix is
 *  deleted, and leftovers of aborted measurement runs (older prefixes). What the cleanup did is part of
 *  the result, a failed deletion included. */
async function runAndClean(o: Options, view: HTMLElement, progress: (s: string) => void): Promise<{ outcome: Outcome; cleanup: string[] }> {
  const scope = o.realIdb ? measureScope(globalThis.indexedDB) : null
  let A: LoopbackDevice | null = null
  const clean = async (): Promise<string[]> => {
    if (!scope) return ['IndexedDB of A: in memory (fake-indexeddb), nothing to delete']
    const out: string[] = []
    const a: LoopbackDevice | null = A
    if (a) await a.port.runtime.lock('user').catch((e: unknown) => out.push(`locking A failed: ${e instanceof Error ? e.message : String(e)}`))
    const { own, stale } = await scope.clean(5000)
    const list = (ds: typeof own) => ds.map((d) => `${d.name} ${d.result}`).join(', ')
    out.push(`databases of this run (prefix ${scope.prefix}) deleted: ${own.length > 0 ? list(own) : 'none were made'}`)
    if (stale.length > 0) out.push(`databases of aborted measurement runs deleted: ${list(stale)}`)
    return out
  }
  let outcome: Outcome
  try {
    outcome = await run(o, scope?.idb ?? null, view, progress, (d) => (A = d))
  } catch (e) {
    const cleanup = await clean().catch((c: unknown) => [`cleanup failed: ${c instanceof Error ? c.message : String(c)}`])
    throw new Error(`${e instanceof Error ? e.message : String(e)}\n${cleanup.join('\n')}`)
  }
  return { outcome, cleanup: await clean() }
}

const ms = (x: number) => `${Math.round(x)} ms`
const visibleText = (x: Run) => (x.visible === undefined ? '' : `, visible ${ms(x.visible)}${x.visiblePhase === undefined ? '' : ` (shown: ${x.visiblePhase})`}`)

export function resultText(
  r: { outcome: Outcome; cleanup: readonly string[] },
  env: Options & { userAgent: string; cores: number; at: string; build: string },
): string {
  const { outcome } = r
  const lines = [
    'WoT v3 gesture measurement',
    `${env.peers} contacts, ${env.msgs} messages each way per contact, ${env.pending} contacts offline with ${PENDING_MSGS} messages each; IndexedDB of A: ${env.realIdb ? 'the browser\'s' : 'in memory (fake-indexeddb)'}; setup ${(outcome.setupMs / 1000).toFixed(1)} s`,
    `store reads of A: ${env.memoryReads ? 'from memory (exclusive)' : 'row check per read'}`,
    ...outcome.stock,
    '',
  ]
  for (const g of outcome.gestures) {
    lines.push(`${g.name} (${g.runs.length}×; ${g.note})`)
    // online and offline apart: the work after the act differs (delivery and receipt, or none)
    for (const where of [null, 'online', 'offline'] as const) {
      const runs = g.runs.filter((x) => x.where === where)
      if (runs.length === 0) continue
      const head = where === null ? '' : `${where} `
      const done = spreadText(runs.map((x) => x.ms))
      const visible = spreadText(runs.flatMap((x) => (x.visible === undefined ? [] : [x.visible])))
      const block = spreadText(runs.map((x) => x.block))
      if (done) lines.push(`  ${head}done     ${done}`)
      if (visible) lines.push(`  ${head}visible  ${visible}`)
      if (block) lines.push(`  ${head}longest block ${block}`)
    }
    const first = g.runs[0]
    const phases = phaseTally(g.runs.flatMap((x) => (x.visiblePhase === undefined ? [] : [x.visiblePhase])))
    if (phases) lines.push(`  phase shown at visible: ${phases}`)
    if (first) lines.push(`  first run (${first.label}): done ${ms(first.ms)}${visibleText(first)}, longest block ${ms(first.block)}`)
  }
  lines.push(
    '',
    'per run, what the adapter of A did, until done and until rest (done included). Counters count what started, spans what ended; spans overlap and are no split of the total.',
    'holder.call counts write-gate calls (gate.run), not holder methods: their spans overlap and include waiting; sync.holderReads counts the snapshots the sync read its views from (holder.views()).',
  )
  for (const g of outcome.gestures)
    for (const x of g.runs) {
      lines.push(`${x.label}: done ${ms(x.ms)}${visibleText(x)}, longest block ${ms(x.block)}`)
      for (const l of breakdownText(x.atDone)) lines.push(`  until done ${l}`)
      if (JSON.stringify([x.atRest.counts, x.atRest.spans]) === JSON.stringify([x.atDone.counts, x.atDone.spans])) lines.push('  until rest: nothing more')
      else for (const l of breakdownText(x.atRest)) lines.push(`  until rest ${l}`)
    }
  lines.push(
    '',
    'timelines of the first and the last run of each gesture, until rest: +<ms from the start of the run> <event> <detail>.',
    'call.start/call.end: a holder call through the write gate (#number, label; the end names the holder methods it called). Calls run side by side; the indent is the number of calls open, not the call an event belongs to.',
    'store.read/store.commit name the holder call whose step the library runs (its queue runs one step at a time, in the order the methods were called). holder.events: the events of a commit, by kind.',
    'sync.ask: who asked for a sync and whether it joined one already asked for; sync.queued.end: the serial queue reached it; sync.quiet: it waits until no holder call runs; sync.wait.end: it starts.',
    'ui.message.shown: the new message is in the conversation screen (with the phase the model gives it); ui.message.visible: two frames later (with the phase shown then); ui.message.phase: each phase shown, from the screen\'s updates.',
  )
  for (const g of outcome.gestures) {
    const picked = g.runs.length > 1 ? [g.runs[0]!, g.runs[g.runs.length - 1]!] : g.runs
    for (const x of picked) {
      lines.push('', `timeline ${x.label}:`)
      for (const l of timelineText(x.atRest.timeline, x.atRest.dropped, 'gesture.rest')) lines.push(`  ${l}`)
      if (g.name === 'send message') for (const l of commitTableText(commitRows(x.atRest.timeline))) lines.push(`  ${l}`)
    }
  }
  lines.push('', ...r.cleanup, `build: ${env.build}`, `cores (hardwareConcurrency): ${env.cores}`, `user agent: ${env.userAgent}`, `at: ${env.at}`)
  return lines.join('\n')
}

export function GestureMeasure() {
  const q = new URLSearchParams(location.search)
  const counts = useMemo(() => {
    try {
      return measureCounts(q)
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
    // the query does not change while the page is open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const { peers, msgs, pending } = typeof counts === 'string' ? { peers: 0, msgs: 0, pending: 0 } : counts
  const realIdb = (q.get('idb') ?? 'real') !== 'fake'
  const memoryReads = (q.get('reads') ?? 'memory') !== 'row'
  const [state, setState] = useState<{ name: 'running'; step: string } | { name: 'done'; text: string } | { name: 'failed'; reason: string }>({ name: 'running', step: 'starting' })
  const [copied, setCopied] = useState<boolean | null>(null)
  const clipboard = useMemo(() => webClipboard(webClock), [])
  const [view, setView] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!view) return
    // counts that are no whole numbers within their bounds: nothing is set up
    if (typeof counts === 'string') {
      setState({ name: 'failed', reason: counts })
      return
    }
    let cancelled = false
    const o = { peers, msgs, pending, realIdb, memoryReads }
    const env = { ...o, userAgent: navigator.userAgent, cores: navigator.hardwareConcurrency, at: new Date().toISOString(), build: q.get('build') ?? '' }
    // a hidden page is throttled: the screen is kept on while the run lasts, and a run during which the
    // page was hidden anyway is reported as not valid instead of showing its numbers
    const seen = watchVisibility(document)
    type Lock = { release(): Promise<void> }
    const locks = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<Lock> } }).wakeLock
    let lock: Lock | null = null
    let ended = false
    // a lock granted after the end of the run (the request may resolve late) is released at once
    const keepAwake = () => {
      if (document.visibilityState === 'visible')
        void locks?.request('screen').then(
          (l) => {
            if (ended) void l.release().catch(() => undefined)
            else lock = l
          },
          () => undefined,
        )
    }
    keepAwake()
    // the browser drops the lock when the page is hidden; it is taken again when the page is back
    document.addEventListener('visibilitychange', keepAwake)
    const end = () => {
      ended = true
      seen.stop()
      document.removeEventListener('visibilitychange', keepAwake)
      void lock?.release().catch(() => undefined)
    }
    const throttled = () => (seen.hidden() > 0 ? `the page was hidden ${seen.hidden()} time(s) during the run (screen off, phone locked or tab in the background): the browser throttles a hidden page, so these numbers are not a measurement. Keep the phone unlocked and this tab in front, then reload.` : null)
    void runAndClean(o, view, (step) => !cancelled && setState({ name: 'running', step }))
      .then(
        (r) => {
          const why = throttled()
          // a run not valid still reports what its cleanup did
          if (!cancelled) setState(why ? { name: 'failed', reason: `${why}\n${r.cleanup.join('\n')}` } : { name: 'done', text: resultText(r, env) })
        },
        (e: unknown) => !cancelled && setState({ name: 'failed', reason: `${e instanceof Error ? e.message : String(e)}${throttled() ? ` (${throttled()})` : ''}` }),
      )
      .finally(end)
    return () => {
      cancelled = true
      end()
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
