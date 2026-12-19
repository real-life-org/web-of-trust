// @vitest-environment node
// The connection ceremony (shared-connect 0.1) between two phones over the VTI mediator (double):
// the real adapter on the real library through the port. The shown code is the trigger link, the
// scanner's proposal is a decision at the shower, accepting completes both sides with a contact that
// is carried by the mediator (lib 0.17.0: the carrier offer in the ceremony), a message each way
// arrives; declining ends both sides without a contact.
import { describe, expect, it } from 'vitest'
import { ACTS } from '../../src/adapters/rltp/acts'
import { fakeLifecycle } from '../../src/platform/fake'
import type { ContactId, Conversation, ConversationItem, Loadable, MessageItem, ReadStore } from '../../src/port'
import { virtualClock } from '../../src/platform/fake'
import { CARRIER_TICK_MS } from '../../src/adapters/rltp'
import { LOOPBACK_PHRASES, loopbackDevice, type LoopbackDevice } from '../../harness/loopback'
import { mediatorDouble, phoneNet } from '../../harness/mediator-double'

const value = <T>(s: ReadStore<Loadable<T>>): T => {
  const v = s.get()
  if (v.status !== 'ready') throw new Error(`store ${v.status}`)
  return v.value
}
const messages = (d: LoopbackDevice, id: ContactId): MessageItem[] =>
  value(d.port.stores.conversation(`c:${id}`) as ReadStore<Loadable<Conversation>>).items.filter((i: ConversationItem): i is MessageItem => i.kind === 'message')

async function world() {
  const med = mediatorDouble()
  const clock = virtualClock(Date.now(), 'UTC')
  // each phone on a network of its own below the wire, switched by `online`
  const netA = phoneNet(med.net), netB = phoneNet(med.net), netC = phoneNet(med.net)
  const A = await loopbackDevice({ carrier: { mediator: { did: med.did, net: netA.net } }, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 31, ceremony: 'shared-connect' })
  const B = await loopbackDevice({ carrier: { mediator: { did: med.did, net: netB.net } }, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 37, ceremony: 'shared-connect' })
  const C = await loopbackDevice({ carrier: { mediator: { did: med.did, net: netC.net } }, id: 'C', name: 'Cem', words: LOOPBACK_PHRASES[2], clock, seed: 43, ceremony: 'shared-connect' })
  const online = (d: LoopbackDevice, on: boolean) => {
    ;(d === A ? netA : d === B ? netB : netC).setOnline(on)
    d.platform.network.set(on ? 'online' : 'offline')
  }
  const settle = async () => {
    let last = ''
    let calm = 0
    for (let i = 0; i < 400 && calm < 2; i++) {
      await med.settled()
      await A.port.session()?.idle()
      await B.port.session()?.idle()
      await C.port.session()?.idle()
      await new Promise((r) => setTimeout(r, 0))
      const busy = (A.port.session()?.transportBusy() ?? 0) + (A.port.session()?.holderBusy() ?? 0) + (B.port.session()?.transportBusy() ?? 0) + (B.port.session()?.holderBusy() ?? 0)
      const now = JSON.stringify([A.port.session()?.models()?.revision, B.port.session()?.models()?.revision, A.port.stores.connectivity.get(), B.port.stores.connectivity.get()])
      calm = busy === 0 && now === last ? calm + 1 : 0
      last = now
    }
    if (calm < 2) throw new Error('settle: the phones never came to rest')
  }
  const tick = async () => {
    clock.advance(CARRIER_TICK_MS)
    await settle()
  }
  return { med, clock, A, B, C, settle, tick, online }
}

/** B shows its code, A reads it with its camera and proposes; B's decision is open */
async function propose(w: Awaited<ReturnType<typeof world>>) {
  const shown = await w.B.port.trust.showCard().done
  if (!shown.ok) throw new Error('show')
  await w.settle()
  const preview = await w.A.port.trust.previewCard(shown.value.qr)
  const proposed = await w.A.port.trust.confirmCard(shown.value.qr, 'camera').done
  await w.settle()
  return { shown: shown.value, preview, proposed }
}

