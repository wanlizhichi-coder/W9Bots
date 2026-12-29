# W9Bots — W9 Station × Bloom Multi-Agent Bot System

> Built directly on [T3 Code](https://github.com/pingdotgg/t3code) (`v0.1.17` baseline) with **W9 Station UI customizations**, **Bloom watercolor Bot Dock**, **native-style 1.5s Fast Chat Gateway (`apps/w9-gateway`)**, and **multi-machine async worker orchestration**.

## What W9Bots Adds on Top of T3 Code

1. **W9 Station × Bloom Custom Frontend (`apps/web/src/components/captains/`)**
   - Top sidebar **Bloom Bot Dock** with custom watercolor avatars (`bloomRenderer.ts`), drag-to-reorder, and sidebar activity heatmap / usage carousel.
   - **Native ChatView Fast Direct Chat (`useBotDirectChat.ts`)**: Keeps 100% of T3 Code's native `ChatView`, `MessagesTimeline`, `ChatComposer`, image zoom, and right panels while streaming ~1.5s TTFT multimodal replies through `apps/w9-gateway`.
   - **Non-blocking Heavy Task Escalation (`botOrchestrator.ts`)**: Seamlessly dispatches heavy coding/research work to native T3 background threads, reports conclusions back to fast chat via SSE, and auto-settles completed worker threads.
   - **T3 Connect Resilience (`apps/web/src/components/clerk/` & `packages/client-runtime/`)**: Resilient Clerk script fallback, RFC 2544 (`198.18.0.0/15`) fake-IP route filtering for proxy TUN setups, and `session-pending` supervisor backoff guards.
2. **Zero-Dependency Fast Chat & Orchestration Gateway (`apps/w9-gateway/`)**
   - Pure Node.js ESM HTTP + SSE gateway (`:8319` by default, bound to `127.0.0.1` unless overridden via `W9_GATEWAY_HOSTS`).
   - Connects server-side to an OpenAI-compatible upstream proxy (e.g., `CLIProxyAPI` on `:8317`) — API keys never enter the browser.
   - Includes durable report outbox (`reportOutbox.mjs`), budgeted context handoff (`contextHandoff.mjs`), background idle memory reviewer (`backgroundRuntime.mjs`), multi-bot structured shared tables (`sharedData.mjs`), and T3 Streamable HTTP MCP auto-settle (`autoSettle.mjs`).
3. **Chief of Staff Playbook & Zero-Token Health Probes (`bots/chief-of-staff/`)**
   - Generic bot playbook, `MEMORY.example.md`, `USER.example.md`, and zero-token shell probes (`ops-check.sh`, `http-probe.example.sh`, `digest-summary.sh`).

---

## Quick Start

### 1. Run the Fast Chat Gateway (`apps/w9-gateway`)

```bash
# Required: upstream API key (or CLIProxyAPI config at ~/CLIProxyAPI/config.yaml)
export W9_CLIPROXY_API_KEY="your-upstream-key"

# Optional overrides
export W9_GATEWAY_PORT=8319
export W9_GATEWAY_HOSTS="127.0.0.1"          # Add your Tailscale IP for multi-machine access
export W9_CLIPROXY_BASE="http://127.0.0.1:8317"
export W9_GATEWAY_DATA="$HOME/.w9bots/gateway-data"

node apps/w9-gateway/server.mjs
```

Run gateway unit tests (97 tests, zero external dependencies):

```bash
node --test apps/w9-gateway/*.test.mjs
```

### 2. Build the W9Bots Custom Frontend for T3 Code Desktop

```bash
# Point the web bundle at your gateway host (defaults to http://127.0.0.1:8319;
# can also be overridden at runtime via localStorage['w9bots:gateway-url'])
export VITE_W9_GATEWAY_URL="http://127.0.0.1:8319"

vp install
(cd apps/web && T3CODE_WEB_SOURCEMAP=0 vp build --outDir dist --emptyOutDir)
```

Then in **T3 Code Desktop**:

1. Open **View → Use Custom Frontend…**
2. Select `<repo>/apps/web/dist` and choose **Trust and Use**.
3. Revert anytime via **View → Restore Bundled Frontend**.

### 3. Syncing with Upstream T3 Code

This repository tracks `pingdotgg/t3code` as `upstream`:

```bash
git remote add upstream https://github.com/pingdotgg/t3code.git
git fetch upstream --tags
git rebase v0.1.18   # Resolve any conflicts, then run checks & build
```

---

## Personal Configuration (Gitignored)

Copy the templates locally before customizing (all runtime/personal files are ignored by `.gitignore`):

```bash
cp USER.example.md USER.md
cp bots/chief-of-staff/MEMORY.example.md bots/chief-of-staff/MEMORY.md
```

## Attribution & License

See [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
W9Bots is an unofficial fork built on T3 Code (`© 2026 T3 Tools Inc.`, MIT) and incorporates components adapted from Captains (`© 2026 SoulSniper-V2`, MIT). It is not affiliated with or endorsed by T3 Tools, Inc.
