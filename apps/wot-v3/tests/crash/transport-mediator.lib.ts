// The library's side of the VTI mediator matrix (transport-mediator.harness.ts): switchable faults on
// real holders, by the device whose holder is created next (`tag`). A's receive can fail once (a throw,
// or the library's transient rate-limited answer); A's contact view can show the relationship of one
// contact (a later enactment) united into the first relationship of another, as the library's union
// shows it (its line stays a carrier binding of that relationship, fetched from and not sent on); every counterpart of A
// (B, and F, whose displayed card's instance takes A's bundle) records what it answered for. A's
// counter-step can end the process right after the holder committed it.
export const mlib = {
  /** the device whose holder is created next */
  tag: null as string | null,
  /** one-shot: A's next receive throws, or answers rate-limited */
  failReceive: null as null | 'throws' | 'rate-limited',
  /** A's receive of an envelope sealed to `rkid` waits until `until` resolves (a collection held open) */
  holdReceive: null as null | { readonly rkid: string; readonly until: Promise<void>; entered: boolean },
  /** A's contact view (contacts(), and the contacts of views()) shows the relationship of contact `from`
   *  united into the first one of `into`: listed in its `chainedFrom`, its lines among its `bindings` */
  chain: null as null | { readonly into: string; readonly from: string },
  /** the one-shot faults that fired */
  fired: [] as string[],
  /** digests A's counterparts' holders answered with a final disposition */
  received: new Set<string>(),
  /** called right after A's holder committed a receive, before its result returns (a kill point) */
  afterReceive: null as null | ((r: { disposition?: string; events?: { type: string; status?: string }[] }) => void),
  /** called right after A's holder committed a counter-step, before its result returns (a kill point:
   *  between the confirmation and its save) */
  afterCounter: null as null | (() => void),
  /** A's reports of a counterpart's answer (a refusal, a held document) throw while set */
  failAnswerReports: false,
  /** called right after A's holder recorded a report of a counterpart's answer (a kill point) */
  afterAnswerReport: null as null | ((r: { digest: string; status: string }) => void),
  /** the envelope of every entry A's holder ever wrote into its outbox, by entry: the library drops the envelope of
   *  a star once the document is delivered (lib 0.53.0), which can be before the matrix looks at the outbox */
  envelopes: new Map<string, unknown>(),
  /** the holders by device tag (the matrix reads the counterpart's relationships) */
  holders: new Map<string, HolderLike>(),
  reset() {
    mlib.failAnswerReports = false
    mlib.afterAnswerReport = null
    mlib.afterCounter = null
    mlib.failReceive = null
    mlib.fired = []
  },
}

interface Rel {
  id: string
  chainedFrom: string[]
  [k: string]: unknown
}
export interface HolderLike {
  readonly closed: boolean
  receive(env: unknown, when: number, ...rest: unknown[]): Promise<unknown>
  report(r: unknown, when: number): Promise<unknown>
  counter(contactId: string, opts: unknown): Promise<unknown>
  contacts(): Promise<{ id: string; relationships: Rel[] }[]>
  views(): Promise<{ contacts(): readonly { id: string; relationships: Rel[] }[] }>
}
/** a report of a counterpart's answer: a refusal (rejected-by-receiver) or a held document */
const isAnswer = (r: unknown): r is { digest: string; status: string } => {
  const x = r as { status?: string; reason?: string; held?: boolean } | null
  return x !== null && typeof x === 'object' && ((x.status === 'failed' && x.reason === 'rejected-by-receiver') || (x.status === 'accepted' && x.held === true))
}

