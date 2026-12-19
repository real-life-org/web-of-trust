// The write gate (architecture §3.1 "Schreibtor", N2): the only way to the holder's methods. A call is
// taken only for the current generation while the gate is open; it counts running calls, and drain()
// resolves when none runs. Results reach transport and ingest only if their generation still holds
// when they return.

import type { PerfProbe } from './perf'

export class GateClosedError extends Error {
  constructor() {
    super('write gate closed')
    this.name = 'GateClosedError'
  }
}

export interface Gate<H> {
  readonly generation: number
  isOpen(): boolean
  /** runs fn on the holder if the gate is open; rejects with GateClosedError otherwise */
  run<R>(fn: (h: H) => Promise<R>): Promise<R>
  /** holder calls running now (tests, harness: rest means 0) */
  running(): number
  /** S1: no new call is taken */
  close(): void
  /** S2: resolves when no call runs, at the latest after `ms` */
  drain(ms: number, timer: (ms: number) => Promise<void>): Promise<void>
}

/** `perf`: counts each call taken (`holder.call`) and times it, what it awaits included */
export function createGate<H>(holder: H, generation: number, perf?: PerfProbe): Gate<H> {
  let open = true
  let running = 0
  let waiters: (() => void)[] = []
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
    async run(fn) {
      if (!open) throw new GateClosedError()
      running++
      perf?.count('holder.call')
      const end = perf?.span('holder.call')
      try {
        return await fn(holder)
      } finally {
        end?.()
        running--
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
