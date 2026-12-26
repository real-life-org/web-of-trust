// The databases of one gesture measurement run on the browser's IndexedDB (harness.html?measure=gestures,
// idb=real). The page shares its origin with the app (the simulator is published under the app's
// domain), so a run works in a world of its own: every database it opens, deletes or lists carries a
// prefix unique to the run (`wot-measure-<time>-<random>-`). The adapter and the identity runtime of the
// run see only the names below the prefix, without it; what they take for orphans is the run's own.
// Nothing outside the prefix is opened, listed to the run or deleted.

import { deleteDatabases } from './gesture-timing'

/** the start of every measurement prefix */
export const MEASURE_PREFIX = 'wot-measure-'
/** a database of another run whose prefix is older than this is a leftover of an aborted run */
export const STALE_AFTER_MS = 60 * 60 * 1000

/** A database a measurement run made, by its whole name: the prefix as `measureScope` writes it (the time in
 *  base 36, eight hex digits of salt) and one of the databases a session opens under it (the adapter's two, the
 *  rows of holder-rows.ts) for a namespace of the identity runtime (`n` and sixteen hex digits). Anything else
 *  under `wot-measure-` is not ours. */
const OWN_NAME = /^(wot-measure-([0-9a-z]{8,9})-[0-9a-f]{8}-)wot-v3-(?:holder|app|rows|rowkey)-n[0-9a-f]{16}$/
/** no measurement run is older than this page (December 2026): an earlier time in a name is no time of ours */
const FIRST_RUN_MS = Date.UTC(2026, 11, 1)

/** the time a measurement run's database name carries, or null where the name is not one of a run's */
export function runTimeOf(name: string, now: number): number | null {
  const m = OWN_NAME.exec(name)
  if (!m) return null
  const at = parseInt(m[2]!, 36)
  // the canonical writing of a plausible time only: a base-36 word that merely parses is no time
  return at.toString(36) === m[2] && at >= FIRST_RUN_MS && at <= now ? at : null
}

/** the run prefix of a measurement run's database name, or null */
function prefixOf(name: string): string | null {
  return OWN_NAME.exec(name)?.[1] ?? null
}

/** The Web Locks of the origin, where the browser has them. A run holds a lock named by its prefix for as
 *  long as it lives (a build of a large stock may take hours): another run's sweep never deletes the
 *  databases of a run that is still alive, however old its prefix. */
interface Locks {
  request(name: string, opts: { mode: 'shared' | 'exclusive' }, fn: () => Promise<void>): Promise<void>
  query(): Promise<{ held?: { name?: string }[] }>
}
const locksOf = (): Locks | null => ((globalThis.navigator as { locks?: Locks } | undefined)?.locks ?? null)

async function heldNames(locks: Locks | null): Promise<Set<string> | null> {
  if (!locks) return null
  try {
    return new Set(((await locks.query()).held ?? []).flatMap((l) => (l.name ? [l.name] : [])))
  } catch {
    return null
  }
}

export interface MeasureScope {
  /** this run's prefix */
  readonly prefix: string
  /** the factory the run writes to: the origin's, with every name under the prefix */
  readonly idb: IDBFactory
  /** deletes this run's databases (the listed ones under its prefix and every one it opened, also
   *  where the browser cannot list), then the leftovers of measurement runs older than
   *  STALE_AFTER_MS; each with its result */
  clean(ms: number): Promise<{ own: { name: string; result: string }[]; stale: { name: string; result: string }[]; alive: string[] }>
  /** ends the run's lock (after clean; also when the page goes away the browser ends it) */
  release(): void
}

function randomHex(): string {
  const b = new Uint8Array(4)
  globalThis.crypto.getRandomValues(b)
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
}

async function listed(origin: IDBFactory): Promise<string[] | null> {
  if (typeof origin.databases !== 'function') return null
  try {
    return (await origin.databases()).map((d) => d.name).filter((n): n is string => typeof n === 'string')
  } catch {
    return null
  }
}

export function measureScope(origin: IDBFactory, opts: { now?: number; random?: string; locks?: Locks | null } = {}): MeasureScope {
  const now = opts.now ?? Date.now()
  const prefix = `${MEASURE_PREFIX}${now.toString(36)}-${opts.random ?? randomHex()}-`
  const locks = opts.locks === undefined ? locksOf() : opts.locks
  let release: () => void = () => undefined
  if (locks) {
    const ended = new Promise<void>((r) => (release = r))
    void locks.request(prefix, { mode: 'exclusive' }, () => ended).catch(() => undefined)
  }
  /** every name the run opened, with the prefix: the cleanup where the browser cannot list */
  const opened = new Set<string>()
  const idb = {
    open(name: string, version?: number) {
      opened.add(prefix + name)
      return version === undefined ? origin.open(prefix + name) : origin.open(prefix + name, version)
    },
    deleteDatabase: (name: string) => origin.deleteDatabase(prefix + name),
    cmp: (a: unknown, b: unknown) => origin.cmp(a, b),
    // absent where the origin's factory has none: the identity runtime then probes the names it knows
    ...(typeof origin.databases === 'function'
      ? {
          databases: async () =>
            (await origin.databases()).flatMap((d) => (d.name?.startsWith(prefix) ? [{ ...d, name: d.name.slice(prefix.length) }] : [])),
        }
      : {}),
  } as unknown as IDBFactory
  return {
    prefix,
    idb,
    async clean(ms) {
      const all = await listed(origin)
      const own = new Set([...(all ?? []).filter((n) => n.startsWith(prefix)), ...opened])
      const held = await heldNames(locks)
      const alive: string[] = []
      const stale = (all ?? []).filter((n) => {
        if (n.startsWith(prefix)) return false
        const at = runTimeOf(n, now)
        if (at === null || now - at <= STALE_AFTER_MS) return false
        // an older run still alive (its lock held): not a leftover
        if (held?.has(prefixOf(n) ?? '')) {
          alive.push(n)
          return false
        }
        return true
      })
      return { own: await deleteDatabases(origin, [...own], ms), stale: await deleteDatabases(origin, stale, ms), alive }
    },
    release: () => release(),
  }
}
