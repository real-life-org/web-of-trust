# Web of Trust

[![CI](https://github.com/real-life-org/web-of-trust/actions/workflows/ci.yml/badge.svg)](https://github.com/real-life-org/web-of-trust/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@web_of_trust/core)](https://www.npmjs.com/package/@web_of_trust/core)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A decentralized trust infrastructure for real-life communities. People meet in person, verify each other's identity via QR code, and build reputation through attestations over time.

**No central server sees your data.** Everything is end-to-end encrypted and stored locally.

## Status: where to build

The Web of Trust app is **version 3**, in [`apps/wot-v3`](apps/wot-v3/), on the Real Life Trust Protocol ([`real-life-org/trust-protocol`](https://github.com/real-life-org/trust-protocol), library [`@real-life/trust-protocol`](https://www.npmjs.com/package/@real-life/trust-protocol)). **New work on the app, and every variant of it, starts there.**

| Part | Generation | Status |
| ---- | ---------- | ------ |
| [`apps/wot-v3`](apps/wot-v3/) | 3 (RLTP) | **The app.** Web at [web-of-trust.de/app](https://web-of-trust.de/app/), Android and iOS from the same sources |
| [`apps/landing`](apps/landing/) | | The website [web-of-trust.de](https://web-of-trust.de) |
| [`apps/demo`](apps/demo/) | 2 | **Retired.** The earlier app (version 0.x). Not deployed, not released, no new features. Do not build on it |
| `packages/wot-core`, `adapter-yjs`, `adapter-automerge`, `wot-relay`, `wot-vault`, `wot-profiles` | 2 | **Maintenance only.** They still carry the [Real Life Stack](https://github.com/real-life-org/real-life-stack). The v3 app uses none of them. Do not start new apps on them |

Version 3 creates a new identity. Identities, contacts and content of the generation-2 app are not carried over.

## How it works

```text
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│     VERIFY      │ ──► │   COLLABORATE   │ ──► │     ATTEST      │
│                 │     │                 │     │                 │
│ Confirm identity│     │ Share encrypted │     │ Build reputation│
│ by meeting in   │     │ content (tasks, │     │ through real    │
│ person (QR scan)│     │ calendar, maps) │     │ actions         │
└─────────────────┘     └─────────────────┘     └─────────────────┘
```

**Verification ≠ Trust.** Verification only confirms: "This is really that person." Actual trust is built through attestations over time.

## Protocol Specification

Two generations of the protocol exist:

- **Generation 3, current:** the Real Life Trust Protocol (RLTP) in [`real-life-org/trust-protocol`](https://github.com/real-life-org/trust-protocol): specifications, the library [`@real-life/trust-protocol`](https://www.npmjs.com/package/@real-life/trust-protocol) and the simulators. The app in `apps/wot-v3` runs on it.
- **Generation 2:** the [WoT Spec](https://github.com/real-life-org/wot-spec) (W3C Verifiable Credentials, DIDComm v2.1, Ed25519, ECIES), version **v0.1.0-draft**. The packages in `packages/` implement it; they are kept working for the Real Life Stack.

## The app

- **Web:** [web-of-trust.de/app](https://web-of-trust.de/app/)
- **Android:** F-Droid, from our own repository: add `https://fdroid.utopia-lab.org/fdroid/repo` in your F-Droid client and install **Web of Trust**. The signed APK is also attached to the [`app-v3.*` releases](https://github.com/real-life-org/web-of-trust/releases). Google Play is in closed testing.
- **iOS:** App Store
- **Simulator:** [web-of-trust.de/simulator](https://web-of-trust.de/simulator/): the real app on the real library, several phones on one stage, no server

How the app is built, run and released: [`apps/wot-v3/README.md`](apps/wot-v3/README.md).

The generation-2 demo that ran at `web-of-trust.de/demo` is switched off; the address says so and leads to the app.

## Generation 2: library and services

Everything from here on describes generation 2: the packages in `packages/` and the retired app in `apps/demo`. It is the reference for maintaining them, not the place to start something new.

Services of generation 2, in use by the Real Life Stack:

- **Relay:** `wss://relay.web-of-trust.de`
- **Vault:** `https://vault.web-of-trust.de`
- **Profiles:** `https://profiles.web-of-trust.de`
- **CRDT Benchmark:** [web-of-trust.de/benchmark](https://web-of-trust.de/benchmark): Yjs vs Automerge on your device

### Architecture

#### 7-Adapter System

The system is built on swappable adapters — same interfaces, different implementations. This allows experimenting with different CRDT frameworks, messaging protocols, and storage backends without touching application code.

```text
                     ┌───────────────────┐
                     │  Your App / Demo  │
                     └─────────┬─────────┘
                               │
    ┌──────────────────────────┴──────────────────────────┐
    │  wot-core                                           │
    │  ┌─────────┐ ┌──────────┐ ┌────────┐ ┌───────────┐  │
    │  │ Storage │ │ Reactive │ │ Crypto │ │ Discovery │  │
    │  └─────────┘ └──────────┘ └────────┘ └───────────┘  │
    │   ┌───────────┐ ┌─────────────┐ ┌───────────────┐   │
    │   │ Messaging │ │ Replication │ │ Authorization │   │
    │   └───────────┘ └─────────────┘ └───────────────┘   │
    └──────────────────────────┬──────────────────────────┘
                               │
              ┌────────────────┴────────────────┐
              │ adapter-yjs / adapter-automerge │
              └────────────────┬────────────────┘
                               │
              ┌────────────────┼────────────────┐
              │                │                │
        ┌─────┴─────┐   ┌──────┴─────┐  ┌───────┴───────┐
        │ wot-relay │   │  wot-vault │  │ wot-profiles  │
        └───────────┘   └────────────┘  └───────────────┘
```

| Adapter | Purpose | Implementation |
| ------- | ------- | -------------- |
| [**StorageAdapter**](packages/wot-core/README.md#storageadapter) | Local persistence, CRUD | Yjs (default) or Automerge |
| [**ReactiveStorageAdapter**](packages/wot-core/README.md#reactivestorageadapter) | Live queries, subscriptions | Observables on CRDT changes |
| [**CryptoAdapter**](packages/wot-core/README.md#cryptoadapter) | Signing, encryption | WebCrypto (Ed25519, X25519, AES-256-GCM) |
| [**DiscoveryAdapter**](packages/wot-core/README.md#discoveryadapter) | Public profile lookup | HTTP + offline cache |
| [**MessagingAdapter**](packages/wot-core/README.md#messagingadapter) | 1:1 message delivery | WebSocket Relay (ACK + Outbox) |
| [**ReplicationAdapter**](packages/wot-core/README.md#replicationadapter) | Encrypted CRDT Spaces | Yjs or Automerge + E2EE + GroupKeys |
| [**AuthorizationAdapter**](packages/wot-core/README.md#authorizationadapter) | Capabilities / permissions | UCAN-inspired, offline-verifiable |

### Infrastructure

Three CRDT-agnostic services — they only see encrypted bytes, never plaintext:

| Service | Transport | Purpose |
| ------- | --------- | ------- |
| [**wot-relay**](packages/wot-relay/README.md) | WebSocket | Real-time sync + delivery ACK |
| [**wot-vault**](packages/wot-vault/README.md) | HTTP | Encrypted backup for new device restore |
| [**wot-profiles**](packages/wot-profiles/README.md) | HTTP | Public profile discovery (JWS-signed) |

Data is also persisted locally in IndexedDB (CompactStore) for offline access.

### CRDT Support

| Package | CRDT | Runtime | Notes |
| ------- | ---- | ------- | ----- |
| [**adapter-yjs**](packages/adapter-yjs/README.md) | Yjs | Pure JavaScript (69KB) | Default. Fast on all devices. |
| [**adapter-automerge**](packages/adapter-automerge/README.md) | Automerge | Rust → WASM (1.7MB) | Alternative. Heavier on mobile. |

Switch at startup with `VITE_CRDT=automerge`. Both adapters pass the same end-to-end suites. Try the [in-browser benchmark](https://web-of-trust.de/benchmark) to compare on your device.

### Identity

- **BIP39 Mnemonic** — 12-word recovery phrase (English wordlist)
- **Ed25519** — Signing (via @noble/ed25519)
- **X25519** — Key agreement (ECDH)
- **did:key** — W3C Decentralized Identifier
- **HKDF Master Key** — Non-extractable CryptoKey, hardware isolation when available
- **Encrypted seed storage** — PBKDF2 (600k iterations) + AES-GCM in IndexedDB

### End-to-End Encryption

All data is encrypted before it leaves the device. The relay server only sees ciphertext.

- **Symmetric:** AES-256-GCM (CRDT updates, group content)
- **Asymmetric:** X25519 ECIES (key exchange, 1:1 messages)
- **Envelope Auth:** Ed25519-signed message envelopes
- **Group Keys:** Per-space key with generation-based rotation

### Three Sharing Patterns

1. **Group Spaces** — CRDT-based collaboration (ReplicationAdapter)
2. **Selective Sharing** — Item-level encryption keys
3. **1:1 Delivery** — Attestations, verifications via Relay

## Getting Started

### Prerequisites

- Node.js 22.12+
- pnpm 9+

### Development

```bash
# Install dependencies
pnpm install

# Start the app (version 3, harness target)
pnpm --filter wot-v3 dev

# Start the retired generation-2 demo, to maintain the generation-2 packages (default: Yjs)
pnpm dev:demo
VITE_CRDT=automerge pnpm dev:demo

# Start landing page
pnpm dev:landing

# Run tests
pnpm test                            # all packages (Vitest)
cd apps/demo && npx playwright test  # generation 2: browser E2E tests (Playwright)

# Build
pnpm build:core
```

### Monorepo Structure

```text
web-of-trust/
├── packages/
│   ├── wot-core/            # @web_of_trust/core — Core library
│   ├── adapter-yjs/         # @web_of_trust/adapter-yjs — Yjs CRDT adapter (default)
│   ├── adapter-automerge/   # @web_of_trust/adapter-automerge — Automerge CRDT adapter
│   ├── wot-relay/           # WebSocket Relay Server (Node.js, SQLite)
│   ├── wot-vault/           # Encrypted Document Store (HTTP, SQLite)
│   ├── wot-profiles/        # Public Profile Service (HTTP, SQLite, JWS)
│   └── wot-fdroid/          # F-Droid repository (Android distribution)
├── apps/
│   ├── wot-v3/              # The app, version 3, on the Real Life Trust Protocol
│   ├── demo/                # Retired: the generation-2 app (version 0.x)
│   ├── benchmark/           # CRDT Benchmark (Yjs vs Automerge)
│   └── landing/             # Landing Page
└── docs/                    # Architecture docs & specifications
```

### Packages

| Package | Description | Links |
| ------- | ----------- | ----- |
| [`@web_of_trust/core`](packages/wot-core/) | Core library — identity, crypto, adapters, services | [npm](https://www.npmjs.com/package/@web_of_trust/core) |
| [`@web_of_trust/adapter-yjs`](packages/adapter-yjs/) | Yjs CRDT adapter (default) — pure JS, 76x faster on mobile | |
| [`@web_of_trust/adapter-automerge`](packages/adapter-automerge/) | Automerge CRDT adapter — Rust→WASM | |
| [`wot-relay`](packages/wot-relay/) | WebSocket Relay Server — message forwarding, delivery ACK, SQLite | |
| [`wot-vault`](packages/wot-vault/) | Encrypted Document Store — append-only, capability auth, SQLite | |
| [`wot-profiles`](packages/wot-profiles/) | Public Profile Service — JWS verification, REST API, SQLite | |

### Quick Start (Code)

```typescript
// Core — identity, crypto, messaging (root exports)
import {
  IdentityWorkflow,
  WebCryptoProtocolCryptoAdapter,
  WebCryptoAdapter,
  OutboxMessagingAdapter,
} from '@web_of_trust/core'

// Opt-in browser adapters (subpath exports)
import { IndexedDbIdentitySeedVault } from '@web_of_trust/core/adapters/storage/indexeddb'
import { HttpDiscoveryAdapter } from '@web_of_trust/core/adapters/discovery/http'
import { WebSocketMessagingAdapter } from '@web_of_trust/core/adapters/messaging/websocket'

// Profile publication workflow (replaces the former ProfileService)
import { createProfilePublicationWorkflow } from '@web_of_trust/core/application'

// CRDT adapter — choose one
import { YjsReplicationAdapter } from '@web_of_trust/adapter-yjs'
// or: import { AutomergeReplicationAdapter } from '@web_of_trust/adapter-automerge'

// Create identity with the reference workflow
const workflow = new IdentityWorkflow({
  crypto: new WebCryptoProtocolCryptoAdapter(),
  vault: new IndexedDbIdentitySeedVault(),
})
const { mnemonic, identity } = await workflow.createIdentity({
  passphrase: 'my-passphrase',
  storeSeed: true,
})

console.log(mnemonic)          // 12-word BIP39 mnemonic
console.log(identity.getDid()) // did:key:z6Mk...
```

## Tests (generation 2)

**2,400+ automated tests** across all packages (Vitest), plus **22 Playwright end-to-end tests** covering onboarding, verification, spaces, and multi-relay failover. A dedicated encrypted-sync E2E suite runs against a real relay — with **both** CRDT adapters (Yjs and Automerge).

## Features of the retired generation-2 demo

What `apps/demo` (version 0.x) did. The app in `apps/wot-v3` is described in its own [README](apps/wot-v3/README.md).

- **Onboarding** — Create identity with 12 Magic Words + passphrase
- **Recovery** — Restore identity from seed on any device
- **QR Verification** — In-person identity verification via camera
- **Contacts** — Manage verified contacts
- **Attestations** — Attest skills/properties, receive, publish
- **Spaces** — Encrypted group collaboration (CRDT)
- **Trust Graph** — Interactive visualization of your verified network
- **Profile Sync** — JWS-signed profiles published to wot-profiles
- **Public Profile** — Viewable without login
- **Multi-Device** — Sync via Relay + Vault
- **Offline-First** — Local data, offline banner, outbox queue
- **i18n** — German + English (per-app system language on Android)
- **Dark Mode** — Fully supported
- **Debug Panel** — Persistence metrics, relay status, CRDT info

## Documentation

The documents under `docs/` describe generation 2. The v3 app documents itself in [`apps/wot-v3`](apps/wot-v3/), the protocol in [`real-life-org/trust-protocol`](https://github.com/real-life-org/trust-protocol).

| Document | Description |
| -------- | ----------- |
| [Current Implementation](docs/CURRENT_IMPLEMENTATION.md) | What's built, what works, architecture decisions |
| [NLNet Application](docs/nlnet-application-2026.md) | Funding application (NGI Zero Commons Fund) |
| [Adapter Architecture](packages/wot-core/README.md) | 7-adapter specification (wot-core README) |
| [Sync Architecture](docs/architecture/sync.md) | How data flows between devices, services, and users |
| [Identity & Keys](docs/concepts/identity-and-keys.md) | Key generation, protection, and management |
| [Framework Evaluation](docs/research/framework-evaluation.md) | 16 frameworks evaluated |
| [Social Recovery](docs/concepts/social-recovery.md) | Shamir Secret Sharing concept |
| [Threat Model](docs/security/threat-model.md) | STRIDE analysis |
| [Encryption Protocol](docs/architecture/encryption.md) | E2E encryption design |

## Related Projects

- **[Real Life Stack](https://github.com/real-life-org/real-life-stack)** — Modular app toolkit for local communities, built on Web of Trust

## Contributing

We're looking for:

- Communities who want to try it
- Feedback on UX and concept
- Developers who want to build with us: on the app in [`apps/wot-v3`](apps/wot-v3/) or on the library [`@real-life/trust-protocol`](https://www.npmjs.com/package/@real-life/trust-protocol), not on `apps/demo`

## License

[MIT](LICENSE)
