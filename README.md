# provider-sync

CLI to keep the model providers of [OpenCode](https://opencode.ai), [Hermes Agent](https://github.com/NousResearch/hermes-agent) and [DeepSeek Harness](https://github.com/deepseek-ai/dsh) (`dsh`) in sync with the servers they point at: which models exist, how large their context window is, what they can accept as input — and to remove a provider or single models without the next sync bringing them back. For Hermes it also keeps the offline model catalog usable when a server is down.

It edits the config each tool already reads. Nothing is guessed silently: every write reports what changed, what was skipped and why.

> **AI agents:** [AGENTS.md](AGENTS.md) is the short version — how to inspect provider state, add providers and apply a sync from an agent or a skill that wraps this tool.

Zero dependencies · Node ≥ 18 (built-in `fetch`) · Linux, macOS, Windows.

## Install

```sh
git clone https://github.com/filonenkoa/provider-sync.git && cd provider-sync
npm link
```

`npm link` puts the symlink in `$(npm prefix -g)/bin`, which may not be on your `PATH`:

```sh
command -v provider-sync || echo 'export PATH="$(npm prefix -g)/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
provider-sync --version   # 1.3.2
```

Prefer no npm? Symlink it into a directory you already keep bins in:

```sh
mkdir -p ~/.local/bin && ln -s "$PWD/bin/provider-sync.js" ~/.local/bin/provider-sync
```

`command not found` after installing always means "not in PATH", not a broken install. On Fedora/RHEL use `~/.bash_profile`; on Windows, put the npm global prefix's directory on `PATH`. There is nothing to `npm install` — the tool has no dependencies.

Keep the checkout current with:

```sh
provider-sync update          # fetch + fast-forward; prints current and new version with dates
provider-sync update --dry-run
```

`update` uses the checkout it was installed from (a symlink is resolved to its real path), fast-forwards only, and refuses a dirty tree, a detached HEAD, a branch without an upstream or diverged history. A copy that is not a git clone cannot update itself.

## Quick start

```sh
provider-sync list            # what is configured, per harness (read-only)
provider-sync add 3090 http://10.0.0.5:64980/v1 --key <api-key>   # register a provider
provider-sync sync            # status check — writes nothing, this is the safe default
provider-sync sync --apply    # apply the drift it reported
```

`list` on a machine with all three harnesses:

```
opencode  ~/.config/opencode/opencode.jsonc
  3090                 26 models  http://100.64.0.10:64980/v1  key (config)
  local-lmstudio        2 models  http://localhost:1234/v1  no-key
keys      ~/.local/share/opencode/opencode.db  credentials live in OpenCode's database …
hermes  ~/.hermes/config.yaml (providers)
  MM box               26 models  http://100.64.0.10:64980/v1  key (borrowed from 3090)
dsh       ~/.dsh/settings.yaml (pre-0.2 document)
  ivan3090             26 models  http://100.64.0.10:64980/v1  key (stored)
  openrouter           14 models  -  key (stored)
  note: settings.yaml is the pre-0.2 document — dsh imports it into its profile at the next boot
```

`sync` reports drift per provider and stops there unless you pass `--apply`:

```
3090 (llamacpp, http://100.64.0.10:64980/v1): 27 on server, 26 in config
  + IY/Qwen3.8-27B-UD-Q6_K_M-262Kctx
  - IY/Qwen3.8-27B-stale (no longer on server)
  ~ ctx IY/Qwen3.8-27B-UD-Q4_K_M-262Kctx: 65536 -> 262144
alex4090: OFFLINE (timeout) — skipped
3 change(s) pending — re-run with --apply to write
```

Offline or auth-failing servers are reported and skipped; the rest of the run is unaffected.

## Commands

| Command | What it does |
| --- | --- |
| `list` | Providers per harness: id/name, model count, base URL, key status. Read-only. |
| `add <id> <baseURL>` | Register or update a provider in every **installed** harness. |
| `sync` | Report (or, with `--apply`, write) the drift between servers and config, then mesh providers and models missing from the other harnesses. |
| `remove <id> [--model M]…` | Remove a provider or single models from every harness; removed models are tombstoned so `sync` does not re-add them. Without `--apply` nothing is written. |
| `restore <id> [--model M]…` | Lift tombstones written by `remove`, so the next `sync --apply` re-adds the models the server still reports. |
| `migrate --target opencode` | Convert legacy `provider.<id>` entries into OpenCode 2.x's native `providers.<id>` shape. |
| `update` | Fetch and fast-forward the provider-sync checkout itself; prints the current and new version with dates. |
| `set-ctx <provider>` | Interactively re-ask the context window of models the server reports none for. Needs a TTY. |
| `help`, `--help`, `--version` | The full in-tool documentation / version. |

### `provider-sync list [--target all\|opencode\|hermes\|dsh] [--profile NAME]`

Per provider: id, model count, base URL and where its key comes from — for Hermes whether it is a literal, a `~/.hermes/.env` reference or one borrowed from an OpenCode provider pointing at the same server; for dsh whether it is the launch environment, the credential store or `~/.dsh/.env`. Entries in OpenCode's 2.x `providers` shape are marked `(2.x)`, and a provider with models hidden by `remove` tombstones says how many.

A harness that is not installed is reported as `not found — skipped` instead of failing, so Hermes-only, OpenCode-only and dsh-only machines all work. Notes tell you which surface dsh is reading and which Hermes surface is in use.

### `provider-sync add <id> <baseURL> [options]`

Registers or updates one provider everywhere. Upsert: models missing on the server are removed, new ones added, server-reported context and modalities applied, configured values kept when the server reports nothing. Re-running against a moved server re-points it instead of duplicating (entries are matched by base URL, then by id). Every managed model also gets a recent release date so OpenCode's desktop/web picker does not hide it as a 1970 model.

| Option | Effect |
| --- | --- |
| `--name N` | Display name (default: the existing one, else `<id>`). |
| `--key K` | API key. Stored per harness (see [Keys](#keys)). |
| `--key-env VAR` | Store a reference instead of the secret — `{env:VAR}` in OpenCode, `key_env:` in Hermes, `apiKeyEnv:` in dsh. In OpenCode and Hermes it replaces a literal key already written in the config; the old key is used only to probe while the named variable is unset here. Nothing secret is written. |
| `--username U --password P` | Unsloth UI login: provider-sync signs in and creates a persistent API key named after `<id>`. Both flags are required together, and only an Unsloth UI server accepts them; anything unused is reported. |
| `--model M` | Model written into the Hermes entry's `model:` field (default: the first the server reports). Pass it once — repeated `--model` is for `remove`/`restore`. |
| `--ctx N` | Context for models whose server reports none (`0` = write no limit). Without it, provider-sync asks in a terminal and shows a guess with `--dry-run`. |
| `--output N` | Max output tokens written into new limits (default `65536`). |
| `--target T` | `all` (default) \| `opencode` \| `hermes` \| `dsh` — only these are written. |
| `--profile NAME` | dsh profile whose patch is edited (default `web`). |
| `--no-hermes` | Shortcut for `--target opencode`. |
| `--dry-run` | Report the plan, create no API key, write nothing. |

A harness that is not installed is **skipped, not created**: a machine with no OpenCode traces grows no `~/.config/opencode`, and a machine without Hermes or dsh grows neither. An OpenCode that *is* installed but has no config file — a fresh 2.x install running on its built-in models — counts as installed, so `add` creates the config. `--target opencode` creates it even where OpenCode is absent; `--target dsh` writes a profile-agnostic `~/.dsh/settings.yaml` when there is no dsh home yet. The mesh phase of `sync` uses the same rule: when it brings a provider from another harness to an installed OpenCode that has no config, it creates one in the matching shape (native `providers` on 2.x, legacy `provider` on 1.x).

### `provider-sync sync [--apply] [--target …] [--provider ID] [--profile NAME]`

| Option | Effect |
| --- | --- |
| `--apply` | Write what was reported. Without it nothing is written. |
| `--target T` | Which harness(es) to check: `all` (default) \| `opencode` \| `hermes` \| `dsh`. |
| `--provider ID` | One OpenCode provider. An unknown or `disabled_providers` id is refused, not silently reported as "nothing to do". |
| `--profile NAME` | dsh profile to read (default `web`, else the only one there is). |
| `--ctx N`, `--output N` | As in `add` — context for models the server reports none for. |
| `--key K` | A key to use **for this run only** (e.g. one that lives in OpenCode's database and cannot be read). Never stored. |
| `--dry-run` | Report only. It wins over `--apply` on the same line. |

Release dates are backfilled when a managed model has none, and refreshed after 90 days. A date-only change is reported and written by `--apply` like any other drift.

After the server phase, `sync` runs the **mesh** described below: it adds providers and models that another harness already knows. It is reported without `--apply`, and `--provider ID` turns it off.

### `provider-sync set-ctx <provider> [--output N] [--key K] [--dry-run]`

Asks, per model whose server reports no context window: **Enter** = best known value (native trained window from server metadata when available, else a heuristic on the model id), **a number** = use it, **k** = keep the current value, **0** = write no limit. Models the server no longer lists are skipped.

### `provider-sync remove <id> [--model M]… [options]`

Removes a provider — or just the named models — from OpenCode (both entry shapes), both Hermes surfaces and dsh. Without `--apply` it only reports what it would remove. In Hermes, removal matches the provider's id/key/name first, then follows that server into the **other** surface, so a copy registered there under a different name does not survive; a pure base-URL match with several hits is ambiguous without `--force`.

A removed **model** is recorded as a tombstone in `~/.config/provider-sync/state.json` (the path honors `PS_STATE`). Every harness is server-authoritative, so without the tombstone the next `sync --apply` would simply add the model back. A removed **provider** drops its tombstones instead, so re-adding the provider later starts clean. `list` shows how many models a provider has hidden by tombstones.

When Hermes cannot be rewritten, nothing is claimed: a model in a flow-style entry (or another shape provider-sync will not edit) is reported as `skipped — <reason>` and is **not** tombstoned, because a tombstone would hide a model that is still visible in the file. A requested entry the parser cannot read is likewise skipped with its reason and a non-zero exit, never reported as `nothing to remove`. The state file itself is written atomically with a rotating backup and read back; a corrupt file produces a warning and is not overwritten by read-only commands.

| Option | Effect |
| --- | --- |
| `--model M` | Remove one model (repeatable). Without it the whole provider entry is removed. |
| `--apply` | Write the changes (default: report only). |
| `--force` | Remove even though a reference would dangle, or when a Hermes match is ambiguous. |
| `--keep-exclusions` | Keep the tombstones of a removed provider. |
| `--purge-credentials` | Also drop the provider's keys from `~/.dsh/.credentials.yaml` — only when no route in **any** dsh profile (or the settings/home-level document) still names the reference. OpenCode's own stores are never touched. `--dry-run` reports the keys it would drop. |
| `--target T` | `all` (default) \| `opencode` \| `hermes` \| `dsh`. |
| `--profile NAME` | dsh profile (default `web`, else the only one). |
| `--dry-run` | Report only; wins over `--apply`. |

A model referenced elsewhere — OpenCode's top-level `model`/`small_model`, Hermes' `model.provider`/`model.default` or a provider's `default_model` — makes `remove` refuse unless `--force` is given, so nothing is left dangling without an explicit decision. With `--force` the reference is left exactly as written and the run says it will point at a missing provider; it is never silently repointed to another model. dsh's managed `llm-pi-ai` providers block has no default-route field, so there is nothing there for provider-sync to check or rewrite. Removing an absent provider/model is idempotent: it reports `nothing to remove` and exits 0.

### `provider-sync restore <id> [--model M]… [--target T] [--dry-run]`

Lifts tombstones written by `remove`, so the next `sync --apply` re-adds the models the server still reports. Without `--model`, every tombstone of that provider is lifted. A tombstone matches either the provider id or its server URL, so a provider renamed after the removal is still found through its current endpoint. It writes only the state file — no harness config is touched.

### `provider-sync migrate --target opencode [--apply] [--dry-run]`

Converts legacy OpenCode 1.x `provider.<id>` entries into the native 2.x `providers.<id>` shape (`npm` → `package`, `options` → `settings`, `modalities` → `capabilities`, `tool_call` → `capabilities.tools`, `reasoning` → `capabilities.reasoning`, `release_date` → `releaseDate`). This is what makes the desktop/web picker honour the release dates provider-sync writes: OpenCode 2.x drops the legacy `release_date` when it migrates an entry at load.

The conversion is all-or-nothing per provider: a field with no native equivalent (a model-level `options`, `interleaved`, `status`, …) skips the whole entry with the reason, leaving the working legacy entry in place. A field neither shape defines — the `think` key some hand-edited configs carry, for example — is not something OpenCode ever reads: its v1 decoder ignores excess properties and its own migration drops them, so `migrate` drops it too and names the model it came from. A `providers.<id>` entry that already exists is never shadowed. Without `--apply` nothing is written; an applied write is atomic, backed up, schema-checked and read back, and the legacy entry is deleted only after the native one is on disk. Re-running is safe: it reports `nothing to migrate`.

### `provider-sync update [--dry-run]`

Updates the checkout provider-sync was installed from — no need to remember where it was cloned. The running script is resolved to its real path, so both `npm link` and a `~/.local/bin` symlink work. It runs `git fetch` and then a fast-forward merge of the current branch, printing both ends with dates:

```
current: 1.2.2 (2026-10-18) +13 commits (2026-11-19)
new:     1.3.0 (2026-11-25) (origin/main, 1 commit)

updated ~/code/provider-sync (origin/main, 1 commit)
```

The date comes from the release's `CHANGELOG.md` heading, then its `vX.Y.Z` tag, then its commit. `+N commits (date)` marks a checkout ahead of its version tag, so a release date is not mistaken for the date of the installed code. `--dry-run` fetches and reports the plan without moving the branch. `update` never touches a harness config or the tombstone state file.

It refuses — and changes nothing — when the copy is not a git checkout (for example installed from an archive), the working tree has uncommitted changes, HEAD is detached, the branch has no upstream, or local and upstream history have diverged. `--apply` is not needed and is rejected.

### Flags it refuses

A flag that parses but means nothing for the command it sits on is an error, not a silent no-op: `sync --no-hermes` (suggests `--target opencode`), `list --key`, `add --apply`, `set-ctx --target`. So are typos (`--targe=hermes`), a value on a boolean flag (`--apply=false`) and a wrong number of positional arguments. `--help`/`-h` and `--version`/`-v` work on any command.

Release notes: [CHANGELOG.md](CHANGELOG.md). The full reference lives in `provider-sync help`.

## Cross-harness mesh

Provider state is usually spread unevenly: a server registered in OpenCode only, a Hermes entry never added to dsh, a dsh route missing from OpenCode. The mesh phase of `sync` copies what one harness knows into the others, so the three agree without a second command.

- **Always inside `sync`.** The server phase runs first and stays authoritative for servers it can reach; the mesh runs after it. Without `--apply` the mesh only reports its plan (`mesh: 2 change(s) pending — re-run with --apply to write`).
- **Full grid.** OpenCode ↔ Hermes ↔ dsh in both directions. Sources are read from every installed harness; `--target` limits which harnesses are **written**. A harness used only as a source is not modified.
- **`--provider ID` disables mesh** — that run is a check of one OpenCode provider.
- **Adds and enriches only.** Mesh never removes a provider, a model or a key. Removal stays with the server phase and `remove`; tombstones written by `remove` are read and honoured, so a model the user deleted is not resurrected from another harness's cache.
- **Models:** for a reachable server, the live listing is the truth (a model the config has and the server dropped is not copied as an addition). When the server is unreachable, the union of the harnesses' cached models is used, minus tombstones. A reachable server reporting **zero** models is a skip, not a fallback to caches. Context, input modalities and release dates are merged per model, preferring dsh, then OpenCode, then Hermes; a context value that differs across harnesses is reported as a note when mesh merges it.
- **Keys:** a literal key or an environment reference (`{env:VAR}`, `key_env:`, `apiKeyEnv:`) is copied. Values that live in OpenCode's `auth.json` or database, in `~/.hermes/.env`, or in `~/.dsh/.credentials.yaml` are used **only to probe the server** and are never written to another harness; a provider added that way gets no key (or `dummy` where the protocol requires one). An existing key in the target is never overwritten.
- **Ids:** a new target entry takes the source provider's id when it is usable and not already taken by a different server, otherwise `host-port` with a numeric suffix (`127-0-0-1-8080`, then `-2`, …). Aliases — the same base URL under different ids — are one provider, not duplicates.
- **Protocols:** OpenCode and Hermes speak OpenAI-compatible only, so a dsh route using Anthropic or Gemini is skipped there with `skipped — non-OpenAI protocol`; dsh can receive any of its protocols but only when exactly one applies (ambiguity is a skip). An OpenCode package that does not map to a known protocol is skipped too.
- **Disabled state is respected:** an OpenCode provider listed in `disabled_providers` is never written (it stays a source), and a Hermes entry with `enabled: false` is not a source; a target entry that is disabled or flow-style is not rewritten or duplicated.

Example report:

```
mesh:
  opencode + hm (from hermes, 2 models, key copied)
  dsh ~ oc: +oc-2 (from opencode)
  hermes 127-0-0-1-8080: skipped — exists in a flow-style entry, cannot rewrite
```

Known limits: a flow-style Hermes entry can be read but not rewritten; the offline union can briefly show a model the server no longer serves (until the next reachable `sync`); and mesh never deletes, so a stale provider left behind by hand stays until `remove` is used.

## How it works

**Server detection.** Unsloth UI (root `/openapi.json` says so) → LM Studio (`/api/v0/models`; embedding models are skipped) → llama.cpp (`status.args` / `preset` / `architecture` in `/v1/models`) → any OpenAI-compatible server (`/v1/models`). For dsh routes the `api:` field decides the listing endpoint, as dsh itself does (see [DeepSeek Harness](#deepseek-harness-dsh)).

**Context window, first match wins:**

1. the server — llama.cpp preset `--ctx-size` (else the allocated `n_ctx`), LM Studio loaded (else max) context, Unsloth UI `context_length`;
2. `--ctx N` (`0` = no limit);
3. an interactive prompt in a terminal, with the best guess shown (Enter accepts it);
4. omitted with a note when writing non-interactively without `--ctx` — in report mode a guess is displayed instead, so you can see what `--apply` would do.

Configured values are never clobbered — re-ask them with `set-ctx`. Guesses are only ever hints: **Hermes and dsh receive server-reported context lengths only**, so their offline catalogs never contain a fabricated window.

**Modalities.** llama.cpp's `architecture.input_modalities` is ground truth and corrects wrong declarations; LM Studio reports VLM models as text+image; otherwise a heuristic on the model id (`qwen3.8*` → text+image+video, `qwen*`/`gemma*` → text+image, else text).

**New models in OpenCode** additionally get: attachment support when input is more than text, `tool_call` disabled for `*base*` model ids, `reasoning` enabled for thinking-style ids (`qwen3.5+`, `qwen4`, `muse-glimmer`, `*thinking*`), and a release date (`releaseDate` in the 2.x shape, `release_date` in the legacy one) so the desktop/web model picker's default visibility window does not hide them. Dates older than 90 days are refreshed.

## Keys

Each harness keeps credentials where its own tool keeps them; provider-sync never writes OpenCode's own stores, and never prints a stored secret.

| Harness | `add --key K` writes | Resolution order when probing |
| --- | --- | --- |
| OpenCode | the provider entry itself — `provider.<id>.options.apiKey` (1.x shape) or `providers.<id>.settings.apiKey` (2.x shape) — which OpenCode sends as the bearer token | entry value → `auth.json` (1.x) / database (2.x, presence only) → `--key K` for the run |
| Hermes | `api_key:` in the entry (or `key_env: VAR` with `--key-env`) | entry literal → `${VAR}` / `key_env` from `~/.hermes/.env` → the OpenCode key of a provider on the same server URL → `--key K` |
| dsh | `~/.dsh/.credentials.yaml` under the entry's reference — a new provider gets `<ID>_API_KEY`, dsh's own convention — mode `600`, because dsh refuses a store others can read | `apiKeyEnv` in the launch environment → that reference in the credential store → `~/.dsh/.env`; a route with **no** `apiKeyEnv` authenticates from its own record `llm-pi-ai/<route>` in the store (what a dsh sign-in writes), and provider-sync neither invents a reference over it nor prints it |

A keyless OpenAI-compatible dsh route gets the placeholder `dummy`, because such a request fails with `MISSING_CREDENTIAL` otherwise.

## Files touched

| File | What provider-sync does |
| --- | --- |
| `$OPENCODE_CONFIG`, else the first existing of `opencode.jsonc` / `opencode.json` / `config.json` in `$OPENCODE_CONFIG_DIR` or `~/.config/opencode` (override: `PS_CONFIG`) | provider entries: models, limits, modalities, and the API key. `jsonc` wins over `json`; `config.json` is a 1.x name that 2.x ignores (provider-sync says so when a 2.x database is present). Skipped if OpenCode is not installed. A symlinked config is written through to its target, and the link stays a link. |
| `~/.local/share/opencode/auth.json`, `~/.local/share/opencode/opencode.db` | OpenCode's own credential stores. **Read-only for provider-sync**: presence is reported, a value is never printed, nothing is ever written. |
| `~/.hermes/config.yaml` — the `providers:` mapping, or the legacy `custom_providers:` list when that is what the file carries (Hermes' config v12 migration moves the list into the mapping and deletes it; a file with neither gets `providers:`) | entries created/updated by `add`; their `models:` maps or lists (the offline fallback catalog) refreshed by `sync`. Surgical line edits — comments and every other field survive byte for byte. A symlinked config is written through to its target, and the link stays a link. Skipped if Hermes is not installed. |
| `~/.hermes/.env` | key source for Hermes providers. Read-only. |
| `~/.dsh/settings.yaml` (the dsh home is `$DSH_HOME`, tilde expanded, or `~/.dsh`) | the `llm-pi-ai` providers block of the pre-0.2 document. dsh imports this file into the active profile at its next boot and renames it `settings.yaml.imported`, so provider-sync writes here only while it exists (a re-created file is imported again). |
| `~/.dsh/profiles/<name>/cordis.patch.yml` | the live provider state: `config.providers` of the `- id: llm-pi-ai` patch item. Default profile `web`; `--profile NAME` picks another; with no profile yet, `add` falls back to `settings.yaml`. Only the providers subtree is regenerated. |
| `~/.dsh/.credentials.yaml` | dsh's credential store — written by `add --key`/`--key-env` (see [Keys](#keys)), mode `600`, values never printed. |
| `~/.config/provider-sync/state.json` (override: `PS_STATE`) | model tombstones written by `remove` and cleared by `restore`; keeps `sync`/`add` from re-adding deliberately removed models. Written atomically with a rotating backup and read back; a corrupt file is reported, never silently discarded. Never contains API keys. |

## Per-harness behaviour

### OpenCode

**A config file is optional.** OpenCode 2.x ships models built into the binary and runs without any `opencode.jsonc`; starting it does not create one. On such an install `list`, `sync` and `remove` print `no config file — OpenCode runs on its built-in models`, which is a statement about provider-sync's work, not about OpenCode being missing. `provider-sync add <id> <baseURL>` creates the config and puts the provider in it; `sync --target opencode` with no config still stops with `add a provider first`.

Each provider is kept in **exactly one entry shape** — the one its entry already uses. A config may carry both the legacy `provider.<id>` shape and the 2.x native `providers.<id>` shape; on 2.x a native entry *replaces* a legacy one wholesale, so a second, partial entry for the same id would shadow and break the real provider. provider-sync therefore updates a `providers.<id>` entry in place (`package` / `settings` / `models`) and leaves a legacy one legacy (2.x migrates it at load). A brand-new provider follows the file's dialect: 2.x shape only in a config that has `providers` and no `provider`, legacy everywhere else.

OpenCode 2.x's desktop/web picker hides models whose release date is more than about six months old; a model without one reaches the client as `time.released: 0`, which it normalizes to `1970-01-01` and hides. provider-sync therefore writes the date a model was last seen — `releaseDate` in the native shape, `release_date` in the legacy one — and refreshes it after 90 days. OpenCode 2.x drops the legacy `release_date` during its migration, so the desktop fix reaches a legacy entry only after `provider-sync migrate --target opencode --apply` converts it to the native shape (see [above](#provider-sync-migrate---target-opencode---apply---dry-run)).

After every write the config is checked against [OpenCode's own schema](https://opencode.ai/config.json) — unknown model keys, bad modalities and incomplete limits are reported; valid entries OpenCode knows about (`cost`, `variants`, `headers`, …) are not.

`disabled_providers` entries are skipped by `sync`.

### Hermes

**Both surfaces are managed.** Hermes config v12 keeps providers in the root `providers:` mapping; its migration moves the old `custom_providers:` list there and deletes it. provider-sync reads and writes whichever surface the file carries (a file carrying both is managed on both and says so), and a file with neither gets `providers:`. `add` matches by base URL across both surfaces, so re-running updates instead of duplicating.

**Canonical v12 fields are read as Hermes reads them.** `api:` is the endpoint, with `base_url:` and `url:` accepted as aliases; `default_model:` is the model field, with `model:` as the alias; `models:` may be a mapping or a list (`- id: model`); `enabled: false` disables an entry — it is listed as `disabled` and `sync`/`add` leave it alone. Fields provider-sync does not manage (`discover_models`, `free_only`, `capabilities`, `extra_body`, …) are kept exactly as written, and one entry with an unknown layout does not stop the rest of the section from being processed.

Only `context_length` is written per model — it is the only per-model field Hermes reads from config — and the file's own spelling and shape are preserved: a mapping stays a mapping, and a list stays a list (`- id: …` plus `context_length`). The top-level `model:` block is never touched.

**A stale `default_model:` is repointed.** When the server no longer lists the model an entry's `default_model:` (or legacy `model:`) names, `sync` reports `~ default_model <old> -> <new> (no longer on server)` and, with `--apply`, repoints it at the first model the server reports — otherwise the catalog is right and Hermes still asks for a model that cannot be served. A default the server still lists is kept even when it is not the first model; one hidden only by `remove` (still on the server) is never repointed, and a value naming several models is reported and left as written.

An entry written in **flow style** (`- {name: x, base_url: y}`, or a one-line entry in the mapping) is listed but never rewritten: the surgical edits work on indented lines and cannot patch inside braces, so `sync` and `add` skip it and say so. The same holds for a comment inside an entry and for other shapes provider-sync cannot rewrite without guessing — each is reported as `skipped — <reason>`. `remove --model` follows the same rule: it reports the flow-style entry as skipped and records no tombstone, because hiding a model that is still visible in the file would be a false success. `add` does not append into a `providers:` mapping that still contains an entry it could not parse — it might duplicate a provider it cannot see — so it uses the legacy list when that one is clean, and otherwise refuses with the reason.

### DeepSeek Harness (`dsh`)

**Where state lives.** The `llm-pi-ai` providers block of `~/.dsh/settings.yaml` while that file exists (the pre-0.2 document, which dsh imports at its next boot), otherwise the `config.providers` block of the `- id: llm-pi-ai` item in `~/.dsh/profiles/<profile>/cordis.patch.yml`. Only that subtree is regenerated — everything else in the file survives byte for byte.

**No default route.** The managed `llm-pi-ai` providers subtree has no default-route field. provider-sync never reads or rewrites dsh's default model/route selection, so a removal has no dsh default reference to check or dangle.

**Probing follows the wire protocol.** `api: openai-completions` / `openai-responses` list at `{baseURL}/models` with a bearer token (llama.cpp and LM Studio keep their richer listings: allocated context, input modalities); `api: anthropic-messages` lists at `{root}/v1/models` with `x-api-key` and an `anthropic-version` header; `api: google-generative-ai` uses Gemini's own `{base}/models` with `x-goog-api-key` (falling back to `?key=` when the header is refused), strips the `models/` prefix from ids and reads `inputTokenLimit` as the context window (embedding-only models are skipped). `add` detects an Anthropic- or Gemini-compatible endpoint when the OpenAI listing does not answer and writes the matching `api:` for that route — whenever the selected targets include dsh (`all`, the default, or `--target dsh`); a run narrowed to OpenCode/Hermes does not probe dsh-only protocols. A Gemini endpoint is registered only in dsh — OpenCode and Hermes speak OpenAI-compatible HTTP, so they report a skip reason instead of receiving an entry that would fail every request. A route naming a protocol this build cannot serve is reported, never probed.

**Context.** dsh's LLM layer defaults to a context window of 1,000,000 when a model entry does not pin one. provider-sync compares server-reported values against that effective default, so a model the server says is 1M is already in sync and no redundant `contextWindow` is written; server-reported context is still pinned when it differs.

**Models.** Model lists are server-authoritative: new models added, gone models removed, server-reported `contextWindow` pinned (compared against the effective value, so dsh's default of 1,000,000 counts as "unset"). Entries dsh owns — `api`, `displayName`, timeouts, `compat` — are left alone. A model the server reports as taking images gets `input: [text, image]`, because dsh's model schema has exactly those two request modalities and text-only is its default; modalities dsh cannot express are left out rather than written, since an out-of-schema input list would take that model out of every picker.

**Refusals** (reported as `skipped — <reason>`, nothing written): a providers block containing comments, anchors, aliases, tags (`!!js`), block scalars, flow mappings or tab indentation; an `insert:` list or a second `llm-pi-ai` item making the live one ambiguous; a home-level `~/.dsh/cordis.patch.yml` that also targets `llm-pi-ai` (it wins over the profile's); and a route that tunes its catalog with `modelOverrides` and lists no models — dsh rejects a `models` list beside `modelOverrides`, and that rejection takes the route out of every picker.

Every dsh write is re-read afterwards and compared provider-by-provider; a mismatch rolls the file back from its backup.

## What a write reports

```
written:
  opencode  ~/.config/opencode/opencode.jsonc  provider "3090" (26 models)
  keys      ~/.config/opencode/opencode.jsonc  api key for "3090" in … provider.3090.options.apiKey
  hermes    ~/.hermes/config.yaml  providers "MM box" updated (26 models, model: IY/Qwen…)
  dsh       ~/.dsh/profiles/web/cordis.patch.yml  provider "3090" updated (26 models, key ref _3090_API_KEY)
  dsh-keys  ~/.dsh/.credentials.yaml  key "_3090_API_KEY" stored
```

Every line says which file, what changed, and — when something was skipped — which of the two reasons it was (`not installed`, `not selected`, or the refusal itself). A silent skip is never the answer.

## Safety

- Every write — harness configs and the tombstone state file alike — is atomic (temp file + `fsync` + `rename`) and preceded by a `.bak-provider-sync-*` backup; the last 3 per file are kept. The state file is read back after writing, and a corrupt one produces a warning instead of being silently treated as empty.
- A config that is a symlink stays a symlink: the write follows the link chain (relative targets included) and updates the file it points at, so a config kept in a dotfiles repository actually changes. A symlink loop is refused rather than replaced.
- The Hermes config and the dsh configs are re-read after writing and rolled back from the backup if they no longer parse or say what was intended; the OpenCode config is validated against its schema.
- `migrate` deletes a legacy entry only after its native replacement is on disk and reads back correctly; on a mismatch the previous file content is restored.
- `remove` without `--apply` writes nothing. Removed models are recorded as tombstones in a separate state file, so a later sync cannot silently resurrect them; `restore` is the explicit way back.
- `~/.dsh/.credentials.yaml` is written owner-only (`600`) — dsh refuses to load a store others can read. `remove --purge-credentials` deletes a reference only when no route in any dsh profile (and no settings/home-level document) still uses it; if one of those files cannot be read, the credential is kept with a note.
- `update` only fast-forwards a clean git checkout. It never merges, rebases, or touches harness configs; a dirty tree, detached HEAD, missing upstream or diverged history is a refusal.
- Secrets are never printed; only where a key came from is.
- Writing commands (`add`, `sync --apply`, `set-ctx`, `remove --apply`, `migrate --apply`) take an exclusive lock in the system temp directory keyed by the config directory, so two runs cannot interleave. Read-only commands never take it.
- `--dry-run` never writes, in `add`, `sync`, `set-ctx`, `remove`, `migrate` and `update` alike, and wins over `--apply` on the same line.

## Exit codes

`0` on success. Non-zero, with an explanation on stderr, when something you asked for did not happen: `add` on a server that is unreachable or rejects the key, a flag that means nothing for the command, a config that cannot be parsed, a write that could not be verified, a refused layout, a `remove` that would leave a dangling reference without `--force`, a `migrate` target other than `opencode` (or no OpenCode config at all), an `update` that cannot fast-forward (not a git checkout, uncommitted changes, detached HEAD, no upstream, diverged history, unreachable origin), or a model entry OpenCode's schema rejects. A run that merely *reports* problems — a server down during `sync`, an offline entry — is still a successful run: nothing was asked of it, so it exits `0`.

## Known limits

- OpenAI-shaped probes: OpenCode and Hermes entries are always written as OpenAI-compatible providers, so an Anthropic-only or Gemini endpoint gets a working dsh route (`api: anthropic-messages` / `api: google-generative-ai`) but not a working OpenCode/Hermes one — those need the vendor's own provider package.
- dsh `maxTokens` is never written; dsh's default (32768) applies.
- Hermes offline catalogs carry context lengths only, because that is the only per-model field Hermes reads from configuration.
- Only llama.cpp, LM Studio, Unsloth UI, OpenAI-compatible servers, Anthropic Messages and Gemini listings are detected; anything else is registered by base URL and refreshed from `/v1/models`.
- `migrate` converts an entry only when every field has a native equivalent; a model-level `options`, `interleaved`, `status` or another legacy field with no native mapping leaves that provider legacy (reported with the reason). A field neither schema defines (`think`, for example) is dropped with a note, because OpenCode's v1 decoder ignores it and its own migration drops it. `id` becomes `modelID`, `attachment` adds `image` to `capabilities.input`, and `temperature`/`reasoning`/`tool_call` become `capabilities.*`.

## Troubleshooting

| Symptom | What it means |
| --- | --- |
| `command not found` after install | `PATH` does not contain `$(npm prefix -g)/bin`. |
| `no <file>` / `not found — skipped` | That harness is not installed here; the other targets still ran. |
| `no config file — OpenCode runs on its built-in models` | OpenCode is installed but has no `opencode.jsonc` (a fresh 2.x install needs none). There is nothing to sync; `provider-sync add <id> <baseURL>` creates the config. |
| `sync --apply` says `APPLIED` but the models do not change | On versions before 1.3.1 a symlinked config was replaced by a regular file, so the real target kept the old models. Update to 1.3.1 and re-run; `readlink ~/.hermes/config.yaml` shows whether the config is a link. |
| `OFFLINE (…) — skipped` | The server is unreachable. Nothing was written for it. |
| `AUTH 401 — …` | The key for that server is missing, unreadable or rejected. The message says which. |
| `skipped — <reason>` | provider-sync will not rewrite that shape; the reason names what it found. Fix it by hand — do not force it. |
| `VALIDATION ERRORS` after a write | The config OpenCode would read is invalid; the exit code is non-zero and the backup is kept. |
| `update` says `not a git checkout` | This copy was installed without a clone (archive, package); update it the way you installed it, or reinstall with `git clone … && npm link`. |
| `update` says `working tree has uncommitted changes` | Commit or stash your edits — update never overwrites local work. |
| `update` says `diverged` | The branch has both local and upstream commits; run `git pull --rebase` (or merge) yourself, then `provider-sync update`. |
| An edit you made disappears | A harness rewrote its own config after you edited it by hand. provider-sync never writes OpenCode's credential stores, and it handles both Hermes surfaces, so it can be re-applied on top. |

## Development

```sh
npm test        # 390 tests, no network access beyond localhost fixtures
```

Pure ESM, zero dependencies, tests run in-process and through the real CLI with a temporary `$HOME`. CI covers Node 18 and 22 on Linux, macOS and Windows.

## License

MIT