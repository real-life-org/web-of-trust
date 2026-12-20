// A store-and-forward double of the VTI mediator (the live double of the wire): ATM HTTP, DID
// resolution and the socket are replaced (the wire's `net` seam), the TSP and DIDComm crypto is the
// real vti-tsp-js / vti-didcomm-js code. A port of the double in trust-protocol
// binding/test/wire-demux.test.mjs for the browser and the app's tests: two phones of the harness
// share one double in one page.
//
// What it does, as the dev instance was measured to (binding/README.md "Gemessene Betriebsfakten"),
// on TSP 1.0 as a mediator from 0.45 speaks it (VTI Mediator Adapter Profile 0.28 §7):
//  - every envelope is read with the 1.0 library: a frame of another version (Rev 3 included) is
//    dropped without an error, as is one that is no TSP frame at all;
//  - a binary TSP frame is relayed only when its envelope sender is the socket's authenticated DID;
//    any other frame vanishes without an error;
//  - a frame addressed to the mediator itself is a routed message: opened with the current X25519
//    key (a frame sealed to a key it no longer holds is dropped silently), its next hop taken, and the
//    inner message passed on unchanged; any other frame is routed on its envelope receiver;
//  - a single-layer frame on a client's own socket is relayed unless local direct delivery is off
//    (`refuseDirect`, mediator 0.45's code default; `LOCAL_DIRECT_DELIVERY_ALLOWED=true` turns it on):
//    then it is dropped and the sender's socket gets the mediator's problem report
//    `e.p.direct_delivery.denied`; `refuseNextDirect` refuses only the next one, with any code;
//  - every frame for a client is held until the client acks it (messages-received over sha256 of the
//    qb64 text) and offered again whenever that client's socket opens.
// Fault switches (`faults`) let tests and the harness make it refuse, drop or expire.

import { x25519 } from '@noble/curves/ed25519.js'
import { didKey, jwk, multibase, pack as didcommPack, peekSkid, unpack as didcommUnpack } from '@openvtc/vti-didcomm-js'
import { decodeEnvelope, describeVersion, isRevisionError, nextHop, peekRevision, unpack as tspUnpack } from '@openvtc/vti-tsp-js'
import { peerClient } from '../src/adapters/rltp/shared-connect-wire'
import { peerKeys } from '../src/adapters/rltp/wire'

export const DOUBLE_DID = 'did:example:mediator-double'

const b64u = (u8: Uint8Array): string => {
  let bin = ''
  for (const b of u8) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
const hex = (u8: Uint8Array) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('')
const sha256hex = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n))
const unb64u = (s: string): Uint8Array => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

/** the TSP 1.0 version marker in the qb64 text of a frame */
export const TSP_1_0 = 'YTSP-BAA'
/** the Rev 3 version marker (TSP 0.2), which a mediator or a peer still on Rev 3 sends */
export const TSP_REV_3 = 'YTSP-AAC'

/** A 1.0 frame marked as another TSP version (Rev 3 by default): the bytes a Rev 3 peer or mediator
 *  would put on the wire for the same message. The envelope layout of Rev 3 and 1.0 is the same; only
 *  the marker differs, and the 1.0 library refuses the frame from it before any key is touched. */
export function remark(qb2: Uint8Array, marker: string = TSP_REV_3): Uint8Array {
  const text = b64u(qb2)
  if (!text.includes(TSP_1_0)) throw new Error('not a TSP 1.0 frame')
  return unb64u(text.replace(TSP_1_0, marker))
}

/** the version a frame declares, named as the library names it, or why it has none */
const versionOf = (qb2: Uint8Array): string => {
  try {
    const v = peekRevision(qb2)
    return describeVersion(v.major, v.minor)
  } catch (e) {
    return isRevisionError(e) && e.major !== undefined && e.minor !== undefined ? describeVersion(e.major, e.minor) : 'not a TSP frame'
  }
}

