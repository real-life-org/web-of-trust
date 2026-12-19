// Screen catalog of the verify flow (architecture §7.2 "Darstellung"): every state of the verify
// machine with a set state. The codes are public sample texts (QR of a sample link), never a card;
// they have the length of a real compact link (card-link.ts), so the screens show a code of the real
// density: version 15 for the displayed card with hint, 16 for the sent card.
import type { FlowOverride } from '../src/app/flow-override'
import type { VerifyState } from '../src/flows/verify'
import { VERIFY_STATES } from '../src/flows/verify'
import type { ConnectionId, ContactId, DecisionId } from '../src/port'

const sample = (word: string, length: number) => `https://web-of-trust.de/c#1:${word.repeat(Math.ceil(length / word.length)).slice(0, length)}`
const card = { qr: sample('HARNESSSAMPLEDISPLAYEDCARD', 522), expiresAt: Date.parse('2026-10-15T13:35:00-07:00'), card: null }
const sent = sample('HARNESSSAMPLESENTCARD', 610)
const base = { run: 1, card, mutual: [] as readonly string[] }
const noah = 'noah' as ContactId
const preview = { role: 'displayed', name: 'Noah Lindqvist', knownContact: null, self: false } as const

const S: Record<string, VerifyState> = {
  showing: { ...base, card: null, name: 'showing', error: false },
  'showing-error': { ...base, card: null, name: 'showing', error: true },
  ready: { ...base, name: 'ready', hint: null },
  // the smaller rendering of the same invitation while its wire holds, with "connect without internet"
  'ready-compact': { ...base, name: 'ready', hint: null, card: { ...card, qr: sample('HARNESSSAMPLECOMPACTCODE', 420), full: card.qr, compact: sample('HARNESSSAMPLECOMPACTCODE', 420) } },
  'ready-already-captured': { ...base, name: 'ready', hint: 'already-captured' },
  'ready-nothing-open': { ...base, name: 'ready', hint: 'nothing-open' },
  cameraChecking: { ...base, name: 'cameraChecking' },
  cameraExplain: { ...base, name: 'cameraExplain' },
  scanning: { ...base, name: 'scanning' },
  cameraDenied: { ...base, name: 'cameraDenied' },
  cameraUnavailable: { ...base, name: 'cameraUnavailable' },
  manualEntry: { ...base, name: 'manualEntry', text: sent },
  previewing: { ...base, name: 'previewing', raw: sent, origin: 'camera' },
  'scanError-card-self': { ...base, name: 'scanError', code: 'card-self' },
  'scanError-code-expired': { ...base, name: 'scanError', code: 'code-expired' },
  'scanError-card-invalid': { ...base, name: 'scanError', code: 'card-invalid' },
  'scanError-connect-failed': { ...base, name: 'scanError', code: 'connect-failed' },
  confirm: { ...base, name: 'confirm', raw: sent, preview, origin: 'camera' },
  'confirm-noname': { ...base, name: 'confirm', raw: sent, preview: { ...preview, name: null }, origin: 'camera' },
  committing: { ...base, name: 'committing', preview, origin: 'camera' },
  waiting: { ...base, name: 'waiting', contactId: noah, name2: 'Noah Lindqvist', waitLong: false },
  'waiting-long': { ...base, name: 'waiting', contactId: noah, name2: 'Noah Lindqvist', waitLong: true },
  loadingFallback: { ...base, name: 'loadingFallback', contactId: noah, name2: 'Noah Lindqvist' },
  fallback: { ...base, name: 'fallback', contactId: noah, name2: 'Noah Lindqvist', sentQr: sent },
  capturing: { ...base, name: 'capturing', preview: { ...preview, role: 'sent' }, origin: 'camera' },
  confirmationRequired: { ...base, name: 'confirmationRequired', contactId: noah, decision: 'p-noah' as DecisionId, name2: 'Noah Lindqvist', busy: false },
  confirmIncoming: { ...base, card: null, name: 'confirmIncoming', contactId: noah, decision: 'p-noah' as DecisionId, name2: 'Noah Lindqvist', busy: false, failed: false },
  'confirmIncoming-failed': { ...base, card: null, name: 'confirmIncoming', contactId: noah, decision: 'p-noah' as DecisionId, name2: 'Noah Lindqvist', busy: false, failed: true },
  connectIncoming: { ...base, card: null, name: 'connectIncoming', connection: 'e-noah' as ConnectionId, decision: 'sharedconnect:e-noah' as DecisionId, name2: 'Noah Lindqvist', busy: null, failed: false },
  'connectIncoming-noname': { ...base, card: null, name: 'connectIncoming', connection: 'e-noah' as ConnectionId, decision: 'sharedconnect:e-noah' as DecisionId, name2: null, busy: null, failed: false },
  'connectIncoming-failed': { ...base, card: null, name: 'connectIncoming', connection: 'e-noah' as ConnectionId, decision: 'sharedconnect:e-noah' as DecisionId, name2: 'Noah Lindqvist', busy: null, failed: true },
  'connecting-scanner': { ...base, name: 'connecting', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist', role: 'scanner', waitLong: false },
  'connecting-scanner-long': { ...base, name: 'connecting', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist', role: 'scanner', waitLong: true },
  'connecting-shower': { ...base, name: 'connecting', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist', role: 'shower', waitLong: false },
  backing: { ...base, name: 'backing', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist' },
  backCode: { ...base, name: 'backCode', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist', qr: sent, validUntil: card.expiresAt },
  'scanError-back-not-camera': { ...base, name: 'scanError', code: 'back-not-camera' },
  'scanError-back-expired': { ...base, name: 'scanError', code: 'back-expired' },
  'scanError-connect-failed-kept': { ...base, name: 'scanError', code: 'connect-failed-kept' },
  readingBack: { ...base, name: 'readingBack' },
  'readingBack-pending': { ...base, name: 'readingBack', connection: 'e-noah' as ConnectionId },
  'connecting-scanner-unknown': { ...base, name: 'connecting', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist', role: 'scanner', waitLong: false, phase: 'unknown' },
  'connecting-scanner-foreign': { ...base, name: 'connecting', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist', role: 'scanner', waitLong: false, phase: 'foreign' },
  'connecting-scanner-foreign-offline': { ...base, name: 'connecting', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist', role: 'scanner', waitLong: false, phase: 'foreign', reach: 'offline' },
  'connecting-scanner-foreign-unreachable': { ...base, name: 'connecting', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist', role: 'scanner', waitLong: false, phase: 'foreign', reach: 'unreachable' },
  'scanError-foreign-no-carrier': { ...base, name: 'scanError', code: 'foreign-no-carrier' },
  'connecting-scanner-foreign-long': { ...base, name: 'connecting', connection: 'e-noah' as ConnectionId, name2: 'Noah Lindqvist', role: 'scanner', waitLong: true, phase: 'foreign' },
  'scanError-code-too-long': { ...base, name: 'scanError', code: 'code-too-long' },
  declined: { ...base, name: 'declined', name2: 'Noah Lindqvist', kept: false },
  'declined-kept': { ...base, name: 'declined', name2: 'Noah Lindqvist', kept: true },
  'declined-spent': { ...base, name: 'declined', name2: 'Noah Lindqvist', kept: false, spent: true },
  'declined-spent-kept': { ...base, name: 'declined', name2: 'Noah Lindqvist', kept: true, spent: true },
  counterPending: { ...base, name: 'counterPending', contactId: noah, name2: 'Noah Lindqvist' },
  success: { ...base, name: 'success', contactId: noah, name2: 'Noah Lindqvist', isNew: true, recognized: false },
}

export interface VerifyCatalogEntry {
  readonly id: string
  readonly override: FlowOverride
}

const confirmSheet = (position: { n: number; m: number } | null, when: 'now' | 'met' = 'now', failed = false): FlowOverride => ({
  flow: 'verifySheet',
  sheet: 'confirm',
  name: 'Noah Lindqvist',
  when,
  position,
  failed,
})

/** the sheets of the moment (handshake UX artboards 1c, 1d, 2b): the shell's incoming queue, the
 *  conversation's fallback, the success anywhere in the app */
const SHEETS: Record<string, FlowOverride> = {
  incoming: confirmSheet(null),
  'incoming-queue': confirmSheet({ n: 2, m: 3 }),
  'incoming-failed': confirmSheet(null, 'now', true),
  met: confirmSheet(null, 'met'),
  mutual: { flow: 'verifySheet', sheet: 'mutual', name: 'Noah Lindqvist' },
}

export const VERIFY_CATALOG: readonly VerifyCatalogEntry[] = [
  ...Object.entries(S).map(([id, state]) => ({ id: `verify-${id}`, override: { flow: 'verify', state } as const })),
  ...Object.entries(SHEETS).map(([id, override]) => ({ id: `verify-sheet-${id}`, override })),
]

/** every state of the machine except `exit` has an entry (checked by tests/verify-catalog.test.tsx) */
export const VERIFY_CATALOG_STATES: readonly string[] = [...new Set(Object.values(S).map((s) => s.name))]
export { VERIFY_STATES }
