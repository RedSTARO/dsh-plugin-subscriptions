# dsh-plugin-subscriptions [![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

English | [中文](README.zh.md)

Use your **ChatGPT (Codex)**, **Claude**, **Grok (X Premium)**, **GitHub Copilot**, and **Google AI Ultra** subscriptions as LLM providers in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — no API keys required. Codex, Grok, and Google AI Ultra log in via browser OAuth in the DSH web UI (**Settings → Subscriptions**), Copilot uses the GitHub OAuth device flow, and Claude imports credentials automatically from an existing Claude Code session (macOS Keychain or `~/.claude/.credentials.json`) or falls back to the same browser OAuth flow — no Claude Code CLI required. Tokens are stored at `~/.dsh/plugins/subscriptions/auth.json` (mode `0600`) and refresh automatically.

### Highlights

- **Five subscription providers, zero API keys** — live model catalogs, vision inputs, native reasoning-effort selectors, and Codex Fast mode (`/fast`).
- **Multi-account pools & rate-limit resilience** — automatic per-provider failover (`quota_aware`, `quota_normalized`, or `priority`), Codex purchased-credits fallback, and 429 window waiting with [`@deepseek-ai/dsh-llm-retry`](https://www.npmjs.com/package/@deepseek-ai/dsh-llm-retry).
- **Built-in subscription tools** — Codex `web_search`, Grok `x_search`, GPT/Grok `image_generate` (generation & editing), and Grok `video_generate`.
- **Live quota pill & Usage Dashboard** — composer status-bar quota display plus a sidebar **Subscriptions → Usage** dashboard with a 26-week heatmap, token trends, and quota-cycle charts.
- **Fine-grained customization** — per-provider and per-model display names, visible model filtering, context budgets, default reasoning efforts, Codex subagent default speed, and live Claude prompt-cache TTL switching (`5m` / `1h`).

## Demo

**Settings → Subscriptions** manages per-provider login/logout, live quota windows, and client version visibility with no API keys (settings screenshots use demo accounts and catalog data):

![Subscriptions settings page](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/subscriptions.png)

Configure model visibility, custom display names, default reasoning effort, context budget, and Codex subagent default speed together in **Edit model list**, with unified Save and Cancel actions:

![Model settings](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/model-settings.png)

Enable or disable Codex web search and image generation, plus Grok image generation, video generation, and X search per provider (changes apply to sessions created after saving):

![Provider tools](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/provider-tools.png)

Logged-in providers join the native session model picker with their live model catalogs:

![Model picker with subscription models](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/model-picker.png)

Models advertising reasoning levels get a native **Effort** selector in the same menu — Codex, Grok, Copilot (auto-rerouting dual-endpoint models to `/responses` when combining tools with effort), and Google AI Ultra:

![Reasoning effort selector](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/model-effort.png)

Codex models advertising the fast tier get a composer **Speed** toggle (Standard / Fast, `service_tier: priority`) and the `/fast` slash command. Choices are remembered per model across switches and restarts, while subagents follow their own per-model **Subagent default speed** setting unless overridden in that child session:

![Speed toggle with the Standard/Fast menu open](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/speed-toggle.png)

The composer’s stats row shows a **subscription usage** pill for the active subscription model’s provider. It hides for non-subscription models. Click it to see accounts (default starred), reset times, stale status and Codex credit balances. In **Settings → Subscriptions → Display**, toggle **Show current subscription quota** and **Show Subscriptions in sidebar**, or choose whether **Quota percentages** shows used or remaining quota. These preferences are saved per browser and synced across tabs. If you hide the sidebar entry, **Open usage dashboard** in the same card still opens the dashboard. See [Usage Tracking & Dashboard](docs/usage-tracking.md) for caching and refresh behavior.

![Subscription usage pill expanded to show every provider and account](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/usage-badge.png)

Open **Subscriptions** from the DSH sidebar for the unified **Usage** (default) and **Settings** tabs (older hosts without sidebar panels, and browsers where the sidebar entry is hidden, keep **Settings → Subscriptions → Open usage dashboard**). The **Usage Dashboard** aggregates input, output (including reasoning without double-counting), cache-read, and cache-write tokens across **Codex**, **Claude**, and **Grok** (excludes Copilot and Google AI Ultra), filterable by provider, account (including signed-out historical accounts), and time range (`7D`, `30D`, `90D`, `All`):

- **Overview & trends** — KPI cards, a **26-week UTC calendar heatmap** (click any day for per-model/provider details), a daily stacked token trend chart, and a ranked **By Model / By Provider** breakdown.
- **Quota cycles** — a dual-axis combo chart comparing each 5-hour or weekly cycle's token consumption against observed quota utilization `%`, with active-cycle pills and an inline inspector.

![Sidebar Subscriptions Usage Dashboard with KPIs, 26-week heatmap, daily trend, and model distribution](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/usage-dashboard.png)

![Quota Cycles dual-axis combo chart comparing cycle tokens and quota utilization percentage](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/usage-quota-cycles.png)

Usage from DSH sessions before tracking began is read once from the session history and saved as per-provider UTC daily totals; it appears in the **All accounts** view only. Aggregate counts and cycle metadata are stored locally under `~/.dsh/plugins/subscriptions/usage/` (mode `0600`) — never prompts, credentials, or per-request logs. **Clear history** clears this plugin's local history for one or all providers without affecting sessions, accounts, or live quota. See [Usage Tracking & Dashboard](docs/usage-tracking.md).

The `image_generate` tool renders generated and edited images inline in the conversation:

![image_generate renders the image inline](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/image-generate-inline.png)

Its `provider` argument picks the backend — the same prompt via GPT (`gpt-image-2`, top) and Grok (`grok-imagine-image-2.0`, bottom):

![image_generate with provider gpt vs grok](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/image-generate-providers.png)

The `video_generate` tool plays generated MP4 clips inline:

![video_generate plays the clip inline](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/video-generate-inline.png)

## Providers

| Route | Subscription | Models & Auth | Usage Telemetry |
|-------|--------------|---------------|-----------------|
| `codex` | ChatGPT Plus / Pro | Live catalog from `chatgpt.com/backend-api/codex/models`; browser OAuth | 5-hour, weekly, per-model weekly windows, plan & credits (`wham/usage`) |
| `claude` | Claude Pro / Max | Live catalog from `api.anthropic.com/v1/models`; Claude Code credential import or browser OAuth | 5-hour, weekly & per-model weekly windows (`api.anthropic.com/api/oauth/usage`) |
| `grok` | X Premium (xAI) | Live chat catalog from `api.x.ai/v1/models` + Grok CLI reasoning efforts & context tiers; browser OAuth | Shared weekly pool & tier (`cli-chat-proxy.grok.com/v1/billing`) |
| `copilot` | GitHub Copilot | Live catalog from `api.githubcopilot.com/models` (`/chat/completions` & `/responses`); GitHub OAuth device flow | Not exposed by Copilot |
| `antigravity` | Gemini (Antigravity) | Separate Google sign-in and account-specific models. Complete Antigravity onboarding if needed. No Ultra selection required. | Account quota |
| `google-ai-ultra` | Google AI Ultra | Fixed Gemini catalog via the Interactions API and browser OAuth | No usage endpoint |

> Google AI Ultra can sign in with the built-in Desktop OAuth client. For a custom client, the plugin checks **Settings → Subscriptions → Google AI Ultra → Edit OAuth override**, then `config.googleAiUltra`, then `GOOGLE_AI_ULTRA_CLIENT_ID` and `GOOGLE_AI_ULTRA_CLIENT_SECRET`, and finally the built-in client. Each override layer requires both fields. Clearing the Settings override uses the next configured layer or the built-in client. See [Configuration and storage](docs/configuration-and-storage.md#googleaiultra-options).

Only logged-in providers appear in the model picker; catalogs refresh on login/logout, on startup (skipping snapshots newer than 5 minutes), every 60 minutes, or on demand via **Edit model list → Refresh**. Vision-capable models declare `['text', 'image']` input modalities and translate image attachments to each provider's wire format.

### Built-in tools

Registered automatically when the corresponding provider is enabled (configurable per provider in **Edit model list → Provider tools**, applying to new sessions):

- **`web_search` provider (Codex)** — uses Codex's hosted web search through DSH's native `web_search` tool and citation UI, following the default Codex account and plugin proxy. It registers as a candidate behind the host's `web` seam (auto-selected when alone, or chosen via `web.searchProvider` alongside others); turning **Web search** off withdraws only this candidate.
- **`x_search` (Grok)** — xAI's hosted X search returning `{ answer, citations }`.
- **`image_generate` (ChatGPT or Grok)** — `gpt-image-2` via Codex or `grok-imagine-image-2.0` via xAI. `provider` selects `gpt` (default) or `grok`, falling back if the preferred provider is logged out. Pass `referenceImages` (1–5 complete DSH attachment references from uploads, `read_image`, or previous generations; local paths are not references) to edit existing images via Codex `/backend-api/codex/images/edits` or Grok `/v1/images/edits`. Outputs save to `~/.dsh/plugins/subscriptions/images/`. Generation and editing share same-provider multi-account failover (see [Image Account Scheduling](docs/image-account-pool.md)).
- **`video_generate` (Grok)** — `grok-imagine-video-1.5` via `api.x.ai/v1/videos` (async submit + poll), supporting duration (1–15 s), aspect ratio, resolution, and image-to-video (`image_url`). MP4s save to `~/.dsh/plugins/subscriptions/videos/` and play inline.

See the [Provider Guide](docs/providers.md) for authentication, client-version discovery, reasoning replay, and request protocols.

## Install

This checkout ships its own runtime snapshot. It is not interchangeable with the upstream npm or GitHub distribution. Use the [local build](#develop) and select this package directory in DSH's plugin manager. Building or packing does not install, activate or reload a plugin.

Headless usage without installing into a profile (log in via the web UI first — the token file is shared):

```sh
cp overlay.example.yml overlay.yml   # set name: to this checkout's absolute lib/index.js path
dsh --profile headless --patch <checkout>/overlay.yml "your task"
```

## Update

Update the complete checkout, including `lib/`, then run the offline checks below. Do not replace the snapshot with a partial rebuild from `src/`.

## Use

1. Start `dsh web` and open the printed URL.
2. Open **Settings → Subscriptions** and click **Connect** on a provider:
   - **Claude** imports credentials immediately if you have logged into Claude Code before; otherwise it uses browser OAuth.
   - **Codex** and **Grok** authorize in a browser tab and accept a pasted callback URL or code. **Google AI Ultra** uses browser OAuth and requires the full callback URL with its state for manual completion.
   - **Copilot** displays a GitHub device code to enter at `github.com/login/device`.
3. In any session, open the model picker (`/model`) and select a model under your connected subscription. Logged-out providers stay out of the picker and direct requests fail cleanly with `MISSING_CREDENTIAL`.

### Multiple accounts & model pools

Every provider supports multiple accounts via **Add account** (Claude offers **Browser authorization** and **Import Claude Code** separately so OAuth accounts refresh independently without colliding on the CLI Keychain). Accounts are keyed by identity (email / login, or workspace+user for Codex); the ★ default account serves direct routes.

Select a shared model under **Account Pool** to use the routing policy. An independent `account · model` entry stays pinned. The pool only uses accounts that are included in the LLM pool and allow the selected model.

With **Codex → Manage → Pool routing policy → Auto-switch all pooled accounts**, requests for the same model use included quota in order: **Plus → Pro Lite → Pro → other or unknown plans**. The existing scheduling and session preferences apply within each tier. Even a Plus account with 1% left precedes Pro Lite. An exhausted five-hour or weekly window, an active cooldown, or a 429 before output moves the request to the next available account. Once a reset is confirmed, subsequent requests prefer the lower tier again. Purchased credits remain a last resort after all included quota.

If a limit arrives after output has started, the pool keeps the cooldown on that account. With an eligible alternative, DSH can retry the failed step without waiting for that account’s reset. The pool never splices output from two accounts. Same-plan switching never crosses plans, and both pinned modes stay on one account. `rateLimit.wait` affects the host’s retry delay ceiling, not account selection.

Open **Settings → Subscriptions → provider → Manage** to set account aliases, pool participation, model allowlists, and independent single-account model entries (which stay bound to one account without failover). See [Account & Model Management](docs/account-management.md) and [Model Pools & Rate Limits](docs/pool-and-rate-limits.md).

### Display names, visible models, effort & speed

- **Subscription & model display names** — edit the provider display name at the top of **Manage** and per-model names in **Edit model list** (single-line, up to 80 characters, saved in `provider-settings.json`). Subscription names also update provider group headers in the native model picker. Clear a name or choose **Reset to default** to restore defaults; provider/model IDs and routing are unaffected.
- **Edit model list** — filter visible models (automatic discovery by default, or save an explicit selection; hidden models remain usable by existing sessions), configure default reasoning effort (**Follow provider** or override, intersected across pool members), set Codex token context budgets or Grok `context_windows` tiers (local DSH compaction budget only), set Codex **Subagent default speed**, toggle provider tools (Codex `web_search` and `image_generate`; Grok `image_generate`, `video_generate`, and `x_search`), or click **Refresh** to reload the live catalog immediately. All edits share one **Save changes / Cancel** pair.
- **Remembered Codex speed** — the composer **Speed** toggle and `/fast` remember your last successful choice per underlying model across switches and restarts (`model-speeds.json`), independently of subagent defaults.
- **Google AI Ultra reasoning effort** follows the selected Gemini model’s supported levels and default.

### Usage badge & dashboard

- **Composer pill** — shows up to two percentages for a single-account provider (5-hour first, weekly second) or an account count for multi-account providers; click to inspect every provider, account, reset time, and Codex credit balance.
- **Display preferences** — **Settings → Subscriptions → Status-bar quota display** (`Current subscription only` / `Hidden`), **Quota percentages** (`Used` / `Remaining`), and **Left sidebar entry** (`Shown` / `Hidden`) save locally in the browser and sync across tabs without affecting routing or exhaustion guards. Hiding the launcher never unregisters the dashboard page, and an open dashboard returns to the conversation instead of being stranded.
- **Usage Dashboard** — open **Subscriptions** in the sidebar to view KPIs, the 26-week heatmap, daily token trends, and 5-hour/weekly quota cycles across Codex, Claude, and Grok, or clear local plugin usage history. See [Usage Tracking & Dashboard](docs/usage-tracking.md).

## Configure

Core plugin configuration in your DSH profile:

```yaml
- id: llm-subscriptions
  name: dsh-plugin-subscriptions
  config:
    providers: [codex, claude]        # subset; default all five
    streamIdleTimeoutMs: 300000
    claudePromptCacheTtl: 5m          # Claude prompt-cache TTL: 5m (default) or 1h (also live-toggleable in Manage)
    claudeDeferTools: []              # Claude: literal tool names or prefix* patterns sent with defer_loading
    rateLimit:
      strategy: auto                  # switch across pooled accounts; defaults to wait, overridable in Subscriptions
      wait: true                      # wait out disclosed 429 reset windows (default)
      maxWaitMs: 21600000             # 6 h ceiling (covers a 5-hour session window)
    models:                           # optional catalog overrides
      codex:
        - { id: gpt-5.6-sol, name: GPT-5.6 Sol, contextWindow: 272000, inputModalities: [text, image] }
      copilot:                        # manual entries disable Copilot catalog discovery
        - { id: gpt-5.6-sol, wire: responses }   # copilot only: pin chat-completions or responses
    pool:
      enabled: true                   # default; active when a provider has ≥2 accounts
      strategy: quota_aware           # priority | quota_aware | quota_normalized
      switchMargin: 2                 # hysteresis factor for quota_aware / quota_normalized
      autoAccounts: true              # automatically pool shared catalog models across accounts
      families:                       # optional explicit same-provider account list for a model
        claude-sonnet-5:
          - { provider: claude, model: claude-sonnet-5 }
          - { provider: claude, account: bob@example.com, model: claude-sonnet-5 }
      tiers:                          # optional extra cross-model fallback rows in the picker
        smart:
          - { provider: claude, model: claude-sonnet-5 }
          - { provider: codex, model: gpt-5.6-sol }
          - { provider: grok, model: grok-4.6 }
```

To automatically wait out a disclosed 429 rate-limit window when a single account or an entire pool is cooling down (up to `rateLimit.maxWaitMs`), include [`@deepseek-ai/dsh-llm-retry`](https://www.npmjs.com/package/@deepseek-ai/dsh-llm-retry) in your profile composition:

```yaml
- name: '@deepseek-ai/dsh-llm-retry'
```

Where to find detailed configuration and tuning references:

- **Full YAML schema, environment variables & `~/.dsh/plugins/subscriptions/` storage layout** → [Configuration & Storage](docs/configuration-and-storage.md)
- **Pool strategies (`priority`, `quota_aware`, `quota_normalized`), Codex credits fallback, cooldowns, 429 waiting & Codex reset cards** → [Model Pools & Rate Limits](docs/pool-and-rate-limits.md)
- **Provider-specific options & protocol quirks** (`claudePromptCacheTtl` — also adjustable without restart under **Settings → Subscriptions → Claude → Manage → Prompt cache lifetime**, `claudeDeferTools`, Claude extended thinking replay, Copilot `wire`, `codexClientVersion`, Google AI Ultra OAuth) → [Provider Guide](docs/providers.md)

### Proxy

Prefer DSH's host-managed proxy (`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` and `NO_PROXY` in your launch environment or `$DSH_HOME/.env`; see the [DSH network proxy guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.1.3-alpha.1/docs/user/guide/network-proxy.md)), then restart DSH and **disable the plugin proxy**. Note that environment proxy credentials are inherited by child commands, unlike the plugin's private config.

An optional per-plugin override remains available in **Settings → Subscriptions → Proxy → Configure…** for subscription-only routing (covering token exchanges, model streams, usage lookups, catalog discovery, and `web_search` / `x_search` / `image_generate` / `video_generate`). Configure the HTTP(S) proxy URL (`http://127.0.0.1:7890`), optional username/password (saved in `~/.dsh/plugins/subscriptions/proxy.json`, mode `0600`, never returned to the browser), and optional comma-separated bypass hosts, then verify with **Test**. Changes apply immediately without restarting; disabled/bypassed requests fall back to DSH's global fetch routing (use host `NO_PROXY` for guaranteed direct connections). Browser OAuth tabs follow your browser/system proxy, and SOCKS proxies are not supported.

## Documentation

- [Documentation Index](docs/README.md) — overview of all guides
- [Account & Model Management](docs/account-management.md) — multi-account Manage panel, aliases, pool allowlists, independent entries, display names & Claude cache TTL toggle
- [Configuration & Storage](docs/configuration-and-storage.md) — complete YAML schema, environment variables & `~/.dsh/plugins/subscriptions/` local file layout
- [Provider Guide](docs/providers.md) — protocol details, catalog/version discovery, quirks & advanced options for Codex, Claude, Grok, Copilot & Google AI Ultra
- [Model Pools & Rate Limits](docs/pool-and-rate-limits.md) — scheduling strategies (`priority`, `quota_aware`, `quota_normalized`), credits fallback, cooldowns, 429 window waiting & Codex reset cards
- [Usage Tracking & Dashboard](docs/usage-tracking.md) — Usage Dashboard storage, quota-cycle tracking, status-bar badge caching & multi-process durability
- [Image Account Scheduling](docs/image-account-pool.md) — multi-account failover for `image_generate` (generation & editing)
- [Local development](#develop) — snapshot inputs, offline checks and packaging

## Develop

Run in this directory with Node.js 24 and npm. No install, DSH profile, sibling plugins, network or TypeScript toolchain is needed for these commands:

```sh
npm run build
npm run test:build
npm pack --offline
```

- **Host**: the checked-in `lib/index.js` and its local imports are authoritative. The build parses their static ESM graph with Node's experimental VM modules API, without executing the plugin. Runtime dependencies still include DSH platform peers and `undici`.
- **Client**: DSH loads `lib/client.js`, not `lib/client/index.js`. The loader and registration code outside the marked section are tracked inputs. Only the section body is generated, from `lib/client/api-key-settings.js`. Keep both files in sync. A missing or ambiguous marker fails the build; review the snapshot rather than guessing where to insert code. Identical output is not rewritten.
- **Packaging**: `prepack` repeats the build. The tarball includes runtime JavaScript, declarations, locales, icon and patch, but not the outdated source map. `test:build` checks the package in an isolated copy. It does not run the broader `npm test` suite or exercise live services.
- **Historical sources**: `src/`, TypeScript specs, pnpm metadata and tsdown configs are from a different upstream revision. They cannot regenerate this snapshot from scratch. The legacy compiler outputs are kept outside `lib/`; never clean that directory as build output.

The plugin owns its subscription routes, settings, usage displays and tools. It requires no other local plugin and does not implement separate model-picker, prompt-rewrite or notification policies.

### Runtime and deployment checks

The plugin does not restrict the DSH version. It omits `engines.dsh` and declares the host's DSH peers as `*`, so DSH can load new releases and prereleases without a version exemption. Admission does not guarantee API compatibility. Check the target CLI for missing imports, registry methods and slots from a checkout with `undici` 7.x available:

```sh
npm run test:dsh -- /path/to/node_modules/@deepseek-ai/dsh
```

This checks admission, static host imports, registration and disposal of an empty catalog, and client slot declarations using the specified CLI and an in-memory link mapping. It does not load a user profile, run subscription code, contact providers or render the UI.

DSH resolves platform peers for an external `link:` from the runtime table. Running Node directly in the checkout may pick up older development packages. For an isolated deployment, pass the absolute `.tgz` path produced by `npm pack --offline` to the DSH plugin manager. This excludes development `node_modules`; the deployment still needs to satisfy the `undici` dependency.

## Related Plugins

Optional third-party projects, not dependencies of this checkout:

- [`dsh-plugin-auto-review`](https://github.com/delef/dsh-plugin-auto-review) — provider-native automatic review for DSH tool approvals. Reproduces Codex Guardian and Grok escalation logic on top of the `codex` / `grok` routes registered here (or compatible routes) via `ctx.llm.stream()`, without touching accounts or credentials. Install with `dsh plugin --profile web add dsh-plugin-auto-review`.
- [`dsh-sidebar-session-provider-icon`](https://github.com/prgrmrwy/dsh-sidebar-session-provider-icon) — draws the brand logo of the selected composer model beside each sidebar session title so `codex`, `claude`, `grok`, `copilot`, or aggregator sessions are recognizable at a glance. Reads DSH's model-selection state (with last-request fallback for historical sessions) without calling providers directly. Install with `dsh plugin --profile web add dsh-sidebar-session-provider-icon`.

## License

[MIT](LICENSE)
