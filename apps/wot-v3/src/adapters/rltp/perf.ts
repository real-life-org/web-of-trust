// A measuring probe for the adapter (harness.html?measure=gestures): counters and spans at the places
// where the adapter reads and writes its stores, calls the holder, syncs and publishes. Optional
// everywhere: without a probe the adapter does no extra work. Spans overlap (a sync contains its view
// reads, its projection and its publish; a holder call contains what it awaits).

export interface PerfProbe {
  /** adds `n` (default 1) to a counter */
  count(name: string, n?: number): void
  /** starts a span; the returned function ends it and adds its duration to the span's total */
  span(name: string): () => void
}

export interface PerfSnapshot {
  readonly counts: Readonly<Record<string, number>>
  readonly spans: Readonly<Record<string, { readonly n: number; readonly ms: number }>>
  /** per counter, the `n` of its last `count` (e.g. the bytes of the last commit) */
  readonly last: Readonly<Record<string, number>>
}

export interface MemoryPerfProbe extends PerfProbe {
  snapshot(): PerfSnapshot
  reset(): void
}

export function createPerfProbe(now: () => number = () => performance.now()): MemoryPerfProbe {
  let counts: Record<string, number> = {}
  let last: Record<string, number> = {}
  let spans: Record<string, { n: number; ms: number }> = {}
  /** a span started before a reset adds nothing after it */
  let epoch = 0
  return {
    count(name, n = 1) {
      counts[name] = (counts[name] ?? 0) + n
      last[name] = n
    },
    span(name) {
      const t0 = now()
      const at = epoch
      let ended = false
      return () => {
        if (ended || at !== epoch) return
        ended = true
        const s = (spans[name] ??= { n: 0, ms: 0 })
        s.n++
        s.ms += now() - t0
      }
    },
    snapshot() {
      return {
        counts: { ...counts },
        spans: Object.fromEntries(Object.entries(spans).map(([k, v]) => [k, { ...v }])),
        last: { ...last },
      }
    },
    reset() {
      epoch++
      counts = {}
      last = {}
      spans = {}
    },
  }
}

/** `fn` inside the span `name` of `perf`, ended also when `fn` throws; without a probe just `fn()` */
export function inSpan<T>(perf: PerfProbe | undefined, name: string, fn: () => Promise<T>): Promise<T> {
  if (!perf) return fn()
  const end = perf.span(name)
  return (async () => {
    try {
      return await fn()
    } finally {
      end()
    }
  })()
}