/** The switches of the double; each holds until it is set back (a test or the harness decides). */
export interface DoubleFaults {
  /** ATM: authentication answers 503 (the mediator unreachable for a handshake) */
  authDown: boolean
  /** access tokens expire this many seconds after issue (default 600) */
  tokenSeconds: number
  /** routed frames are accepted and carried to no one (a mediator that does not carry routed) */
  dropRouted: boolean
  /** new sockets fail to open (the network gone below the socket) */
  refuseSockets: boolean
  /** the next DIDComm text frame (an ack) of this DID closes its socket on the way */
  closeOnNextText: string | null
  /** local direct delivery off: every single-layer frame is refused with the problem report
   *  `e.p.direct_delivery.denied` on the sender's socket */
  refuseDirect: boolean
  /** the next single-layer frame only is refused, with a problem report of this code */
  refuseNextDirect: string | null
}

/** What the double refused or did under its switches, by client DID (tests count a fault as hit) */
export interface DoubleCounts {
  /** authentications answered (a token issued) */
  readonly auths: Map<string, number>
  /** authentications refused (authDown) */
  authRefused: number
  /** sockets that failed to open (refuseSockets) */
  socketsRefused: number
  /** upgrades refused because their bearer token had expired (1006, as the dev instance answers) */
  expiredRefused: number
}

/** What the double holds that its clients rely on later: its keys, the frames it holds per client, the acks
 *  clients sent (they say which held frames are acked) and the last frame per client. A double restored
 *  from it serves reopened clients as the one it was taken from would (gesture measurement snapshots,
 *  harness/stock-snapshot.ts). Logs (`forwarded`, `direct`, `frames`, `opened`, `dropped`) are not in it. */
export interface MediatorDump {
  readonly xSecret: Uint8Array
  readonly oldSecrets: readonly Uint8Array[]
  readonly held: readonly (readonly [did: string, frames: readonly (readonly [id: string, text: string])[]])[]
  readonly sent: readonly { readonly did: string; readonly data: string }[]
  readonly last: readonly (readonly [did: string, text: string])[]
}

export interface MediatorDouble {
  readonly did: string
  /** its state as a restored double needs it; only at rest (no turn of its own pending) */
  dump(): MediatorDump
  readonly faults: DoubleFaults
  readonly counts: DoubleCounts
  readonly net: { fetch: typeof fetch; resolve: (did: string) => Promise<unknown>; WebSocketImpl: unknown }
  /** inject a frame into a client's socket as the mediator would deliver it (and hold it) */
  deliver(did: string, qb2: Uint8Array): string
  /** a DIDComm message on a client's open socket: by default the mediator's problem report with
   *  `code`; `from` packs it under another identity's key (authcrypt), `type` gives another type */
  report(did: string, code: string, opts?: { from?: { did: string; kid: string; xSecret: Uint8Array }; type?: string }): Promise<void>
  /** the last frame delivered to a client comes once more, acked or not (a duplicate delivery) */
  again(did: string): boolean
  /** the message ids a client has acked */
  ackedBy(did: string): Promise<string[]>
  /** the mediator's key changes; frames sealed to the old one are dropped from now on */
  rotate(): void
  /** every open socket closes (the network drops); the clients reconnect on their own */
  dropAll(): void
  /** frames held for a client (an acked one leaves at the client's next socket open) */
  held(did: string): number
  /** frames held for a client that it has not acked */
  unacked(did: string): Promise<number>
  /** resolves when the double has no turn of its own pending (opens, closes, routing, re-offers) */
  settled(): Promise<void>
  /** the turns of its own pending now (a harness names them when it finds no rest) */
  pending(): number
  openSockets(did: string): number
  publicKey(): Uint8Array
  readonly sockets: Map<string, FakeWs>
  readonly dropped: { why: string; sender: string }[]
  readonly forwarded: { session: string; outer: { sender: string; receiver: string; route: string[] }; inner: Uint8Array; outerBytes: number }[]
  readonly direct: { session: string; sender: string; receiver: string; bytes: Uint8Array }[]
  /** every binary frame a client put on its socket, with the TSP version it declares */
  readonly frames: { session: string; version: string }[]
  readonly opened: string[]
  readonly sent: { did: string; data: string }[]
}

