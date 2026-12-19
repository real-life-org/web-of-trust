# Agent guide

Read this before changing anything in this repository.

## Which app

The Web of Trust app is **version 3** in `apps/wot-v3`, on the Real Life Trust Protocol (`@real-life/trust-protocol`, repository `real-life-org/trust-protocol`). Work on the app, a variant of it, a new screen or a new flow goes there. Start with `apps/wot-v3/README.md`.

`apps/demo` is the **retired** generation-2 app (version 0.x). It is not deployed and not released. Do not add features to it, do not copy it as a starting point, and do not take its screens or flows as the current state of the app. If a task names "the app", "the Web of Trust app" or "the demo" without a path, it means `apps/wot-v3`; if it explicitly asks for a change in `apps/demo`, say that the app is retired before doing it.

## Which packages

`packages/wot-core`, `packages/adapter-yjs`, `packages/adapter-automerge`, `packages/wot-relay`, `packages/wot-vault` and `packages/wot-profiles` are generation 2. They are kept working because the Real Life Stack (`real-life-org/real-life-stack`) runs on them: fixes yes, new apps on them no. The v3 app imports none of them.

## Website

`apps/landing` is web-of-trust.de. `web-of-trust.de/app/` is the v3 web app, `web-of-trust.de/simulator/` its simulator, `web-of-trust.de/demo/` a page that says the demo is retired (`scripts/release/demo-retired.html`).

## Releases

`docs/RELEASING.md`. Merging and tagging are done by a maintainer.
