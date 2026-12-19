// The measuring parts of harness.html?measure=gestures (gesture-measure.tsx), without React, so they are
// tested on their own (tests/harness/gesture-timing.test.ts).

/** How long `fn` takes to its result, and the longest block of the main thread meanwhile: the largest gap
 *  between two turns of a zero-delay ticker, the last one up to the result included (a block right before
 *  the result leaves no later turn to see it). The ticker ends, also when `fn` throws. */
export async function timed<T>(fn: () => Promise<T>, now: () => number = () => performance.now()): Promise<{ value: T; ms: number; block: number }> {
  let running = true
  let last = now()
  let block = 0
  const channel = new MessageChannel()
  channel.port1.onmessage = () => {
    const t = now()
    block = Math.max(block, t - last)
    last = t
    if (running) channel.port2.postMessage(null)
  }
  channel.port2.postMessage(null)
  const t0 = now()
  try {
    const value = await fn()
    const end = now()
    block = Math.max(block, end - last)
    return { value, ms: end - t0, block }
  } finally {
    running = false
    channel.port1.close()
    channel.port2.close()
  }
}

/** The result of a port command, or a thrown error naming the step: a refused or failed command never
 *  counts as a measurement. */
export function succeeded<T>(r: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }, step: string): T {
  if (!r.ok) throw new Error(`${step} failed: ${JSON.stringify(r.error)}`)
  return r.value
}

/** Runs `round` until `calm()` holds after two rounds in a row; throws when it does not within `limit`
 *  rounds, so a run that never comes to rest is reported, not measured. */
export async function untilCalm(round: () => Promise<void>, calm: () => boolean, limit: number, what: string): Promise<void> {
  let quiet = 0
  for (let i = 0; i < limit; i++) {
    await round()
    quiet = calm() ? quiet + 1 : 0
    if (quiet >= 2) return
  }
  throw new Error(`${what}: no rest after ${limit} rounds`)
}

/** median (the mean of the two middle values for an even count), minimum and maximum; null for none */
export function spread(values: readonly number[]): { median: number; min: number; max: number } | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  const median = s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
  return { median, min: s[0]!, max: s[s.length - 1]! }
}

/** `median …, min …, max …; each …` of rounded milliseconds; null for no values */
export function spreadText(values: readonly number[]): string | null {
  const s = spread(values)
  if (!s) return null
  const ms = (x: number) => `${Math.round(x)} ms`
  return `median ${ms(s.median)}, min ${ms(s.min)}, max ${ms(s.max)}; each ${values.map((x) => Math.round(x)).join(', ')}`
}

/** one line per kind of a probe snapshot (perf.ts): counters by name, then spans as `n× total ms` */
export function breakdownText(snap: { readonly counts: Readonly<Record<string, number>>; readonly spans: Readonly<Record<string, { readonly n: number; readonly ms: number }>> }): string[] {
  const counts = Object.keys(snap.counts)
    .sort()
    .map((k) => `${k} ${snap.counts[k]}`)
  const spans = Object.keys(snap.spans)
    .sort()
    .map((k) => `${k} ${snap.spans[k]!.n}× ${Math.round(snap.spans[k]!.ms)} ms`)
  return [`counts: ${counts.join(', ') || 'none'}`, `spans: ${spans.join(', ') || 'none'}`]
}

/** What one conversation of the measured device holds: messages received, own messages, and the own
 *  ones not delivered (by delivery phase, `accepted.held` apart from `accepted`, and by id). Read from
 *  the conversation's items as the port shows them. */
export interface ConversationStock {
  readonly contact: string
  readonly received: number
  readonly sent: number
  /** own messages whose delivery is not `delivered`, by phase */
  readonly undelivered: Readonly<Record<string, number>>
  /** the ids of those messages */
  readonly undeliveredIds: readonly string[]
}

export function conversationStock(
  contact: string,
  items: readonly { readonly kind: string; readonly id?: string; readonly origin?: string; readonly delivery?: { readonly phase: string; readonly held?: boolean } | null }[],
): ConversationStock {
  let received = 0
  let sent = 0
  const undelivered: Record<string, number> = {}
  const undeliveredIds: string[] = []
  for (const i of items) {
    if (i.kind !== 'message') continue
    if (i.origin === 'received') received++
    else {
      sent++
      const d = i.delivery
      // held by the recipient's answer: arrived there, open (DeliveryState `accepted` with `held`)
      const phase = d ? (d.phase === 'accepted' && d.held ? 'accepted.held' : d.phase) : 'unknown'
      if (phase !== 'delivered') {
        undelivered[phase] = (undelivered[phase] ?? 0) + 1
        undeliveredIds.push(i.id ?? '')
      }
    }
  }
  return { contact, received, sent, undelivered, undeliveredIds }
}