/** the factory of vi.mock('@real-life/trust-protocol') */
export async function mockLib(importOriginal: <T>() => Promise<T>) {
  const real = await importOriginal<{ createHolder: (...args: unknown[]) => Promise<HolderLike>; InfraError: new (code: string, message: string) => Error }>()
  return {
    ...real,
    createHolder: async (...args: unknown[]) => {
      const tag = mlib.tag
      const ports = args[0] as { store?: { commit(v: unknown, state: unknown): Promise<unknown> } } | undefined
      if (tag === 'A' && ports?.store) {
        const store = ports.store
        const commit = (v: unknown, state: unknown) => {
          const outbox = (state as { outbox?: Record<string, { envelope?: unknown }> } | null)?.outbox ?? {}
          for (const [d, o] of Object.entries(outbox)) if (o.envelope !== undefined) mlib.envelopes.set(d, o.envelope)
          return store.commit(v, state)
        }
        args = [{ ...ports, store: { ...store, commit } }, ...args.slice(1)]
      }
      const h = await real.createHolder(...args)
      /** the contact view as A's holder shows it while a chain is set */
      const fold = <C extends { id: string; relationships: Rel[] }>(cs: readonly C[]): readonly C[] => {
        const chain = tag === 'A' ? mlib.chain : null
        if (!chain) return cs
        const from = cs.find((c) => c.id === chain.from)?.relationships ?? []
        const later = from.map((r) => r.id)
        // the united relationships' lines: kept, fetched from, no longer sent on
        const lines = from.flatMap((r) => (Array.isArray(r.bindings) ? (r.bindings as Record<string, unknown>[]) : [])).map((b) => ({ ...b, sends: false }))
        return cs.map((c) =>
          c.id === chain.from
            ? { ...c, relationships: [] }
            : c.id === chain.into
              ? { ...c, relationships: c.relationships.map((r, i) => (i === 0 ? { ...r, chainedFrom: [...r.chainedFrom, ...later], ...(Array.isArray(r.bindings) ? { bindings: [...(r.bindings as unknown[]), ...lines] } : {}) } : r)) }
              : c,
        )
      }
      const wrapped: HolderLike = {
        ...h,
        get closed() {
          return h.closed
        },
        // every further argument (the options with the line, `via`) reaches the holder unchanged
        receive: async (env: unknown, when: number, ...rest: unknown[]): Promise<unknown> => {
          const held = mlib.holdReceive
          if (tag === 'A' && held && (env as { rkid?: unknown } | null)?.rkid === held.rkid) {
            held.entered = true
            await held.until
          }
          if (tag === 'A' && mlib.failReceive) {
            const f = mlib.failReceive
            mlib.failReceive = null
            mlib.fired.push(`receive/${f}`)
            if (f === 'throws') return Promise.reject(new real.InfraError('storage', 'injected receive failure'))
            return Promise.resolve({ disposition: 'failed', reason: 'rate-limited', stage: 8 })
          }
          return h.receive(env, when, ...rest).then((r) => {
            const x = r as { digest?: string; disposition?: string; reason?: string; events?: { type: string; status?: string }[] }
            if (tag !== 'A' && x.digest && !(x.disposition === 'failed' && x.reason === 'rate-limited')) mlib.received.add(x.digest)
            if (tag === 'A') mlib.afterReceive?.(x)
            return r
          })
        },
        counter: async (contactId: string, opts: unknown): Promise<unknown> => {
          const out = await h.counter(contactId, opts)
          if (tag === 'A') mlib.afterCounter?.()
          return out
        },
        report: async (r: unknown, when: number): Promise<unknown> => {
          if (tag === 'A' && isAnswer(r) && mlib.failAnswerReports) {
            mlib.fired.push('answer/report-throws')
            return Promise.reject(new real.InfraError('storage', 'injected report failure'))
          }
          const out = await h.report(r, when)
          if (tag === 'A' && isAnswer(r)) mlib.afterAnswerReport?.(r)
          return out
        },
        contacts: async () => [...fold(await h.contacts())],
        // a view holds one commit: the chain as set when the view was made, a chain set later shows in the next one
        views: async () => {
          const v = await h.views()
          const contacts = fold(v.contacts())
          return Object.freeze({ ...v, contacts: () => contacts })
        },
      }
      if (tag) mlib.holders.set(tag, wrapped)
      return wrapped
    },
  }
}
