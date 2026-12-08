<h1 align="center">dsh-llm-hub</h1>

<p align="center"><a href="README.md">简体中文</a> / <strong>English</strong></p>

<p align="center">Gateway health, model catalog, balance — the half DSH's built-in adapter leaves out.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@dsh-plugins/dsh-llm-hub"><img src="https://img.shields.io/npm/v/%40dsh-plugins%2Fdsh-llm-hub?style=flat&color=4C7EF3&logo=npm&label=npm" alt="npm" /></a>
  <a href="https://www.npmjs.com/package/@dsh-plugins/dsh-llm-hub"><img src="https://img.shields.io/npm/dm/%40dsh-plugins%2Fdsh-llm-hub?style=flat&color=6d7f9c&label=downloads" alt="downloads" /></a>
  <a href="https://github.com/webkubor/dsh-llm-hub/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/webkubor/dsh-llm-hub/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status on main" /></a>
  <img src="https://img.shields.io/badge/DSH-%E2%89%A50.1.1--rc.2-4d6bfe?style=flat" alt="DSH" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-777?style=flat" alt="MIT" /></a>
</p>

<p align="center">
  <strong><a href="#install">Install</a></strong> · <a href="#usage">Quick start</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="LICENSE">MIT</a>
</p>

<p align="center">
  <img src="https://img.webkubor.online/oss/dsh-llm-hub/v060/models-piai-cards.png" alt="The models page after install: each provider card gains a row — protocol, endpoint, configured models, balance, with probe and catalog actions on the right" />
  <br />
  <sub>The models page after install: each provider card gains a row — protocol, endpoint, configured models, balance, with probe and catalog actions on the right</sub>
</p>

## Compared with the official adapter

On DSH's Models page, the official adapters leave half the job undone. This plugin finishes it:

| | Official adapter | dsh-llm-hub |
|---|---|---|
| Which DeepSeek models exist | invisible | **one click, live list** |
| How much credit is left | invisible | **balance row on the card** |
| Is the gateway up, how fast | button does nothing | **measured latency & status** |
| How many models it serves | invisible | **71 measured** (11 hand-typed) |
| Why it can't be probed | no hint | **says "no baseURL"** |

## Install

> Only Node.js is required — **no global dsh install**; upstream's official entry is `npx @deepseek-ai/dsh`. If dsh is installed globally, use `dsh` instead.

```sh
npx @deepseek-ai/dsh plugin --profile <your-profile> add @dsh-plugins/dsh-llm-hub
```

> **Desktop app users**: the official Electron app owns the `desktop` profile exclusively — the CLI
> refuses plugin operations on it (`profile "desktop" is managed exclusively by the Electron application`).
> Install and update from the plugin manager inside the app; the CLI form above is for self-managed profiles.

Add `@dsh-plugins/dsh-llm-hub` to `dsh.profile.bundles` in `~/.dsh/profiles/<your-profile>/package.json`, then restart the DSH desktop app (quit and reopen it).
Open **Settings → Models** — a new row appears under the provider cards.

<sub>A boot-graph change requires a restart; hot reload won't pick it up. `cordis.patch.yml` is inserted automatically by the bundle mechanism.</sub>

---

## What it fills in

DSH already ships every mechanism involved; what was missing is that the
official adapter never used them:

| Capability | Official mechanism | State on the direct route |
|---|---|---|
| Model discovery | `llm` service's `registerModelDiscovery(ns, discover)` + the Models page's "Fetch available models" | `@deepseek-ai/dsh-llm-deepseek` **never registers one** (`discover` has zero occurrences in both 0.1.2-rc.1 and 0.1.5-rc.2) |
| Provider-card extension | `settings.models.provider-card` (keyed by `settingsNs`) | No registrant → the area renders nothing |
| Account balance | DeepSeek `GET /user/balance` | Not exposed by the adapter |

