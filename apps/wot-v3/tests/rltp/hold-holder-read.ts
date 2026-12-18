// A hold point inside a holder store read, for the tests of what happens while one is in flight: the
// store's IndexedDB read of the stored row, before the snapshot is handed out. A test file opts in with
//   vi.mock('../../src/adapters/rltp/idb', async (orig) => holdingIdb(await orig()))
// and sets `holderRead.hold` to a function of the database name; the read waits for what it returns.
import type * as IdbModule from '../../src/adapters/rltp/idb'

export const holderRead: { hold: ((db: string) => Promise<void> | void) | null } = { hold: null }

type Idb = typeof IdbModule

export function holdingIdb(orig: Idb): Idb {
  return {
    ...orig,
    async req<T>(r: IDBRequest<T>): Promise<T> {
      const source = r.source as IDBObjectStore | null
      const hold = holderRead.hold
      // the request's handlers are set at once (its result must not pass unheard); the hold comes after
      const result = orig.req(r)
      if (hold && source && 'transaction' in source && source.name === 'holder' && source.transaction.mode === 'readonly') await hold(source.transaction.db.name)
      return result
    },
  }
}
