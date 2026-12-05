// A service for the login tests: the library's own `createLoginService` on a store in memory, with a
// did:webvh log of its own, behind a `fetch` that lays the wallet's three exchanges on it and adds
// nothing (the log, the request, the POST through `receiveForm`). Every exchange is recorded.
import { create, toJsonl, vh, webvh } from '@real-life/trust-protocol/did-log'
import { REQUEST_MEDIA_TYPE } from '@real-life/trust-protocol/login'
import { createLoginService, LOGIN_PATHS, memoryLoginStock, type LoginService } from '@real-life/trust-protocol/login-service'

export const LOGIN_APP = 'https://web-of-trust.de/a'

/** an Ed25519 key of the test as the library's signer: the raw public key and a raw signature */
async function signer() {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  return { publicKey, sign: async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, bytes as BufferSource)) }
}

export interface Exchange {
  readonly method: string
  readonly url: string
  readonly body?: string
  /** what the service answered (a POST's answer may still not arrive: `lose`) */
  readonly status: number
}

export interface ServiceWorld {
  readonly host: string
  readonly origin: string
  readonly did: string
  readonly service: LoginService
  readonly exchanges: Exchange[]
  readonly posts: () => Exchange[]
  /** the next POST is taken by the service and its answer does not arrive */
  lose: boolean
  /** nothing reaches the service */
  down: boolean
  /** the answer of every POST, instead of the service's own (the service still takes the POST) */
  answer: null | (() => Response)
  readonly fetch: typeof fetch
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z')

export async function serviceWorld(clock: { now(): number }, host = 'dienst.example'): Promise<ServiceWorld> {
  const made = new Map<string, Promise<Awaited<ReturnType<typeof signer>>>>()
  const key = (label: string) => {
    let k = made.get(label)
    if (!k) made.set(label, (k = signer()))
    return k
  }
  const keys = { update: (n: number) => key(`update ${n}`), auth: (n: number) => key(`auth ${n}`) }
  const log = await create({ profile: webvh(host), updateKey: await key('update 0'), next: [(await key('update 1')).publicKey], authKey: (await key('auth 0')).publicKey, time: iso(clock.now() - 60_000) })
  const did = String(log[0]?.state.id)
  const service = createLoginService({ did, keys, now: () => clock.now(), store: memoryLoginStock().connect(), profile: vh, random: (n) => crypto.getRandomValues(new Uint8Array(n)), appLink: LOGIN_APP, name: 'Dienst' })
  await service.open({ log: toJsonl(log) })
  const origin = `https://${host}`
  const exchanges: Exchange[] = []
  const text = (status: number, type: string, body: string) => new Response(body, { status, headers: { 'Content-Type': type } })
  const world: ServiceWorld = {
    host,
    origin,
    did,
    service,
    exchanges,
    posts: () => exchanges.filter((e) => e.method === 'POST'),
    lose: false,
    down: false,
    answer: null,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (world.down) throw new TypeError('network')
      const record = (res: Response, body?: string) => {
        exchanges.push({ method, url, status: res.status, ...(body !== undefined ? { body } : {}) })
        return res
      }
      if (method === 'GET' && url === `${origin}/.well-known/did.jsonl`) {
        const served = await service.didLog()
        return record(served === null ? text(404, 'text/plain', '') : text(200, 'text/jsonl', served))
      }
      const requests = origin + LOGIN_PATHS.request
      if (method === 'GET' && url.startsWith(requests)) {
        const jwt = await service.requestObject(url.slice(requests.length))
        return record(jwt === null ? text(404, 'text/plain', '') : text(200, REQUEST_MEDIA_TYPE, jwt))
      }
      if (method === 'POST' && url === origin + LOGIN_PATHS.response) {
        const body = String(init?.body ?? '')
        const reply = await service.receiveForm(body)
        const res = record(world.answer ? world.answer() : text(reply.status, 'application/json', reply.body), body)
        if (world.lose) {
          world.lose = false
          throw new TypeError('network')
        }
        return res
      }
      return record(text(404, 'text/plain', ''))
    }) as typeof fetch,
  }
  return world
}
