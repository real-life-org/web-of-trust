// A measuring probe for the adapter (harness.html?measure=gestures): counters and spans at the places
// where the adapter reads and writes its stores, calls the holder, syncs and publishes, and an ordered
// timeline of events that says in what order things happened and which holder call each store commit
// belongs to. Optional everywhere: without a probe the adapter does no extra work. Spans overlap (a sync
// contains its view reads, its projection and its publish; a holder call contains what it awaits).
// Details on the timeline are kinds and counts only: no message contents, keys or ids of people.

export interface PerfProbe {
  /** adds `n` (default 1) to a counter */
  count(name: string, n?: number): void
  /** starts a span; the returned function ends it and adds its duration to the span's total */
  span(name: string): () => void
  /** an event on the run's ordered timeline, at the probe's clock; a probe without a timeline has none */
  mark?(name: string, detail?: string): void
}

/** one event of the timeline: `at` in ms since the start of the run (the probe's creation or reset) */
export interface TimelineEvent {
  readonly at: number
  readonly name: string
  readonly detail: string
}

export interface PerfSnapshot {
  readonly counts: Readonly<Record<string, number>>
  readonly spans: Readonly<Record<string, { readonly n: number; readonly ms: number }>>
  /** per counter, the `n` of its last `count` (e.g. the bytes of the last commit) */
  readonly last: Readonly<Record<string, number>>
  /** the events of the run in the order they happened, up to the cap */
  readonly timeline: readonly TimelineEvent[]
  /** events beyond the cap, not kept */
  readonly dropped: number
}

export interface MemoryPerfProbe extends PerfProbe {
  mark(name: string, detail?: string): void
  snapshot(): PerfSnapshot
  reset(): void
}

/** the events one run keeps at most */
export const TIMELINE_CAP = 600

export function createPerfProbe(now: () => number = () => performance.now(), cap = TIMELINE_CAP): MemoryPerfProbe {
  let counts: Record<string, number> = {}
  let last: Record<string, number> = {}
  let spans: Record<string, { n: number; ms: number }> = {}
  let timeline: TimelineEvent[] = []
  let dropped = 0
  let t0 = now()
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
    mark(name, detail = '') {
      if (timeline.length >= cap) {
        dropped++
        return
      }
      timeline.push({ at: now() - t0, name, detail })
    },
    snapshot() {
      return {
        counts: { ...counts },
        spans: Object.fromEntries(Object.entries(spans).map(([k, v]) => [k, { ...v }])),
        last: { ...last },
        timeline: [...timeline],
        dropped,
      }
    },
    reset() {
      epoch++
      counts = {}
      last = {}
      spans = {}
      timeline = []
      dropped = 0
      t0 = now()
    },
  }
}

/** an event on the timeline of `perf`; `detail` as a function is computed only when there is a timeline */
export function mark(perf: PerfProbe | undefined, name: string, detail?: string | (() => string)): void {
  if (!perf?.mark) return
  perf.mark(name, typeof detail === 'function' ? detail() : (detail ?? ''))
}

/** `fn` inside the span `name` of `perf`, ended also when `fn` throws; on the timeline `<name>.start` and
 *  `<name>.end` (`failed` when it threw). Without a probe just `fn()` */
export function inSpan<T>(perf: PerfProbe | undefined, name: string, fn: () => Promise<T>, detail?: string | (() => string)): Promise<T> {
  if (!perf) return fn()
  const end = perf.span(name)
  mark(perf, `${name}.start`, detail)
  return (async () => {
    let failed = true
    try {
      const r = await fn()
      failed = false
      return r
    } finally {
      end()
      mark(perf, `${name}.end`, failed ? 'failed' : '')
    }
  })()
}

/** starts the span `name` of `perf` and marks `<name>.start`; the returned function ends it once and marks
 *  `<name>.end`. Without a probe undefined: nothing is done */
export function startSpan(perf: PerfProbe | undefined, name: string, detail?: string | (() => string)): (() => void) | undefined {
  if (!perf) return undefined
  const end = perf.span(name)
  mark(perf, `${name}.start`, detail)
  let ended = false
  return () => {
    if (ended) return
    ended = true
    end()
    mark(perf, `${name}.end`)
  }
}