export interface FakeWs {
  readonly did: string
  readyState: number
  onopen: (() => void) | null
  onmessage: ((ev: { data: string }) => void) | null
  onclose: ((ev: { code: number }) => void) | null
  onerror: (() => void) | null
  send(data: string | Uint8Array): void
  close(): void
}

/** `now`: the mediator's own clock for the tokens it issues (default the wall clock); a harness on a
 *  virtual device clock gives it that clock, so tokens expire in device time */
/** `opts.restore`: the state of a double taken with dump(); `opts.log` false keeps none of the logs
 *  (`forwarded`, `direct`, `frames`, `opened`, `dropped` stay empty): a long build keeps no copy of every
 *  frame in memory */
export function mediatorDouble(mediatorDid = DOUBLE_DID, now: () => number = () => Date.now(), opts: { restore?: MediatorDump; log?: boolean } = {}): MediatorDouble {
  let xSecret = opts.restore ? opts.restore.xSecret.slice() : rand(32)
  let xPublic = x25519.getPublicKey(xSecret)
  const oldSecrets: Uint8Array[] = opts.restore ? opts.restore.oldSecrets.map((k) => k.slice()) : []
  const logging = opts.log !== false
  const kid = `${mediatorDid}#key-1`
  const sockets = new Map<string, FakeWs>()
  const sent: MediatorDouble['sent'] = opts.restore ? opts.restore.sent.map((x) => ({ ...x })) : []
  /** a log that keeps nothing when logging is off */
  const logged = <T,>(): T[] => (logging ? [] : Object.assign([] as T[], { push: () => 0 }))
  const dropped = logged<MediatorDouble['dropped'][number]>()
  const forwarded = logged<MediatorDouble['forwarded'][number]>()
  const direct = logged<MediatorDouble['direct'][number]>()
  const frames = logged<MediatorDouble['frames'][number]>()
  const opened = logged<string>()
  /** every socket ever opened, held weakly: a locked opening's sockets stay collectible */
  const all: WeakRef<FakeWs>[] = []
  const faults: DoubleFaults = { authDown: false, tokenSeconds: 600, dropRouted: false, refuseSockets: false, closeOnNextText: null, refuseDirect: false, refuseNextDirect: null }
  const counts: DoubleCounts = { auths: new Map(), authRefused: 0, socketsRefused: 0, expiredRefused: 0 }
  // every turn of its own the double schedules is a job: settled() waits for none to be pending
  let busy = 0
  let idle: (() => void)[] = []
  const job = (p: Promise<unknown>) => {
    busy++
    void p
      .catch(() => undefined)
      .finally(() => {
        busy--
        if (busy > 0) return
        const w = idle
        idle = []
        for (const r of w) r()
      })
  }
  /** a turn of the event loop later (never time) */
  const later = (fn: () => unknown) => job(new Promise<void>((r) => setTimeout(r, 0)).then(fn))

  const resolve = async () => ({
    didDocument: {
      id: mediatorDid,
      verificationMethod: [{ id: kid, type: 'Multikey', controller: mediatorDid, publicKeyMultibase: multibase.encodeMultikey(multibase.MULTICODEC.X25519_PUB, xPublic) }],
      keyAgreement: [kid],
      service: [{ id: `${mediatorDid}#service`, type: ['DIDCommMessaging'], serviceEndpoint: [{ uri: 'https://mediator.example.com/v1' }, { uri: 'wss://mediator.example.com/v1/ws' }] }],
    },
  })

  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    if (faults.authDown) {
      counts.authRefused++
      return new Response('unavailable', { status: 503 })
    }
    const at = Math.floor(now() / 1000)
    if (String(url).endsWith('/challenge')) return new Response(JSON.stringify({ data: { challenge: 'c', session_id: 's' } }), { status: 200 })
    // the answer is authcrypt-packed by the client: its sender key names the DID the token is for
    // (handshakes of several clients may interleave)
    const did = peekSkid(String(init?.body))?.split('#')[0]
    if (!did) return new Response('unauthenticated', { status: 401 })
    counts.auths.set(did, (counts.auths.get(did) ?? 0) + 1)
    // the token names its DID and its expiry; the socket upgrade checks both
    return new Response(JSON.stringify({ data: { access_token: `tok:${did}~${at + faults.tokenSeconds}`, access_expires_at: at + faults.tokenSeconds, refresh_token: 'r', refresh_expires_at: at + 86400 } }), { status: 200 })
  }) as typeof fetch

  const held = new Map<string, Map<string, string>>(opts.restore?.held.map(([did, fs]) => [did, new Map(fs)]) ?? [])
  const last = new Map<string, string>(opts.restore?.last ?? [])
  const toClient = (did: string, qb2: Uint8Array): string => {
    const text = b64u(qb2)
    last.set(did, text)
    let mine = held.get(did)
    if (!mine) held.set(did, (mine = new Map()))
    const box = mine
    job(sha256hex(text).then((id) => box.set(id, text)))
    const ws = sockets.get(did)
    if (ws?.readyState === 1) ws.onmessage?.({ data: text })
    return text
  }

  async function route(session: string, qb2: Uint8Array) {
    let got
    try {
      // a did:key client of a relationship's wire, or the did:peer of a shared-connect enactment's
      got = await tspUnpack(qb2, { receiverDecryptionKey: xSecret, senderSigningKey: (await signerOf(session)).ed })
    } catch (e) {
      dropped.push({ why: isRevisionError(e) ? `TSP version: ${versionOf(qb2)}` : 'not openable with the current key', sender: session })
      return
    }
    if (got.messageType !== 'routed') return void dropped.push({ why: `not routed: ${got.messageType}`, sender: session })
    if (faults.dropRouted) return void dropped.push({ why: 'routed frames not carried', sender: session })
    const step = nextHop(got.hops, got.payload)
    if (step.kind !== 'forward') return void dropped.push({ why: 'no next hop', sender: session })
    forwarded.push({ session, outer: { sender: got.sender, receiver: got.receiver, route: [...got.hops] }, inner: step.inner, outerBytes: qb2.length })
    toClient(step.next, step.inner)
  }

  class Ws implements FakeWs {
    readonly did: string
    readyState = 0
    onopen: (() => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onclose: ((ev: { code: number }) => void) | null = null
    onerror: (() => void) | null = null
    constructor(_url: string, protocols: string[]) {
      const [did = '', exp = '0'] = (protocols[0] ?? '').slice('bearer.tok:'.length).split('~')
      this.did = did
      all.push(new WeakRef(this))
      const expired = now() >= Number(exp) * 1000
      if (expired) counts.expiredRefused++
      if (faults.refuseSockets || expired) {
        if (!expired) counts.socketsRefused++
        later(() => {
          this.readyState = 3
          this.onerror?.()
          this.onclose?.({ code: 1006 })
        })
        return
      }
      this.readyState = 1
      sockets.set(this.did, this)
      opened.push(this.did)
      later(() => {
        this.onopen?.()
        later(() => reoffer(this.did))
      })
    }
    send(data: string | Uint8Array) {
      // as a socket does: a send after close is dropped without an error
      if (this.readyState !== 1) return void dropped.push({ why: 'socket closed', sender: this.did })
      if (typeof data === 'string') {
        if (faults.closeOnNextText === this.did) {
          faults.closeOnNextText = null
          this.close()
          dropped.push({ why: 'socket closed', sender: this.did })
          return
        }
        sent.push({ did: this.did, data })
        return
      }
      const qb2 = new Uint8Array(data)
      frames.push({ session: this.did, version: versionOf(qb2) })
      let env
      try {
        env = decodeEnvelope(qb2).envelope
      } catch (e) {
        // the 1.0 library reads no other version: such a frame vanishes without an error
        return void dropped.push({ why: isRevisionError(e) ? `TSP version: ${versionOf(qb2)}` : 'not a TSP frame', sender: this.did })
      }
      if (env.sender !== this.did) return void dropped.push({ why: "sender is not the socket's DID", sender: env.sender })
      if (env.receiver === mediatorDid) return void job(route(this.did, qb2))
      const refusal = faults.refuseDirect ? 'e.p.direct_delivery.denied' : faults.refuseNextDirect
      if (refusal) {
        faults.refuseNextDirect = null
        dropped.push({ why: refusal, sender: env.sender })
        return void job(problemReport(this, refusal))
      }
      direct.push({ session: this.did, sender: env.sender, receiver: env.receiver, bytes: qb2 })
      toClient(env.receiver, qb2)
    }
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      if (sockets.get(this.did) === this) sockets.delete(this.did)
      later(() => this.onclose?.({ code: 1006 }))
    }
  }

  /** the signing key of a socket's DID (the sender of a routed frame): did:key or did:peer */
  async function signerOf(did: string): Promise<{ ed: Uint8Array }> {
    if (did.startsWith('did:peer:')) {
      const p = await peerClient(did)
      if (p) return { ed: p.ed }
    }
    return { ed: peerKeys(did).signPub }
  }

  /** the client identity of a socket's DID: a did:key of a relationship's wire, or the did:peer of a
   *  shared-connect enactment's */
  async function clientOf(did: string): Promise<{ kid: string; x: Uint8Array }> {
    const peer = did.startsWith('did:peer:') ? await peerClient(did) : null
    if (peer) return peer
    const doc = didKey.resolve(did).didDocument as { keyAgreement?: ({ id: string } | string)[] }
    const first = doc.keyAgreement?.[0]
    return { kid: typeof first === 'string' ? first : (first?.id ?? ''), x: peerKeys(did).encPub }
  }

  /** the mediator's own problem report on a client's socket (authcrypt from the mediator's key), or a
   *  message of another sender or type */
  async function problemReport(ws: FakeWs, code: string, opts: { from?: { did: string; kid: string; xSecret: Uint8Array }; type?: string } = {}) {
    const from = opts.from ?? { did: mediatorDid, kid, xSecret }
    const client = await clientOf(ws.did)
    const packed = await didcommPack({
      message: { id: crypto.randomUUID(), type: opts.type ?? 'https://didcomm.org/report-problem/2.0/problem-report', from: from.did, to: [ws.did], body: { code, comment: 'refused by the mediator double' } },
      sender: { kid: from.kid, privateJwk: jwk.privateJwk('X25519', from.xSecret, x25519.getPublicKey(from.xSecret)) },
      recipient: { kid: client.kid, publicJwk: jwk.publicJwk('X25519', client.x) },
    } as never)
    if (ws.readyState === 1) ws.onmessage?.({ data: typeof packed === 'string' ? packed : JSON.stringify(packed) })
  }

  async function reoffer(did: string) {
    const ws = sockets.get(did)
    const mine = held.get(did)
    if (!mine || ws?.readyState !== 1) return
    const acked = new Set(await ackedBy(did))
    for (const [id, text] of mine) {
      if (acked.has(id)) {
        mine.delete(id)
        continue
      }
      ws.onmessage?.({ data: text })
    }
  }

  async function ackedBy(did: string): Promise<string[]> {
    const { kid: clientKid, x: clientX } = await clientOf(did)
    const ids: string[] = []
    for (const f of sent.filter((s) => s.did === did)) {
      for (const sk of [xSecret, ...oldSecrets]) {
        try {
          const { message } = (await didcommUnpack(f.data, { kid, privateJwk: jwk.privateJwk('X25519', sk, x25519.getPublicKey(sk)) }, { kid: clientKid, publicJwk: jwk.publicJwk('X25519', clientX) })) as unknown as {
            message: { type: string; body: { message_id_list: string[] } }
          }
          // as the mediator from 0.52 on: a list of more than 100 ids is refused whole (the mediator reports it; this double does not)
          if (message.type.endsWith('/messages-received') && message.body.message_id_list.length <= 100) ids.push(...message.body.message_id_list)
          break
        } catch {
          // sealed to another key
        }
      }
    }
    return ids
  }

  return {
    did: mediatorDid,
    dump() {
      if (busy > 0) throw new Error('mediator double: dump while busy')
      return {
        xSecret: xSecret.slice(),
        oldSecrets: oldSecrets.map((k) => k.slice()),
        held: [...held].map(([did, m]) => [did, [...m]] as const),
        sent: sent.map((x) => ({ ...x })),
        last: [...last],
      }
    },
    faults,
    counts,
    net: { fetch: fetchImpl, resolve, WebSocketImpl: Ws },
    deliver: toClient,
    async report(did, code, opts) {
      const ws = sockets.get(did)
      if (ws) await problemReport(ws, code, opts)
    },
    again(did) {
      const text = last.get(did)
      const ws = sockets.get(did)
      if (!text || ws?.readyState !== 1) return false
      ws.onmessage?.({ data: text })
      return true
    },
    ackedBy,
    rotate() {
      oldSecrets.push(xSecret)
      xSecret = rand(32)
      xPublic = x25519.getPublicKey(xSecret)
    },
    dropAll() {
      for (const w of [...sockets.values()]) w.close()
    },
    held: (did) => held.get(did)?.size ?? 0,
    async unacked(did) {
      const acked = new Set(await ackedBy(did))
      return [...(held.get(did)?.keys() ?? [])].filter((id) => !acked.has(id)).length
    },
    async settled() {
      while (busy > 0) await new Promise<void>((r) => idle.push(r))
    },
    pending: () => busy,
    openSockets: (did) => all.map((r) => r.deref()).filter((w) => w?.did === did && w.readyState === 1).length,
    publicKey: () => xPublic,
    sockets,
    dropped,
    forwarded,
    direct,
    frames,
    opened,
    sent,
  }
}