/** The stock of the measured device against what the run built: `contacts` contacts, and per contact
 *  `received` and `sent` messages, of the sent ones `accepted` taken by the carrier and not delivered
 *  (phase `accepted` only, not `accepted.held`), the rest delivered (per contact: the offline ones got
 *  more). Across all conversations the undelivered messages are exactly the ones named in `open` (their
 *  ids as the sends answered), and the sync's own count of open messages (`pendingOut` of its last
 *  attempt) is `open.length`. Returns what differs, empty when it holds; a conversation of a contact
 *  named twice counts as a difference, so a helper that always answers with the same contact is seen. */
export function stockProblems(
  expected: { readonly contacts: number; readonly received: number; readonly sent: (contact: string) => number; readonly accepted: (contact: string) => number; readonly open: readonly string[] },
  found: { readonly contacts: number; readonly conversations: readonly ConversationStock[]; readonly pendingOut: number | undefined },
): string[] {
  const out: string[] = []
  if (found.contacts !== expected.contacts) out.push(`${found.contacts} contacts, expected ${expected.contacts}`)
  if (found.conversations.length !== expected.contacts) out.push(`${found.conversations.length} conversations read, expected ${expected.contacts}`)
  const names = new Set<string>()
  for (const c of found.conversations) {
    if (names.has(c.contact)) out.push(`contact ${c.contact} named twice`)
    names.add(c.contact)
    if (c.received !== expected.received) out.push(`${c.contact}: ${c.received} messages received, expected ${expected.received}`)
    const sent = expected.sent(c.contact)
    if (c.sent !== sent) out.push(`${c.contact}: ${c.sent} messages sent, expected ${sent}`)
    const accepted = expected.accepted(c.contact)
    const open = Object.entries(c.undelivered).filter(([, n]) => n > 0)
    if (open.length !== (accepted > 0 ? 1 : 0) || (accepted > 0 && c.undelivered.accepted !== accepted))
      out.push(`${c.contact}: own messages not delivered ${open.map(([p, n]) => `${p} ${n}`).join(', ') || 'none'}, expected ${accepted > 0 ? `accepted ${accepted}` : 'none'}`)
  }
  const ids = found.conversations.flatMap((c) => c.undeliveredIds)
  const want = new Set(expected.open)
  const stray = ids.filter((id) => !want.has(id))
  const missing = expected.open.filter((id) => !ids.includes(id))
  if (stray.length > 0) out.push(`not delivered but not sent while offline: ${stray.join(', ')}`)
  if (missing.length > 0) out.push(`sent while offline but not open: ${missing.join(', ')}`)
  if (found.pendingOut !== expected.open.length) out.push(`the last sync held ${found.pendingOut ?? 'no count of'} open messages, expected ${expected.open.length}`)
  return out
}

/** Deletes the named databases of `idb`, one after the other; per name what happened: `deleted`,
 *  `blocked` (a connection stayed open and did not close within `ms`; the deletion stays pending and
 *  completes once it closes) or the error. Never throws: a cleanup that failed is reported, not hidden. */
export async function deleteDatabases(idb: IDBFactory, names: readonly string[], ms: number): Promise<{ name: string; result: string }[]> {
  const out: { name: string; result: string }[] = []
  for (const name of names) {
    const result = await new Promise<string>((resolve) => {
      let blocked = false
      const timer = setTimeout(() => resolve(blocked ? 'blocked' : `no answer within ${ms} ms`), ms)
      const done = (r: string) => {
        clearTimeout(timer)
        resolve(r)
      }
      try {
        const req = idb.deleteDatabase(name)
        req.onsuccess = () => done('deleted')
        req.onerror = () => done(`error: ${req.error?.message ?? 'unknown'}`)
        req.onblocked = () => {
          blocked = true
        }
      } catch (e) {
        done(`error: ${e instanceof Error ? e.message : String(e)}`)
      }
    })
    out.push({ name, result })
  }
  return out
}

/** Watches whether the page stays visible: a browser throttles the timers of a hidden page (a locked phone, a
 *  tab in the background), so a run during which it was hidden measured the throttle, not the app.
 *  `hidden()` counts the times it was hidden since the start, a page hidden at the start included. */
export function watchVisibility(doc: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>): { hidden(): number; stop(): void } {
  let hidden = doc.visibilityState === 'visible' ? 0 : 1
  const on = () => {
    if (doc.visibilityState !== 'visible') hidden++
  }
  doc.addEventListener('visibilitychange', on)
  return { hidden: () => hidden, stop: () => doc.removeEventListener('visibilitychange', on) }
}

/** The counts of a measurement from the page's query: whole numbers within their bounds, the defaults where a
 *  parameter is absent. A value that is no whole number (a fraction, a word, Infinity) or out of bounds is
 *  refused with the parameter's name: a run sized by it would not be the run its result describes. */
export function measureCounts(q: URLSearchParams): { peers: number; msgs: number; pending: number } {
  const count = (name: string, fallback: number, min: number, max: number): number => {
    const raw = q.get(name)
    if (raw === null) return fallback
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name}=${raw}: a whole number from ${min} to ${max} is expected`)
    return n
  }
  const peers = count('peers', 8, 1, 500)
  return { peers, msgs: count('msgs', 10, 0, 1000), pending: count('pending', 0, 0, peers) }
}
