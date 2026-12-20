// One writer per holder (architecture §3.1): a Web Lock held while a holder is open. A second tab gets
// 'other-writer'. Without the Locks API (old WebView, tests) the lock is granted locally: the opening
// goes ahead, but nothing proves that no other writer exists, and the acquisition says so.

/** A granted acquisition. */
export interface WriterLock {
  /** ends the acquisition */
  release(): void
  /** true only when a real exclusive lock is held (every cooperating writer asks for the same lock),
   *  never for one granted locally: a store may then answer reads from memory (store-idb.ts) */
  readonly exclusive: boolean
}

export interface SingleWriter {
  /** the granted lock, or null when another tab holds it */
  acquire(): Promise<WriterLock | null>
}

export function webLockWriter(locks: LockManager | null | undefined, name = 'wot-v3-holder'): SingleWriter {
  return {
    acquire() {
      if (!locks) return Promise.resolve({ release: () => undefined, exclusive: false })
      return new Promise((resolve, reject) => {
        let release: () => void = () => undefined
        const held = new Promise<void>((r) => (release = r))
        locks
          .request(name, { ifAvailable: true }, async (lock) => {
            if (!lock) {
              resolve(null)
              return
            }
            resolve({ release, exclusive: true })
            await held
          })
          .catch(reject)
      })
    },
  }
}
