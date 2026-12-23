// A relationship view as the tests of the custody carrier build it by hand: with its own line, the carrier
// binding of the enactment that opened it (`RelationshipView.bindings`, lib 0.52.0), where it has an N.
import type { CustodyLease } from '../../src/adapters/rltp/transport'

/** a line as the contact view names it (the library's CarrierBindingView; tests do not import the core library) */
export type CarrierBindingView = Parameters<CustodyLease['carry']>[0][number]['relationships'][number]['bindings'][number]

interface Bare {
  id: string
  carrierNonce?: { nonce: string; generation: string } | null
  counterpartDeliveryHints?: string[]
  /** lines of relationships united into this one, after its own */
  bindings?: CarrierBindingView[]
}

/** the relationship with its own sending line first, then the lines it names itself */
export const bound = <T extends Bare>(r: T): T & { bindings: CarrierBindingView[] } => ({
  ...r,
  bindings: [
    ...(r.carrierNonce ? [{ domain: r.id, carrierNonce: r.carrierNonce, rkids: [], sends: true, ...(r.counterpartDeliveryHints ? { counterpartDeliveryHints: r.counterpartDeliveryHints } : {}) } as CarrierBindingView] : []),
    ...(r.bindings ?? []),
  ],
})
