// Hold points in a holder's `views()`, for the tests of what happens while the sync computes from one
// snapshot. A test file opts in with
//   vi.mock('@real-life/trust-protocol', async (orig) => (await import('./hold-holder-views')).withHeldViews(await orig()))
// Every holder the adapter creates is wrapped; `heldViews.holders` names them in the order they were made
// (a fresh one per opening). The hooks run for every holder; a hook decides by `who` whether it waits.

type Holder = Record<string, unknown>
/** the part of the library's HolderViews these tests read (tests do not import the core library) */
export interface HolderViews {
  readonly commitSeq: string
  contacts(): readonly {
    readonly id: string
    readonly canMessage: boolean
    readonly blocked: boolean
    readonly aliases: readonly string[]
    readonly relationships: readonly { readonly id: string; readonly chainedFrom: readonly string[] }[]
  }[]
  inbox(): readonly { readonly id: string }[]
  groupProvenance(groupId: string): Promise<unknown>
}

export const heldViews = {
  created: 0,
  /** the wrapped holder of each opening, by the order it was made */
  holders: new Map<number, Holder>(),
  /** the holder's own methods, unwrapped: a test reads the library's state without passing a hold */
  real: new Map<number, Holder>(),
  /** views() calls that returned a snapshot, per holder */
  views: new Map<number, number>(),
  /** `views()` calls begun, per holder (a call counts in `views` only once it returned) */
  viewsBegun: new Map<number, number>(),
  /** envelopes received, per holder */
  receives: new Map<number, number>(),
  /** every takeMessages, with the inbox ids the library still held right after it */
  takes: [] as { who: number; ids: readonly string[]; left: readonly string[] }[],
  /** every sendMessage and the library's answer (`digest`: the sent document's, from `message.sent`) */
  sends: [] as { who: number; ok: boolean; code?: string; digest?: string }[],
  /** runs after the snapshot is made, before the sync gets it: the snapshot is fixed, later commits are not in it */
  afterViews: null as null | ((who: number, v: HolderViews) => Promise<void> | void),
  /** runs on each snapshot before `afterViews`: answering true drops it, and the sync gets a snapshot made
   *  after the hook (asked again of that one); a hook that waits for an event first makes the sync read the
   *  state after it */
  retakeViews: null as null | ((who: number, v: HolderViews) => Promise<boolean> | boolean),
  /** runs before the snapshot is made: the state it reads is the one after the hook */
  beforeViews: null as null | ((who: number) => Promise<void> | void),
  /** runs after each receive of a holder, before its result returns */
  afterReceive: null as null | ((who: number) => Promise<void> | void),
  /** a document the holder keeps for transport stays with it while this answers true: its hand-over is not
   *  started (the holder offers it again later) */
  keepOut: null as null | ((who: number, entry: { readonly type: string; readonly kind: string }) => boolean),
  /** the types of the documents each holder handed over, in order */
  handed: new Map<number, string[]>(),
  /** runs before each sendMessage of a holder reaches the library (the act is held before its effect) */
  beforeSend: null as null | ((who: number, contactId: string, text: string) => Promise<void> | void),
  /** runs at the start of each groupProvenance of a snapshot */
  provenance: null as null | ((who: number, groupId: string) => Promise<void> | void),
}

/** a hold point that opens once: `reached` when the first caller arrived, `release()` lets it go on */
export function gate() {
  let release!: () => void
  const until = new Promise<void>((r) => (release = r))
  const g = {
    reached: false,
    release,
    async pass() {
      g.reached = true
      await until
    },
  }
  return g
}

export function withHeldViews<M extends { createHolder: (...a: never[]) => Promise<unknown> }>(real: M): M {
  return {
    ...real,
    createHolder: async (...args: never[]) => {
      const h = (await real.createHolder(...args)) as Holder
      const who = heldViews.created++
      const views = h.views as () => Promise<HolderViews>
      const receive = h.receive as (...a: unknown[]) => Promise<unknown>
      const take = h.takeMessages as (...a: unknown[]) => Promise<unknown>
      const inbox = h.inbox as () => Promise<readonly { id: string }[]>
      const handOver = h.handOver as (entry: { readonly type: string; readonly kind: string }, ...rest: unknown[]) => Promise<unknown>
      const send = h.sendMessage as (...a: unknown[]) => Promise<{ ok: boolean; code?: string; events?: readonly { type: string; digest?: string }[] }>
      // the holder is frozen: a copy of its properties with the wrapped methods
      const ds = Object.getOwnPropertyDescriptors(h)
      for (const d of Object.values(ds)) d.configurable = true
      const w = Object.defineProperties({}, ds) as Holder
      Object.defineProperty(w, 'views', {
        value: async () => {
          heldViews.viewsBegun.set(who, (heldViews.viewsBegun.get(who) ?? 0) + 1)
          await heldViews.beforeViews?.(who)
          let v = await views()
          while (await heldViews.retakeViews?.(who, v)) v = await views()
          heldViews.views.set(who, (heldViews.views.get(who) ?? 0) + 1)
          await heldViews.afterViews?.(who, v)
          return Object.freeze({
            ...v,
            groupProvenance: async (groupId: string) => {
              await heldViews.provenance?.(who, groupId)
              return v.groupProvenance(groupId)
            },
          })
        },
      })
      Object.defineProperty(w, 'receive', {
        value: async (...a: unknown[]) => {
          const r = await receive(...a)
          heldViews.receives.set(who, (heldViews.receives.get(who) ?? 0) + 1)
          await heldViews.afterReceive?.(who)
          return r
        },
      })
      Object.defineProperty(w, 'takeMessages', {
        value: async (...a: unknown[]) => {
          const r = await take(...a)
          heldViews.takes.push({ who, ids: [...(a[0] as readonly string[])], left: (await inbox()).map((m) => m.id) })
          return r
        },
      })
      Object.defineProperty(w, 'handOver', {
        value: async (entry: { readonly type: string; readonly kind: string }, ...rest: unknown[]) => {
          if (heldViews.keepOut?.(who, entry)) return false
          heldViews.handed.set(who, [...(heldViews.handed.get(who) ?? []), entry.type])
          return handOver(entry, ...rest)
        },
      })
      Object.defineProperty(w, 'sendMessage', {
        value: async (...a: unknown[]) => {
          await heldViews.beforeSend?.(who, String(a[0]), String(a[1]))
          const r = await send(...a)
          const digest = r.events?.find((e) => e.type === 'message.sent')?.digest
          heldViews.sends.push({ who, ok: r.ok, ...(r.code !== undefined ? { code: r.code } : {}), ...(digest !== undefined ? { digest } : {}) })
          return r
        },
      })
      heldViews.holders.set(who, w)
      heldViews.real.set(who, h)
      return w
    },
  } as M
}