describe('the connection ceremony over the VTI mediator (double)', () => {
  it('the code is a trigger link with the name; the proposal opens a decision that answers the shown code; accepting connects both, carried, and messages arrive', async () => {
    const w = await world()
    const { shown, preview, proposed } = await propose(w)
    expect(shown.qr.startsWith('https://web-of-trust.de/t#')).toBe(true)
    expect(decodeURIComponent(shown.qr)).toContain('_type=https://link.trustoverip.org/vti/flow/shared-connect/0.1')
    expect(shown.expiresAt).toBeGreaterThan(w.clock.now())
    expect(preview).toEqual({ ok: true, value: { role: 'displayed', name: 'Bea', knownContact: null, self: false } })
    // the own code is recognised as such
    expect(await w.B.port.trust.previewCard(shown.qr)).toMatchObject({ ok: true, value: { self: true } })
    expect(proposed).toMatchObject({ ok: true, value: { kind: 'proposed', contactId: null } })
    expect(value(w.A.port.stores.connections)).toMatchObject([{ role: 'responder', status: 'open', name: 'Bea', contactId: null }])
    // the same code read again names the ceremony this camera answered (its back-code can be shown again)
    expect(await w.A.port.trust.previewCard(shown.qr)).toEqual({ ok: true, value: { role: 'displayed', name: 'Bea', knownContact: null, self: false, answered: shown.card } })
    const [d] = value(w.B.port.stores.decisions)
    expect(d).toMatchObject({ kind: 'connect-confirm', name: 'Al', state: 'open', answers: { card: shown.card } })
    expect((await w.B.port.trust.decide(d!.id, 'accept').done).ok).toBe(true)
    await w.settle()
    await w.tick()
    expect(value(w.B.port.stores.decisions)).toEqual([])
    const [cA] = value(w.A.port.stores.contacts)
    const [cB] = value(w.B.port.stores.contacts)
    expect([cA?.verification, cB?.verification]).toEqual(['mutual', 'mutual'])
    expect(value(w.A.port.stores.connections)).toMatchObject([{ status: 'complete', contactId: cA!.id, met: true }])
    expect(value(w.B.port.stores.connections)).toMatchObject([{ status: 'complete', contactId: cB!.id, met: true }])
    // the relationship is carried by the mediator on both sides
    expect(w.A.port.stores.connectivity.get().carriage[cA!.id]).toBe('routed')
    expect(w.B.port.stores.connectivity.get().carriage[cB!.id]).toBe('routed')
    expect((await w.A.port.trust.send(`c:${cA!.id}`, 'Hello after the ceremony', 'd-1').done).ok).toBe(true)
    await w.settle()
    await w.tick()
    expect(messages(w.B, cB!.id).map((m) => m.text)).toEqual(['Hello after the ceremony'])
    expect((await w.B.port.trust.send(`c:${cB!.id}`, 'And back', 'd-2').done).ok).toBe(true)
    await w.settle()
    await w.tick()
    expect(messages(w.A, cA!.id).map((m) => m.text)).toEqual(['Hello after the ceremony', 'And back'])
    // trust toward a contact that met is given
    expect((await w.A.port.trust.giveTrust(cA!.id).done).ok).toBe(true)
  })

  it('the smaller rendering of the shown code (compact): no card, no .A in the identity, about a third shorter, the same invitation; its wire is reported, and the ceremony completes as with the card, both contacts met and carried', async () => {
    const w = await world()
    const shown = await w.B.port.trust.showCard().done
    if (!shown.ok || typeof shown.value.compact !== 'string') throw new Error('show ' + JSON.stringify(shown))
    const small = decodeURIComponent(shown.value.compact)
    const full = decodeURIComponent(shown.value.qr)
    expect(full).toContain('&csig=')
    expect(small).not.toContain('&csig=')
    expect(small).toContain('_label=Bea')
    const field = (q: string, k: string) => q.slice(q.indexOf(k + '=') + k.length + 1, q.indexOf('&', q.indexOf(k + '=')))
    expect(field(small, '_id')).toBe(field(full, '_id'))
    const from = field(small, '_from')
    expect(from.startsWith('did:peer:2.V')).toBe(true)
    expect(from).not.toContain('.A')
    expect(shown.value.compact.length).toBeLessThan(shown.value.qr.length - 200)
    await w.settle()
    // the invitation's own wire is in the connectivity, under the code's instance
    expect(w.B.port.stores.connectivity.get().invitations?.[String(shown.value.card)]).toBe('connected')
    const proposed = await w.A.port.trust.confirmCard(shown.value.compact, 'camera').done
    expect(proposed).toMatchObject({ ok: true, value: { kind: 'proposed' } })
    await w.settle()
    const [d] = value(w.B.port.stores.decisions)
    expect((await w.B.port.trust.decide(d!.id, 'accept').done).ok).toBe(true)
    await w.settle()
    await w.tick()
    const [cA] = value(w.A.port.stores.contacts)
    const [cB] = value(w.B.port.stores.contacts)
    expect([cA?.verification, cB?.verification]).toEqual(['mutual', 'mutual'])
    expect(w.A.port.stores.connectivity.get().carriage[cA!.id]).toBe('routed')
    expect(w.B.port.stores.connectivity.get().carriage[cB!.id]).toBe('routed')
  })

  it('the inviter takes its counterpart after the link expired, through the carrier: the proposer\'s late answers still complete the ceremony', async () => {
    const w = await world()
    const { proposed } = await propose(w)
    expect(proposed).toMatchObject({ ok: true, value: { kind: 'proposed' } })
    // the scanner goes offline; the inviter accepts shortly before the code (ten minutes) expires
    w.online(w.A, false)
    await w.settle()
    w.clock.advance(8 * 60_000)
    const [d] = value(w.B.port.stores.decisions)
    const dec = await w.B.port.trust.decide(d!.id, 'accept').done
    expect(dec, JSON.stringify(dec)).toMatchObject({ ok: true })
    await w.settle()
    // past the expiry the scanner is back: its issue and receipt reach the inviter only if the inviter's gate knows
    // the counterpart from the holder's result, handed back through the carrier (lease.sharedConnect)
    w.clock.advance(4 * 60_000)
    w.online(w.A, true)
    await w.settle()
    for (let i = 0; i < 6; i++) await w.tick()
    expect(value(w.A.port.stores.connections)).toMatchObject([{ status: 'complete' }])
    expect(value(w.B.port.stores.connections)).toMatchObject([{ status: 'complete' }])
  })

  it('the scanner away well past the code\'s end after the inviter accepted: back online, its wire collects the answer waiting at the relay and the ceremony completes', async () => {
    const w = await world()
    const { proposed } = await propose(w)
    expect(proposed).toMatchObject({ ok: true, value: { kind: 'proposed' } })
    w.online(w.A, false)
    await w.settle()
    w.clock.advance(8 * 60_000)
    const [d] = value(w.B.port.stores.decisions)
    expect((await w.B.port.trust.decide(d!.id, 'accept').done).ok).toBe(true)
    await w.settle()
    // half an hour: the code (ten minutes), its tolerance and the linger are long over
    w.clock.advance(30 * 60_000)
    w.online(w.A, true)
    await w.settle()
    for (let i = 0; i < 6; i++) await w.tick()
    expect(value(w.A.port.stores.connections)).toMatchObject([{ status: 'complete' }])
    expect(value(w.B.port.stores.connections)).toMatchObject([{ status: 'complete' }])
  })

  it('both away after the proposal, the inviter accepts offline, the scanner is back first and finds nothing: once the inviter is back too, a later attempt of the scanner collects the answer', async () => {
    const w = await world()
    const { proposed } = await propose(w)
    expect(proposed).toMatchObject({ ok: true, value: { kind: 'proposed' } })
    for (const d of [w.A, w.B]) w.online(d, false)
    await w.settle()
    w.clock.advance(8 * 60_000)
    const [d] = value(w.B.port.stores.decisions)
    expect((await w.B.port.trust.decide(d!.id, 'accept').done).ok).toBe(true)
    await w.settle()
    // the scanner is back at minute 38: nothing waits at the relay yet
    w.clock.advance(30 * 60_000)
    w.online(w.A, true)
    await w.settle()
    for (let i = 0; i < 6; i++) await w.tick()
    expect(value(w.A.port.stores.connections)).toMatchObject([{ status: 'open' }])
    // the inviter is back later; its acceptance leaves now
    w.clock.advance(5 * 60_000)
    w.online(w.B, true)
    await w.settle()
    for (let i = 0; i < 120 && value(w.A.port.stores.connections)[0]?.status !== 'complete'; i++) {
      w.clock.advance(60_000)
      await w.settle()
    }
    for (let i = 0; i < 6; i++) await w.tick()
    expect(value(w.A.port.stores.connections)).toMatchObject([{ status: 'complete' }])
    expect(value(w.B.port.stores.connections)).toMatchObject([{ status: 'complete' }])
  })

  it('the smaller code scanned first, the full one of the same invitation later: the back-code takes its card and the scanner\'s contact opens without a carrier', async () => {
    const w = await world()
    for (const d of [w.A, w.B]) w.online(d, false)
    await w.settle()
    const shown = await w.B.port.trust.showCard().done
    if (!shown.ok || typeof shown.value.compact !== 'string') throw new Error('show ' + JSON.stringify(shown))
    const proposed = await w.A.port.trust.confirmCard(shown.value.compact, 'camera').done
    if (!proposed.ok || proposed.value.kind !== 'proposed') throw new Error('propose')
    await w.settle()
    const noCard = await w.A.port.trust.showBackCode(proposed.value.connection).done
    expect(noCard, JSON.stringify(noCard)).toMatchObject({ ok: false })
    expect(value(w.A.port.stores.contacts)).toEqual([])
    // the full code of the same invitation, scanned now: its card is taken, the back-code shown, the contact opens
    const back = await w.A.port.trust.showBackCode(proposed.value.connection, shown.value.qr).done
    expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { kind: 'shown' } })
    await w.settle()
    expect(value(w.A.port.stores.contacts)).toHaveLength(1)
  })

  it('declining tells the other side: both ceremonies end declined, no contact', async () => {
    const w = await world()
    await propose(w)
    const [d] = value(w.B.port.stores.decisions)
    expect((await w.B.port.trust.decide(d!.id, 'decline').done).ok).toBe(true)
    await w.settle()
    expect(value(w.A.port.stores.connections)).toMatchObject([{ status: 'declined' }])
    expect(value(w.B.port.stores.connections)).toMatchObject([{ status: 'declined' }])
    expect(value(w.A.port.stores.contacts)).toEqual([])
    expect(value(w.B.port.stores.contacts)).toEqual([])
  })

  it('without a carrier: two codes (the link, the back-code) and the confirmation leave both with one contact to trust and invite; once online the ceremony completes and the relationship is carried', async () => {
    const w = await world()
    for (const d of [w.A, w.B]) w.online(d, false)
    await w.settle()
    // B shows its code: the link carries B's card
    const shown = await w.B.port.trust.showCard().done
    if (!shown.ok) throw new Error('show')
    expect(decodeURIComponent(shown.value.qr)).toContain('&csig=')
    // A reads it with its camera and proposes; nothing travels, no contact yet
    const proposed = await w.A.port.trust.confirmCard(shown.value.qr, 'camera').done
    if (!proposed.ok || proposed.value.kind !== 'proposed') throw new Error('propose')
    await w.settle()
    expect(value(w.A.port.stores.contacts)).toEqual([])
    // A shows its back-code: A's contact opens from B's card in the link
    const back = await w.A.port.trust.showBackCode(proposed.value.connection).done
    if (!back.ok || back.value.kind !== 'shown') throw new Error('back ' + JSON.stringify(back))
    await w.settle()
    expect(back.value.qr.startsWith('https://web-of-trust.de/t#')).toBe(true)
    expect(decodeURIComponent(back.value.qr)).toContain('/vti/flow/shared-connect/0.1/back')
    const [cA] = value(w.A.port.stores.contacts)
    expect(cA).toBeDefined()
    expect(value(w.A.port.stores.connections)).toMatchObject([{ role: 'responder', status: 'open', contactId: cA!.id }])
    // the same code again, no second contact
    expect(await w.A.port.trust.showBackCode(proposed.value.connection).done).toEqual(back)
    // B's camera reads it: the confirmation that answers B's code, with A's name
    expect(await w.B.port.trust.previewCard(back.value.qr)).toEqual({ ok: true, value: { role: 'back', name: 'Al', knownContact: null, self: false } })
    expect(await w.B.port.trust.readBackCode(back.value.qr)).toEqual({ ok: true, value: { kind: 'taken', connection: shown.value.card } })
    await w.settle()
    expect(value(w.B.port.stores.contacts)).toEqual([])
    const [d] = value(w.B.port.stores.decisions)
    expect(d).toMatchObject({ kind: 'connect-confirm', name: 'Al', state: 'open', answers: { card: shown.value.card } })
    expect((await w.B.port.trust.decide(d!.id, 'accept').done).ok).toBe(true)
    await w.settle()
    const [cB] = value(w.B.port.stores.contacts)
    expect(value(w.B.port.stores.connections)).toMatchObject([{ role: 'inviter', status: 'open', contactId: cB!.id }])
    // both trust and invite into a group at once; a message waits for the other side's first document
    for (const [dev, c] of [[w.A, cA!], [w.B, cB!]] as const) {
      expect((await dev.port.trust.giveTrust(c.id).done).ok).toBe(true)
      const g = await dev.port.trust.foundGroup({ name: `group of ${dev.id}` }).done
      if (!g.ok) throw new Error('found')
      expect((await dev.port.trust.invite(g.value.groupId, c.id).done).ok).toBe(true)
    }
    await w.settle()
    expect(w.A.port.stores.connectivity.get().carriage[cA!.id]).toBe('no-hint')
    // a carrier comes: the acceptance, the credentials and the receipts complete the same ceremony
    for (const dev of [w.A, w.B]) w.online(dev, true)
    for (let i = 0; i < 6; i++) await w.tick()
    expect(value(w.A.port.stores.connections)).toMatchObject([{ status: 'complete', contactId: cA!.id, met: true }])
    expect(value(w.B.port.stores.connections)).toMatchObject([{ status: 'complete', contactId: cB!.id, met: true }])
    expect(value(w.A.port.stores.contacts).map((c) => c.id)).toEqual([cA!.id])
    expect(value(w.B.port.stores.contacts).map((c) => c.id)).toEqual([cB!.id])
    // the issue steps brought the hints: carried now, and messages arrive both ways
    expect(w.A.port.stores.connectivity.get().carriage[cA!.id]).toBe('routed')
    expect(w.B.port.stores.connectivity.get().carriage[cB!.id]).toBe('routed')
    expect((await w.A.port.trust.send(`c:${cA!.id}`, 'Hello, carried now', 'd-1').done).ok).toBe(true)
    await w.settle()
    await w.tick()
    expect(messages(w.B, cB!.id).map((m) => m.text)).toEqual(['Hello, carried now'])
    expect((await w.B.port.trust.send(`c:${cB!.id}`, 'And back', 'd-2').done).ok).toBe(true)
    await w.settle()
    await w.tick()
    expect(messages(w.A, cA!.id).map((m) => m.text)).toEqual(['Hello, carried now', 'And back'])
  })

  it('a code opened as a link does not count as met: the contact exists, trust is refused', async () => {
    const w = await world()
    const shown = await w.B.port.trust.showCard().done
    if (!shown.ok) throw new Error('show')
    await w.settle()
    expect((await w.A.port.trust.confirmCard(shown.value.qr, 'url').done).ok).toBe(true)
    await w.settle()
    const [d] = value(w.B.port.stores.decisions)
    expect((await w.B.port.trust.decide(d!.id, 'accept').done).ok).toBe(true)
    await w.settle()
    await w.tick()
    const [cA] = value(w.A.port.stores.contacts)
    expect(cA).toMatchObject({ verification: 'link', channel: true })
    expect(value(w.A.port.stores.connections)).toMatchObject([{ status: 'complete', met: false }])
    // no trust toward it: the detail says so before the act, the core refuses the act
    expect(value(w.A.port.stores.contact(cA!.id))?.actions.giveTrust).toEqual({ ok: false, reason: 'not-verified' })
    expect(await w.A.port.trust.giveTrust(cA!.id).done).toEqual({ ok: false, error: { kind: 'refused', code: 'not-met' } })
  })

  describe('reading back-codes: the contract at the port', () => {
    /** all three offline; `B` shows `n` codes */
    const offline = async () => {
      const w = await world()
      for (const d of [w.A, w.B, w.C]) w.online(d, false)
      await w.settle()
      return w
    }
    const show = async (w: Awaited<ReturnType<typeof world>>) => {
      const r = await w.B.port.trust.showCard().done
      if (!r.ok) throw new Error('show')
      return r.value
    }
    /** `d` reads `link` with its camera and shows its back-code */
    const answer = async (w: Awaited<ReturnType<typeof world>>, d: LoopbackDevice, link: string) => {
      const p = await d.port.trust.confirmCard(link, 'camera').done
      if (!p.ok || p.value.kind !== 'proposed') throw new Error('propose')
      const back = await d.port.trust.showBackCode(p.value.connection).done
      if (!back.ok || back.value.kind !== 'shown') throw new Error('back')
      await w.settle()
      return back.value.qr
    }
    const prompts = (d: LoopbackDevice) => value(d.port.stores.decisions).filter((x) => x.kind === 'connect-confirm')

    const ceremony = (d: LoopbackDevice, id: string) => value(d.port.stores.connections).find((c) => c.id === id)

    it('the projection of a ceremony: every fact from the core\'s view, at each step of the two codes', async () => {
      const w = await offline()
      const L = await show(w)
      expect(ceremony(w.B, L.card!)).toMatchObject({ role: 'inviter', status: 'open', camera: true, accepted: false, backShown: false, relayed: true, decision: null, contactId: null, expiresAt: L.expiresAt, validUntil: L.expiresAt + 60_000 })
      const p = await w.A.port.trust.confirmCard(L.qr, 'camera').done
      if (!p.ok || p.value.kind !== 'proposed') throw new Error('propose')
      await w.settle()
      const atA = ceremony(w.A, p.value.connection)
      expect(atA).toMatchObject({ role: 'responder', status: 'open', name: 'Bea', camera: true, accepted: false, backShown: false, relayed: true, contactId: null, expiresAt: L.expiresAt })
      expect(atA?.theirDid?.startsWith('did:peer:2.')).toBe(true)
      const back = await w.A.port.trust.showBackCode(p.value.connection).done
      if (!back.ok || back.value.kind !== 'shown') throw new Error('back')
      await w.settle()
      const [cA] = value(w.A.port.stores.contacts)
      expect(ceremony(w.A, p.value.connection)).toMatchObject({ backShown: true, accepted: false, contactId: cA!.id })
      expect(await w.B.port.trust.readBackCode(back.value.qr)).toEqual({ ok: true, value: { kind: 'taken', connection: L.card } })
      await w.settle()
      const [d] = prompts(w.B)
      expect(ceremony(w.B, L.card!)).toMatchObject({ decision: d!.id, name: 'Al', accepted: false })
      expect((await w.B.port.trust.decide(d!.id, 'accept').done).ok).toBe(true)
      await w.settle()
      expect(ceremony(w.B, L.card!)).toMatchObject({ status: 'open', accepted: true, decision: null })
    })

    it('B1 at the port: the responder holds the acceptance while the ceremony is still open (its rest under way)', async () => {
      const w = await world()
      // the inviter B shows its code; A, online alone, reads it and proposes
      w.online(w.B, false)
      const L = await show(w)
      await w.settle()
      const p = await w.A.port.trust.confirmCard(L.qr, 'camera').done
      if (!p.ok || p.value.kind !== 'proposed') throw new Error('propose')
      await w.settle()
      // B comes, takes the proposal and accepts while A is away: the acceptance and B's credential wait at the mediator
      w.online(w.A, false)
      w.online(w.B, true)
      for (let i = 0; i < 3 && prompts(w.B).length === 0; i++) await w.tick()
      const [d] = prompts(w.B)
      expect((await w.B.port.trust.decide(d!.id, 'accept').done).ok).toBe(true)
      await w.settle()
      await w.tick()
      // B goes away, A comes back: A takes the acceptance, B never receipts A's credential
      w.online(w.B, false)
      w.online(w.A, true)
      for (let i = 0; i < 4 && !ceremony(w.A, p.value.connection)?.accepted; i++) await w.tick()
      expect(ceremony(w.A, p.value.connection)).toMatchObject({ status: 'open', accepted: true, backShown: false })
      // the back-code act asked for after the acceptance (a timer due, a recovery) checks right before the
      // holder: nothing runs, no contact opens from the code
      expect(await w.A.port.trust.showBackCode(p.value.connection).done).toEqual({ ok: true, value: { kind: 'not-shown', why: 'accepted' } })
      await w.settle()
      expect(value(w.A.port.stores.contacts)).toEqual([])
      expect(ceremony(w.A, p.value.connection)).toMatchObject({ backShown: false, contactId: null })
    })

    it('the back-code act that ran nothing carries the reason it found, even when the app is in front again before its result', async () => {
      const w = await offline()
      const life = fakeLifecycle()
      const med = w.med
      const D = await loopbackDevice({ carrier: { mediator: { did: med.did, net: phoneNet(med.net).net } }, id: 'D', name: 'Dee', words: LOOPBACK_PHRASES[3] ?? LOOPBACK_PHRASES[0], clock: w.clock, seed: 53, ceremony: 'shared-connect', lifecycle: life })
      D.platform.network.set('offline')
      const L = await show(w)
      const p = await D.port.trust.confirmCard(L.qr, 'camera').done
      if (!p.ok || p.value.kind !== 'proposed') throw new Error('propose')
      life.emit('background')
      // the app comes to the front right after the act's check, before its result is formed
      const spec = ACTS.showBackCode!
      ACTS.showBackCode = { ...spec, run: async (...a) => { const r = await spec.run(...a); life.emit('active'); return r } }
      try {
        expect(await D.port.trust.showBackCode(p.value.connection).done).toEqual({ ok: true, value: { kind: 'not-shown', why: 'background' } })
      } finally {
        ACTS.showBackCode = spec
      }
      // in front, the act runs
      expect(await D.port.trust.showBackCode(p.value.connection).done).toMatchObject({ ok: true, value: { kind: 'shown' } })
    })

    it('B2 at the port: the same handle with other link data is not that link; the very link resumes the stored ceremony', async () => {
      const w = await offline()
      const L = await show(w)
      const p = await w.A.port.trust.confirmCard(L.qr, 'camera').done
      if (!p.ok || p.value.kind !== 'proposed') throw new Error('propose')
      await w.settle()
      expect(await w.A.port.trust.previewCard(L.qr)).toEqual({ ok: true, value: { role: 'displayed', name: 'Bea', knownContact: null, self: false, answered: L.card } })
      const renamed = L.qr.replace(/_label=[^&]*/, '_label=Mallory')
      expect(renamed).not.toBe(L.qr)
      expect(await w.A.port.trust.previewCard(renamed)).toMatchObject({ ok: false })
    })

    it('a second responder to the same link is refused, the first one\'s confirmation is not handed out for it', async () => {
      const w = await offline()
      const L = await show(w)
      const bea = await answer(w, w.A, L.qr)
      const ali = await answer(w, w.C, L.qr)
      expect(await w.B.port.trust.readBackCode(bea)).toEqual({ ok: true, value: { kind: 'taken', connection: L.card } })
      await w.settle()
      const before = prompts(w.B).map((d) => d.id)
      expect(await w.B.port.trust.readBackCode(ali)).toMatchObject({ ok: true, value: { kind: 'refused', connection: L.card } })
      await w.settle()
      expect(prompts(w.B).map((d) => d.id)).toEqual(before)
      expect(before).toHaveLength(1)
      expect(value(w.B.port.stores.contacts)).toEqual([])
    })

    it('with several open links: a back-code for another device\'s link and one without its card match nothing; nothing opens', async () => {
      const w = await offline()
      const L1 = await show(w)
      await show(w)
      const shownC = await w.C.port.trust.showCard().done
      if (!shownC.ok) throw new Error('show C')
      const foreign = await answer(w, w.A, shownC.value.qr)
      expect(await w.B.port.trust.readBackCode(foreign)).toEqual({ ok: true, value: { kind: 'no-match' } })
      const own = await answer(w, w.C, L1.qr)
      expect(await w.B.port.trust.readBackCode(own.replace(/&csig=[^&]*/, ''))).toEqual({ ok: true, value: { kind: 'no-match' } })
      await w.settle()
      expect(prompts(w.B)).toEqual([])
      expect(value(w.B.port.stores.contacts)).toEqual([])
    })

    it('read first after the link\'s end (and its clock tolerance): expired, nothing opens; read before and again after the end: expired too', async () => {
      const w = await offline()
      const L = await show(w)
      const code = await answer(w, w.A, L.qr)
      w.clock.advance(L.expiresAt - w.clock.now() + 61_000)
      expect(await w.B.port.trust.readBackCode(code)).toEqual({ ok: true, value: { kind: 'expired', connection: L.card } })
      await w.settle()
      expect(prompts(w.B)).toEqual([])
      expect(value(w.B.port.stores.contacts)).toEqual([])
      const L2 = await show(w)
      const code2 = await answer(w, w.C, L2.qr)
      expect(await w.B.port.trust.readBackCode(code2)).toEqual({ ok: true, value: { kind: 'taken', connection: L2.card } })
      w.clock.advance(L2.expiresAt - w.clock.now() + 61_000)
      expect(await w.B.port.trust.readBackCode(code2)).toEqual({ ok: true, value: { kind: 'expired', connection: L2.card } })
    })

    it('the same code read twice before the acceptance: read again, the same confirmation; after it: the contact, no second one', async () => {
      const w = await offline()
      const L = await show(w)
      const code = await answer(w, w.A, L.qr)
      expect(await w.B.port.trust.readBackCode(code)).toEqual({ ok: true, value: { kind: 'taken', connection: L.card } })
      await w.settle()
      const [d] = prompts(w.B)
      expect(await w.B.port.trust.readBackCode(code)).toEqual({ ok: true, value: { kind: 'again', connection: L.card } })
      await w.settle()
      expect(prompts(w.B).map((x) => x.id)).toEqual([d!.id])
      expect((await w.B.port.trust.decide(d!.id, 'accept').done).ok).toBe(true)
      await w.settle()
      const [c] = value(w.B.port.stores.contacts)
      expect(await w.B.port.trust.readBackCode(code)).toEqual({ ok: true, value: { kind: 'again', connection: L.card } })
      await w.settle()
      expect(ceremony(w.B, L.card!)).toMatchObject({ decision: null, contactId: c!.id, accepted: true })
      expect(prompts(w.B)).toEqual([])
      expect(value(w.B.port.stores.contacts)).toHaveLength(1)
    })
  })
})
