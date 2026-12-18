# FreeAppStore Platform Docs

Build and publish free web apps at [freeappstore.online](https://freeappstore.online).

## What is FreeAppStore?

We're rebuilding everyday apps for the web. The web is cheaper to build on and run than native, and AI makes it cheaper still, so FreeAppStore apps are free: nothing to download, no ads, no trials, no subscriptions. [Read the mission](https://freeappstore.online/about).

For creators it is a free, open-source PWA platform. Every app gets its own subdomain (`yourapp.freeappstore.online`), GitHub repo, auto-deploy pipeline and storefront listing. Apps are MIT licensed and take no payments.

## For users: desktop and phone apps

- **[Desktop and phone apps](devices.md)** -- what the desktop, Android and iPhone apps do, how to start, what keeps running, and troubleshooting
- **[Where data goes](device-data.md)** -- what those apps store, send and keep, and who sees it
- **[Desktop and phone roadmap](roadmap.md)** -- product roles, release stages and the ordered backlog

## For developers

**Start here: [Build your app on the Shell](getting-started.md#build-your-app-on-the-shell).**
The supported default wraps the app in `Shell` from `@freeappstore/sdk/ui`, with one `nav`
entry per primary screen. The Shell provides the topbar, the app's navigation, an error boundary,
toasts and an offline banner; you write the screens. Custom frames are described in the
[composable starter contract](composable-starter-contract.md).

The [PWA lifecycle](pwa-lifecycle.md) provides prompted updates, guards for unsaved
work and recordings, install support, and explicit offline capabilities.

- **[Getting Started](getting-started.md)** -- scaffold, build, and publish your first app with the CLI
- **[SDK Reference](sdk.md)** -- auth, KV, counters, collections, rooms, proxy, keys, roles, friends, email, and push reminders
- **[UI Components](ui.md)** -- the supported default `Shell` (topbar, navigation, error boundary, toasts) and 25+ drop-in React components
- **[Composable starter contract](composable-starter-contract.md)** -- one foundation, presets, and which layout choices stay free
- **[App verification](app-verification.md)** -- practical keyboard, data, routing and identity checks
- **[Starter release and adoption](starter-release.md)** -- install, extend, update, data boundaries, and verified release evidence
- **[CLI Reference](cli.md)** -- the `fas` command-line tool
- **[VibeCode builder](builder.md)** -- the backlog, tasks, budgets, publishing and controls of the AI builder
- **[Publishing](publishing.md)** -- how `fas publish` provisions and deploys your app
- **[Proxy & Keys](proxy-and-keys.md)** -- secret-injecting proxy and user API key vault
- **[Limits](platform-limits.md)** -- server-enforced quotas and caps
- **[Permissions](permissions.md)** -- declare what your app asks the browser for; it's shown on your listing
- **[Browser Capabilities](capabilities.md)** -- which browser features (mic, camera, sensors, MIDI, USB, workers, wasm…) your app can use
- **[Native companion](native-companion.md)** -- the phone apps' API: pairing, location grants, Contribute
- **[Community generation](community-generation.md)** -- devices generate an app's narration; the server checks and publishes it
- **[Generation nodes](generation-nodes.md)** -- run a headless worker and oversee your computers through your FAS account
- **[Choosing a TTS model](tts-selection.md)** -- supported generation paths, benchmark limits and how to evaluate a voice for your app
- **[Versioning](versioning.md)** -- versions, build numbers and releases of the desktop, Android and iOS apps

## For AI agents

- **[MCP Server](mcp.md)** -- connect Claude Code, Cursor, or any MCP-compatible agent. Its `sdk_reference` tool (feature `shell`) teaches the same Shell-first build
- **[SKILLS.md](https://freeappstore.online/skills.md)** -- full platform guide for AI consumption

## Architecture

- **[Architecture](architecture.md)** -- stack, infrastructure, and design decisions

## Links

| Resource | URL |
|----------|-----|
| Store | [freeappstore.online](https://freeappstore.online) |
| API | [api.freeappstore.online](https://api.freeappstore.online) |
| VibeCode builder | [freeappstore.online/app/build](https://freeappstore.online/app/build) |
| Console | [freeappstore.online/app](https://freeappstore.online/app/) |
| Publisher | [freeappstore.online/app/](https://freeappstore.online/app/) |
| MCP | [mcp.freeappstore.online/mcp](https://mcp.freeappstore.online/mcp) |
| GitHub | [github.com/freeappstore-online](https://github.com/freeappstore-online) |
| npm SDK | [@freeappstore/sdk](https://www.npmjs.com/package/@freeappstore/sdk) |
| npm CLI | [@freeappstore/cli](https://www.npmjs.com/package/@freeappstore/cli) |
