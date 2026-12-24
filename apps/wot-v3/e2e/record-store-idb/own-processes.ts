// Killing processes of a test's own browser, and no other. The browser names its processes by the ids of its own
// PID namespace. Where a wrapper started it in another one (a container, a sandbox), the same numbers are other
// processes here. So an id counts only when /proc shows the browser below the process that started it (this one)
// and the named process below the browser.
import { readFileSync } from 'node:fs'

export interface NamedProcess {
  readonly type: string
  readonly id: number
}

/** the parent of a process as this namespace sees it; null: there is no such process */
function parentOf(pid: number): number | null {
  try {
    // the name in the second field may hold spaces and brackets: the fields count from its last bracket
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
  } catch (e) {
    const code = (e as { code?: string }).code
    if (code === 'ENOENT' || code === 'ESRCH') return null
    throw e
  }
}

/** whether `pid` is a descendant of `ancestor`; null: it, or one between them, is gone */
function isBelow(pid: number, ancestor: number): boolean | null {
  for (let p: number | null = pid; ; ) {
    p = parentOf(p)
    if (p === null) return null
    if (p === ancestor) return true
    if (p <= 1) return false
  }
}

/** Kills (SIGKILL) every renderer among the processes a browser named, `starter` the process that started the
 *  browser; the ids it killed. One that ended by itself is left out. Throws, and kills nothing, when the browser's
 *  own id is not that of a descendant of `starter`, or a renderer is not one of the browser. */
export function killRenderersOf(processes: readonly NamedProcess[], starter: number = process.pid): number[] {
  if (parentOf(process.pid) === null) throw new Error('no /proc here: which processes are the browser\'s cannot be told, nothing was killed')
  const browser = processes.find((p) => p.type === 'browser')
  if (!browser) throw new Error('the browser does not name its own process, nothing was killed')
  if (isBelow(browser.id, starter) !== true)
    throw new Error(`the browser names itself process ${browser.id}, which is no process started by this test (${starter}): it runs in another PID namespace (a wrapper in WOT_CHROME_PATH?) or was not started here; nothing was killed`)
  const renderers = processes.filter((p) => p.type === 'renderer').map((p) => p.id)
  const foreign = renderers.filter((pid) => isBelow(pid, browser.id) === false)
  if (foreign.length > 0) throw new Error(`the renderers ${foreign.join(', ')} are no descendants of the browser ${browser.id}; nothing was killed`)
  return renderers.filter((pid) => {
    // looked at again right before: an id may have been given to another process since
    if (isBelow(pid, browser.id) !== true) return false
    try {
      process.kill(pid, 'SIGKILL')
      return true
    } catch (e) {
      if ((e as { code?: string }).code === 'ESRCH') return false
      throw e
    }
  })
}
