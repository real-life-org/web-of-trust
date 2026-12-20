// The write gate (architecture §3.1 "Schreibtor", N2): the only way to the holder's methods. A call is
// taken only for the current generation while the gate is open; it counts running calls, and drain()
// resolves when none runs. Results reach transport and ingest only if their generation still holds
// when they return.
// Calls through the gate are not serialized: several run at once (an act waits in the library's queue
// while a sync reads, a hand-over runs while an act is open). The library serializes them: every holder
// method puts exactly one step into its one queue, synchronously when called, and the steps run in that
// order (engine #enqueue). With a timeline probe the gate keeps, per holder method called, the call it was
// called in; the step running now is the oldest one whose method has not returned (`inHolder`), and a
// store commit is attributed to it.

import { mark, type PerfProbe } from './perf'

export class GateClosedError extends Error {
  constructor() {
    super('write gate closed')
    this.name = 'GateClosedError'
  }
}

export interface Gate<H> {
  readonly generation: number
  isOpen(): boolean
  /** runs fn on the holder if the gate is open; rejects with GateClosedError otherwise. `label` names the
   *  call on the probe's timeline only (what is called: an act, a hand-over, a view read) */
  run<R>(fn: (h: H) => Promise<R>, label?: string): Promise<R>
  /** holder calls running now (tests, harness: rest means 0) */
  running(): number
  /** with a timeline probe: the call and holder method the library's queue runs now (`#<n> <label>
   *  <method>`), with the number of methods queued behind it; null without a probe or when none runs */
  inHolder(): string | null
  /** S1: no new call is taken */
  close(): void
  /** S2: resolves when no call runs, at the latest after `ms` */
  drain(ms: number, timer: (ms: number) => Promise<void>): Promise<void>
}

interface Invocation {
  readonly call: number
  readonly label: string
  readonly method: string
  settled: boolean
}

/** the holder as `fn` of call `call` sees it: each method records its invocation until its promise
 *  settles. Built per call only with a timeline probe; a method is called on the holder itself, getters
 *  read through */
function traced<H>(holder: H, call: number, label: string, calls: Invocation[], used: string[]): H {
  const out: Record<string, unknown> = {}
  const src = holder as Record<string, unknown>
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(holder as object))) {
    if (d.get) {
      Object.defineProperty(out, key, { enumerable: true, get: () => src[key] })
      continue
    }
    const v = d.value as unknown
    if (typeof v !== 'function') {
      out[key] = v
      continue
    }
    out[key] = (...args: unknown[]) => {
      const inv: Invocation = { call, label, method: key, settled: false }
      calls.push(inv)
      used.push(key)
      const settle = () => {
        inv.settled = true
        while (calls[0]?.settled) calls.shift()
      }
      let r: unknown
      try {
        r = (v as (...a: unknown[]) => unknown).apply(holder, args)
      } catch (e) {
        settle()
        throw e
      }
      if (r !== null && typeof r === 'object' && typeof (r as { then?: unknown }).then === 'function') (r as Promise<unknown>).then(settle, settle)
      else settle()
      return r
    }
  }
  return out as H
}

/** `perf`: counts each call taken (`holder.call`) and times it, what it awaits included; on its timeline
 *  `call.start` and `call.end` with the call's number and label; the end names the holder methods it called */
export function createGate<H>(holder: H, generation: number, perf?: PerfProbe): Gate<H> {
  let open = true
  let running = 0
  let waiters: (() => void)[] = []
  const timeline = perf?.mark !== undefined
  let seq = 0
  /** the holder methods called through the gate whose promise has not settled, in the order called */
  const calls: Invocation[] = []
  const settle = () => {
    if (running > 0) return
    const w = waiters
    waiters = []
    for (const r of w) r()
  }
  return {
    generation,
    isOpen: () => open,
    running: () => running,
    inHolder() {
      const now = calls.find((c) => !c.settled)
      if (!now) return null
      const behind = calls.filter((c) => !c.settled).length - 1
      return `#${now.call} ${now.label} ${now.method}${behind > 0 ? ` (${behind} queued behind)` : ''}`
    },
    async run(fn, label) {
      if (!open) throw new GateClosedError()
      running++
      perf?.count('holder.call')
      const end = perf?.span('holder.call')
      if (!timeline) {
        try {
          return await fn(holder)
        } finally {
          end?.()
          running--
          settle()
        }
      }
      const call = ++seq
      const name = label ?? 'unlabelled'
      const used: string[] = []
      mark(perf, 'call.start', `#${call} ${name}`)
      let outcome = 'failed'
      try {
        const r = await fn(traced(holder, call, name, calls, used))
        outcome = 'ok'
        return r
      } finally {
        end?.()
        running--
        mark(perf, 'call.end', `#${call} ${name} ${outcome} [${used.join(', ')}]`)
        settle()
      }
    },
    close() {
      open = false
    },
    drain(ms, timer) {
      if (running === 0) return Promise.resolve()
      return Promise.race([new Promise<void>((r) => waiters.push(r)), timer(ms)])
    },
  }
}