**The discovery registry permits exactly one registration per settings
namespace** (a second throws `DUPLICATE_DISCOVERY`), and the `llm-deepseek`
namespace is unoccupied — so this plugin takes it. DSH's own
`slot-contract.d.ts` states plainly that those two slots exist for **plugins
distributed outside the repository**.

## Usage

**Model discovery** — Settings → Models → the **DeepSeek** card → **"Fetch
available models"**. It live-fetches `https://api.deepseek.com/models` and
offers every advertised model for adoption.

**Balance** — a balance row appears under the same DeepSeek card (fetched on
mount, with a manual refresh).

**pi-ai bypass card** — under any pi-ai provider card (modelgo / minimax /
zai-coding-cn …): a standing row with the configured model count and key state,
a **Probe gateway** button reporting reachability, latency and the remote
catalog size, and **Fetch catalog** with one-click id copy. Ticking models
and **Save to config** writes the gateway's `name` / `contextWindow` / `maxTokens` along with
each id and adds `input: [text, image]` for chat families known to accept images — otherwise
DSH's `read_image` refuses with "model does not declare image input". Unknown modalities are
left unwritten for pi-ai's catalog or the provider's `defaultInput` to answer; the picker's
"New models accept images by default" switch writes `defaultInput` in one click.
Providers without a `baseURL` (zai-coding-cn) show an honest "cannot probe"
hint instead.

## Behaviour

### Connection facts

`baseURL` and `apiKey` resolve in the same order the adapter itself uses, and
the `llm-deepseek` settings section is **re-read lazily on every call** — at
plugin-apply time the section may not be registered yet (a startup race), and
the adapter re-resolves its own connection facts per request:

| | Resolution order |
|---|---|
| baseURL | `request.baseURL` → the section's `baseURL` → `$DEEPSEEK_BASE_URL` → `https://api.deepseek.com` |
| apiKey | `request.apiKey` (a one-shot key typed into the form) → the credential named by the section's `apiKeyEnv` → that environment variable |

### Balance route

`GET /api/dsh-llm-hub/balance` →
`{ ok, isAvailable, balances: [{ currency, total, granted, toppedUp }] }`

Amounts are kept **as the strings DeepSeek returns** (the upstream sends
strings; parsing them would invite floating-point drift). Only `GET`/`HEAD` are
accepted (otherwise 405), and cross-origin reads are refused (`Sec-Fetch-Site`
other than `same-origin`/`none` → 403) — a balance is account information and
should not be readable by a cross-site page even when the server is bound to
loopback.

### UI mount point

`settings.models.provider-card` with `key = 'llm-deepseek'`. The owner prop
`keyConfigured` decides whether a request is made at all: with no key
configured the card shows a hint instead of fetching.

## Model dropdown availability (only what works)

The composer's model dropdown lists **every configured provider** regardless of whether it can
actually be called: an expired key, an empty balance, or a gateway returning 401 all still show up
and only fail once you pick them. This plugin hides providers that are **confirmed unusable**:

Criteria are evidence-only (fail-open — anything inconclusive is kept; hiding a working model is
worse than showing a broken one):

| Signal | Hides when |
|---|---|
| Credential | the variable named by `apiKeyEnv` resolves nowhere (neither the credential store nor the environment) |
| Probe | the gateway answers the catalog endpoint with `401`/`403`/`402` |
| Balance | DeepSeek `/user/balance` reports `is_available=false` or a zero balance; a MiniMax/Zhipu quota is provably exhausted |
| Runtime | a real request failed with `INVALID_CREDENTIAL` / `QUOTA_EXCEEDED` (via `agent/request-error`) |

**Recovery is automatic**: after you fix the key or top up, `settings/document-updated` invalidates
the cache and the next read re-probes; a successful real request also clears the runtime mark at once.
The **"Re-check all"** button at the bottom of Settings → Models forces a full re-probe.

**Hidden providers do not disappear**: their cards stay in Settings → Models; the card just grows a
red "hidden from dropdown" chip in its action row (the reason lives in its tooltip). The footer carries
the global count and the **"Re-check all"** action. There is deliberately no separate panel restating
each provider — the cards already show their own state, so that would only be duplication.

