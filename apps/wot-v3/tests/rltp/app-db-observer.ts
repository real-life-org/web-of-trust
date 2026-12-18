// A test's look into an app-db the session writes: a fresh opening per look. The session's own app-db
// keeps its values in memory (one writer per device), so a second, long-lived instance would show what it
// read first and never what the session wrote after.
import { idbAppDb, type AppDb } from '../../src/adapters/rltp/app-db'

export function appDbObserver(opts: Parameters<typeof idbAppDb>[0]): Pick<AppDb, 'name' | 'readAll' | 'get' | 'close'> {
  const look = async <T>(fn: (db: AppDb) => Promise<T>): Promise<T> => {
    const db = idbAppDb(opts)
    try {
      return await fn(db)
    } finally {
      db.close()
    }
  }
  return {
    name: opts.name,
    readAll: () => look((db) => db.readAll()),
    get: <T>(store: Parameters<AppDb['get']>[0], key: string) => look((db) => db.get<T>(store, key)),
    close: () => undefined,
  }
}
