// harness.html?measure=gestures (harness target only): how long the gestures a person feels take on the
// device it runs on. Phone A meets `peers` people over the connection ceremony and the mediator double,
// writes `msgs` messages with each and gets as many back; then A shows its code, gives trust and sends a
// message, three times each. Per gesture: the time to its result and the longest block of the main thread
// meanwhile (the largest gap between two turns of a zero-delay ticker). The loopback devices of the
// harness (harness/loopback.ts): the real adapter and the real library, in-memory IndexedDB. Copies the
// result as text. Parameters: `peers` (default 8), `msgs` (default 10).
import { useEffect, useMemo, useState } from 'react'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import type { ContactId } from '../src/port'
import { virtualClock } from '../src/platform/fake'
import { webClipboard, webClock } from '../src/platform/web'
import { LOOPBACK_PHRASES, loopbackDevice, meetOverCeremony, type LoopbackDevice } from './loopback'
import { mediatorDouble, phoneNet } from './mediator-double'

interface Row {
  readonly label: string
  readonly ms: number
  readonly block: number
}

/** the longest gap between two turns of a zero-delay ticker while `fn` runs: the main thread's longest block */
async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number; block: number }> {
  let running = true
  let last = performance.now()
  let block = 0
  const channel = new MessageChannel()
  channel.port1.onmessage = () => {
    const t = performance.now()
    block = Math.max(block, t - last)
    last = t
    if (running) channel.port2.postMessage(null)
  }
  channel.port2.postMessage(null)
  const t0 = performance.now()
  const value = await fn()
  const ms = performance.now() - t0
  running = false
  channel.port1.close()
  return { value, ms, block }
}

async function run(peers: number, msgs: number, progress: (s: string) => void): Promise<{ setupMs: number; rows: Row[] }> {
  if (!globalThis.crypto?.subtle) throw new Error('no WebCrypto here: open the page over https or as localhost (see README)')
  const med = mediatorDouble()
  const clock = virtualClock(Date.now(), 'UTC')
  const phones: LoopbackDevice[] = []
  const make = async (id: string, words: string, seed: number) => {
    const d = await loopbackDevice({ carrier: { mediator: { did: med.did, net: phoneNet(med.net).net } }, id, name: id, words, clock, seed, ceremony: 'shared-connect' })
    phones.push(d)
    return d
  }
  const busy = (d: LoopbackDevice) => {
    const s = d.port.session() as { transportBusy(): number; timerBusy(): number; holderBusy?: () => number } | null
    return (s?.transportBusy() ?? 0) + (s?.timerBusy() ?? 0) + (s?.holderBusy?.() ?? 0)
  }
  const settle = async () => {
    let last = ''
    for (let i = 0, calm = 0; i < 2000 && calm < 2; i++) {
      await med.settled()
      for (const p of phones) await p.port.session()?.idle()
      await new Promise((r) => setTimeout(r, 0))
      const now = JSON.stringify(phones.map((p) => p.port.session()?.models()?.revision))
      calm = phones.every((p) => busy(p) === 0) && now === last ? calm + 1 : 0
      last = now
    }
  }
  const t0 = performance.now()
  const A = await make('A', LOOPBACK_PHRASES[0], 31)
  const ids: ContactId[] = []
  for (let i = 0; i < peers; i++) {
    progress(`meeting ${i + 1} of ${peers}`)
    const P = await make(`P${i}`, generateMnemonic(wordlist), 100 + i * 7)
    const { bAtA, aAtB } = await meetOverCeremony(A, P, settle)
    ids.push(bAtA)
    for (let m = 0; m < msgs; m++) {
      await A.port.trust.send(`c:${bAtA}`, `hello ${m} from A`, `d-${i}-${m}`).done
      await P.port.trust.send(`c:${aAtB}`, `hello ${m} back`, `e-${i}-${m}`).done
    }
    await settle()
  }
  const setupMs = performance.now() - t0
  const rows: Row[] = []
  const measure = async (label: string, fn: () => Promise<unknown>) => {
    progress(label)
    const r = await timed(fn)
    rows.push({ label, ms: r.ms, block: r.block })
    await settle()
  }
  for (let i = 0; i < 3; i++) await measure(`show code #${i + 1}`, () => A.port.trust.showCard().done)
  for (let i = 0; i < Math.min(3, ids.length); i++) await measure(`give trust #${i + 1}`, () => A.port.trust.giveTrust(ids[i]!).done)
  for (let i = 0; i < Math.min(3, ids.length); i++) await measure(`send message #${i + 1}`, () => A.port.trust.send(`c:${ids[i]!}`, 'one more', `last-${i}`).done)
  return { setupMs, rows }
}

export function resultText(r: { setupMs: number; rows: readonly Row[] }, env: { peers: number; msgs: number; userAgent: string; cores: number; at: string; build: string }): string {
  return [
    'WoT v3 gesture measurement',
    `${env.peers} contacts, ${env.msgs} messages each way per contact; setup ${(r.setupMs / 1000).toFixed(1)} s`,
    ...r.rows.map((x) => `${x.label.padEnd(18)} ${String(Math.round(x.ms)).padStart(6)} ms   longest block ${String(Math.round(x.block)).padStart(5)} ms`),
    `build: ${env.build}`,
    `cores (hardwareConcurrency): ${env.cores}`,
    `user agent: ${env.userAgent}`,
    `at: ${env.at}`,
  ].join('\n')
}

export function GestureMeasure() {
  const q = new URLSearchParams(location.search)
  const peers = Math.max(1, Number(q.get('peers') ?? 8))
  const msgs = Math.max(0, Number(q.get('msgs') ?? 10))
  const [state, setState] = useState<{ name: 'running'; step: string } | { name: 'done'; text: string } | { name: 'failed'; reason: string }>({ name: 'running', step: 'starting' })
  const [copied, setCopied] = useState<boolean | null>(null)
  const clipboard = useMemo(() => webClipboard(webClock), [])
  useEffect(() => {
    let cancelled = false
    const env = { peers, msgs, userAgent: navigator.userAgent, cores: navigator.hardwareConcurrency, at: new Date().toISOString(), build: q.get('build') ?? '' }
    void run(peers, msgs, (step) => !cancelled && setState({ name: 'running', step })).then(
      (r) => !cancelled && setState({ name: 'done', text: resultText(r, env) }),
      (e: unknown) => !cancelled && setState({ name: 'failed', reason: e instanceof Error ? e.message : String(e) }),
    )
    return () => {
      cancelled = true
    }
    // runs once per page load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 16, maxWidth: 640 }}>
      <h1 style={{ fontSize: 20 }}>Gesture measurement</h1>
      {state.name === 'running' ? <p role="status">Running: {state.step}…</p> : null}
      {state.name === 'failed' ? <p role="alert">Failed: {state.reason}</p> : null}
      {state.name === 'done' ? (
        <>
          <pre id="result" style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{state.text}</pre>
          <button type="button" onClick={() => void clipboard.copy(state.text).then(setCopied)}>
            Copy result
          </button>
          {copied === null ? null : <span> {copied ? 'copied' : 'copy failed'}</span>}
        </>
      ) : null}
    </main>
  )
}