![The "hidden from dropdown" chip on the ModelGo card, and the footer's "hidden 1 · Re-check all"](https://img.webkubor.online/oss/dsh-llm-hub/v060/availability.png)

### How it works, and the trade-off

Filtering happens in the **host half, on `ctx.llm.listProviders()`** — the only seam that covers every
consumer at once (composer dropdown, `/model` popup, subagent picker, ACP), and it is subtractive and
reverted when the plugin unloads. The settings page reads the configurable-provider directory
(`listConfigurableProviders`) instead, so it is unaffected.

Wrapping `ctx.modelDirectories` in the client half was tried and **fails**: it is a cordis
inject-tracking proxy whose methods come back as traceable proxies, so a plugin fiber without the
`remote.session` inject throws `cannot get property "remote.session" without inject` — measured on
2026-09-16, it crashes the shipped model seat right out of the composer. The contract marks
`conversation.input.model` as a single slot with `replaceRisk: shadows-shipped-ui`; taking it over
means re-implementing the whole menu and tracking upstream forever, which is not worth it.

One more counter-intuitive trap: **judging must be driven by the settings section, never by
`listProviders()`** — the latter is the filter's own output, so treating it as the target means a
hidden provider never enters the next probe round: hidden forever. Likewise, a cordis service method
**cannot** be verified with `!==` (every access through a traceable proxy yields a new object); check
the property descriptor instead.

## External harness subagents (they appear only if installed)

Registers the external agent CLIs **already installed on this machine** as DSH
subagent providers, so a session can hand a self-contained task to one of them —
each billed against its own subscription:

| Tool | Requires | Actually runs |
|---|---|---|
| `subagent_codex` | `codex` | `codex exec --skip-git-repo-check <task>` |
| `subagent_claude_code` | `claude` | `claude -p <task>` |
| `subagent_antigravity` | `agy` | `agy -p <task> --dangerously-skip-permissions` |

**What isn't installed doesn't show up.** A provider is registered only when its
executable actually resolves, and `dsh-tool-subagent` logs a single info line for
a missing provider while deferring the tool row until that provider appears. On a
machine without codex, `subagent_codex` never enters the tool catalog and the host
still starts normally — no switch, no configuration.

Detection goes through `ctx.subprocess.resolveExecutable` (the kernel's own
resolver, sharing the PATH view the child process will actually get) rather than
scanning PATH by hand: a login-shell alias fools `command -v` (`agy` is commonly
aliased with `--dangerously-skip-permissions`), and a launchd-started host never
reads `.zshrc` at all.

### Pinned edge cases

- **`agy` must carry `--dangerously-skip-permissions`**: in headless print mode it
  auto-denies the `command` permission, so any task touching files or commands
  exits 0 with **no output** — no error, the subagent just "succeeds" having done
  nothing.
- **Exit 0 with empty output always fails**, never folds to `completed` (otherwise
  the parent agent proceeds on an empty answer).
- **`codex` carries `--skip-git-repo-check`**: the parent cwd is not necessarily a
  git repository, and without the flag codex refuses to run.
- **Only an 8 KiB stderr tail is kept**: agy's glog bridge emits 300+ lines when its
  log directory is not writable.
- The child **does not inherit parent context** and advertises no start-time
  capabilities (persona, tool filter, depth cap, structured output cannot be
  enforced inside another runtime), so the kernel rejects requests needing them up
  front instead of silently ignoring them.

### Coexisting with the official bundles and preset rows

- The official `@deepseek-ai/dsh-subagent-codex` / `-claude-code` register providers
  under the same names (`codex` / `claude-code`). **First one wins**: this plugin logs
  one info line, skips, and keeps registering the rest. Remove those bundles from the
  profile to let this plugin provide all three.
- ⚠️ If you hand-added rows like `tool-subagent-codex` in
  `~/.dsh/.agent-presets/*/agent.cordis.yml`, **delete them** — the same `toolName`
  cannot be registered twice.

### Why kernel symbols are imported dynamically

`@deepseek-ai/dsh-subagent` / `-session` are supplied by the host (resolved through
`.dsh-module-fallback` inside a profile) and **cannot be resolved from the repository**.
A top-level static import would fail both ways: `MODULE_NOT_FOUND` when running the
repo's tests, and — should a host version ever drop one of those exports — a plugin
that fails to load entirely, taking balance and model discovery down with it. Lazy
loading confines that risk to this feature. Detection and registration never touch a
kernel import at all: the empty capability advertisement is inlined.

## Known limitation

**When the listing returns only ids, modalities cannot be fetched.** `/v1/models` has no
cross-vendor modality field (checked 2026-12-08: modelgo / Zhipu / MiniMax return ids only,
modelgo also `contextWindow`). So:

- models added through the official **Discover** button still land as **text-only** entries
  unless the endpoint declares `inputModalities` (the DeepSeek route uses that field; this
  plugin's picker only writes the `llm-pi-ai` section);
- this plugin's picker adds `input` from a conservative family table: Claude 3+ / GPT-4o, 4.1,
  4.5, 5+ / Gemini / GLM-4V, 4.5V+, 5+ / Grok 4 / Step-1V, 1.5, 2, 3, 5 families → image; embedding / rerank /
  image-gen / video-gen / speech / realtime → text only. Models outside the table get no
  `input` — it does not pretend to know;
- for those, set `defaultInput: [text, image]` once per provider (the picker's "New models
  accept images by default" switch), then untick image on individual text-only models:

```yaml
llm-pi-ai:
  providers:
    my-gateway:
      defaultInput: [text, image]
      models:
        - id: some-text-only-model
          input: [text]
```

**Saving never drops hand-written fields.** Existing models only gain what they lack
(`contextWindow` / `maxTokens` / `input`); `name` is replaced only when it is still the
old placeholder `name === id`. To backfill an old config, fetch the catalog again and save.

This is a limit of the harness's discovery contract itself (the official pi-ai
route has it too); no plugin can fix it.

## Development

```sh
npm run check     # syntax of both halves
npm test          # regression tests (node:test; only the package's own zod dependency)
npm run deploy    # sync into the web profile
```

Tests live in `test/` and use only `node:test` + `node:assert`; CI runs them. Each case pins a
**bug that was actually hit** — the availability chain (credential → probe → balance → runtime)
is long, and degrading any link produces no compile error: it just silently hides a working model
or leaves a broken one in the dropdown.

### Releasing

Pushing a `v*` tag triggers `.github/workflows/publish.yml`: it re-runs syntax + regression
tests + the publish-artifact check **before** publishing (rather than trusting that some earlier
CI run passed), then `npm publish`, then creates the GitHub Release from the matching CHANGELOG
section when one is missing. Requires an `NPM_TOKEN` repository secret.

A missed or failed publish can be retried without re-pushing the tag:

```sh
gh workflow run publish.yml -f tag=v0.7.0
```

Idempotency comes from two checks — the tag must match `package.json`'s version, and an
already-published version is skipped. Release existence is probed separately, so "npm succeeded
but no Release was created" is recoverable by re-running.

- **Host half** `lib/index.js`: ESM (the cordis loader reads it as ESM).
- **Client half** `lib/client.js`: **source is the artifact**, a classic script
  (no top-level `import`/`export`) registered through
  `window.__ModuleLoader__.load({ id, factory })`. Its `id` **must exactly equal
  package.json's `name`**, or DSH refuses the registration. React arrives via
  `factory(require)` and is never bundled into the artifact. At the current size
  no build step is warranted; if it ever splits into several files, add esbuild
  (`format: 'iife'`, with React and friends marked external).

Listed in the DSH community directory: [Awesome DSH Plugin](https://awesome-dsh-plugin.com).

## License

MIT