/** The network below one phone's wire, with a switch: offline, a request fails as a network error, a
 *  socket fails to open, and the sockets open at the switch close (the network gone under them). Over
 *  the double, or over the real network (`base` without seams). */
export function phoneNet(base: { fetch?: typeof fetch; resolve?: (did: string) => Promise<unknown>; WebSocketImpl?: unknown; policy?: { allowInsecure?: boolean; allowPrivate?: boolean } } = {}) {
  let online = true
  type Sock = { readyState: number; onerror: (() => void) | null; onclose: ((ev: { code: number }) => void) | null; close(): void }
  const open = new Set<Sock>()
  const Impl = (base.WebSocketImpl ?? globalThis.WebSocket) as unknown as new (url: string, protocols: string[]) => Sock
  /** a socket on the switch: a constructor that returns the real socket, or a dead one while offline */
  function Switched(url: string, protocols: string[]): Sock {
    if (!online) {
      const dead: Sock = { readyState: 3, onerror: null, onclose: null, close: () => undefined }
      setTimeout(() => {
        dead.onerror?.()
        dead.onclose?.({ code: 1006 })
      }, 0)
      return dead
    }
    const ws = new Impl(url, protocols)
    open.add(ws)
    return ws
  }
  let requests = 0
  const fetchImpl = ((...a: Parameters<typeof fetch>) => {
    requests++
    return online ? (base.fetch ?? globalThis.fetch)(...a) : Promise.reject(new TypeError('offline'))
  }) as typeof fetch
  return {
    /** the HTTP requests (ATM handshakes) this phone made */
    requests: () => requests,
    net: { fetch: fetchImpl, ...(base.resolve ? { resolve: base.resolve } : {}), WebSocketImpl: Switched as unknown, ...(base.policy ? { policy: base.policy } : {}) },
    /** the sockets open now close (the network drops under them); new ones open as before */
    drop() {
      for (const ws of [...open]) {
        open.delete(ws)
        if (ws.readyState !== 3) ws.close()
      }
    },
    setOnline(on: boolean) {
      online = on
      if (on) return
      for (const ws of [...open]) {
        open.delete(ws)
        if (ws.readyState !== 3) ws.close()
      }
    },
  }
}
