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
