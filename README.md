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
provider-sync --version   # prints the installed version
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
opencode  ~/.config/opencode/opencode.jsonc (providers in this file only)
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

The server phase skips endpoints that are offline or reject authentication. The report identifies any subsequent mesh addition taken from a cached catalog.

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

Registers or updates one provider in the selected harnesses. Models missing from a complete server listing are removed, new ones added, and reported context and modalities applied. OpenCode uses the provider ID; Hermes and dsh also match an existing endpoint registered under a different name. Each managed OpenCode model gets a recent release date so the desktop/web picker does not hide it as a 1970 model.

When several OpenCode or dsh routes share a URL, `add` prefers the named route and its account's catalog. An ID alone does not authorize borrowing an OpenCode key for a new endpoint. To move a route with a provider API key, supply `--key` or `--key-env` for the new URL. For an OpenCode route with a credential `env` list, custom request headers, or model/variant API keys, use a new ID: replacing the provider key would leave those fields attached to the new endpoint. A refusal by an explicitly selected Hermes or dsh writer is reported and exits non-zero.

| Option | Effect |
| --- | --- |
| `--name N` | Display name (default: the existing one, else `<id>`). |
| `--key K` | API key. Stored per harness (see [Keys](#keys)). |
| `--key-env VAR` | Store a reference instead of the secret — `{env:VAR}` in OpenCode, `key_env:` in Hermes, `apiKeyEnv:` in dsh. In OpenCode and Hermes it replaces a literal key already written in the config; the old key is used only to probe while the named variable is unset here. Nothing secret is written. |
| `--username U --password P` | Unsloth UI login: provider-sync signs in and creates a persistent API key named after `<id>`. Both flags are required together, and only an Unsloth UI server accepts them; anything unused is reported. |
| `--model M` | Default model in the Hermes provider entry (`default_model:` or `model:`, never the top-level selection). Defaults to the first visible model. Pass it once — repeated `--model` is for `remove`/`restore`. |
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
| `--provider ID` | Check only this OpenCode provider, even with `--target all`. Hermes, dsh and mesh are not run. An unknown, disabled or URL-free provider cannot be explicitly synced. |
| `--profile NAME` | dsh profile to read (default `web`, else the only one there is). |
| `--ctx N`, `--output N` | As in `add` — context for models the server reports none for. |
| `--key K` | A key to use **for this run only** (e.g. one that lives in OpenCode's database and cannot be read). Never stored. |
| `--dry-run` | Report only. It wins over `--apply` on the same line. |

Release dates are backfilled when a managed model has none, and refreshed after 90 days. A date-only change is reported and written by `--apply` like any other drift.

After the server phase, `sync` runs the **mesh** described below: it adds providers and models that another harness already knows. It is reported without `--apply`, and `--provider ID` turns it off.

### `provider-sync set-ctx <provider> [--output N] [--key K] [--dry-run]`

Asks, per model whose server reports no context window: **Enter** = best known value (native trained window from server metadata when available, else a heuristic on the model id), **a number** = use it, **k** = keep the current value, **0** = write no limit. Models the server no longer lists are skipped.

### `provider-sync remove <id> [--model M]… [options]`

Removes a provider — or just the named models — from the selected harnesses. Without `--apply` it only reports what it would remove. An explicit provider name takes precedence in its own harness. The command follows its endpoint into the other harnesses and the other Hermes surface, including copies registered under different names. If a name refers to different endpoints, or there are several candidate routes in a harness with no direct name match, the command refuses before writing. Use `--target` with the local route name to narrow the removal, or `--force` to accept the matches.

A removed **model** is recorded as a tombstone in `~/.config/provider-sync/state.json` (the path honors `PS_STATE`). Every harness is server-authoritative, so without the tombstone the next `sync --apply` would simply add the model back. A removed **provider** drops its tombstones instead, so re-adding the provider later starts clean. `list` shows how many models a provider has hidden by tombstones.

When Hermes cannot be rewritten, nothing is claimed: a model in a flow-style entry (or another shape provider-sync will not edit) is reported as `skipped — <reason>` and is **not** tombstoned, because a tombstone would hide a model that is still visible in the file. A requested entry the parser cannot read is likewise skipped with its reason and a non-zero exit, never reported as `nothing to remove`. The state file itself is written atomically with a rotating backup and read back; a corrupt file produces a warning and is not overwritten by read-only commands.

| Option | Effect |
| --- | --- |
| `--model M` | Remove one model (repeatable). Omit the flag to remove the whole provider. An explicitly empty value is an error. |
| `--apply` | Write the changes (default: report only). |
| `--force` | Remove even though a reference would dangle, or when an endpoint match is ambiguous. |
| `--keep-exclusions` | Keep the tombstones of a removed provider. |
| `--purge-credentials` | Also drop the provider's keys from `~/.dsh/.credentials.yaml` — only when no route in **any** dsh profile (or the settings/home-level document) still names the reference. OpenCode's own stores are never touched. `--dry-run` reports the keys it would drop. |
| `--target T` | `all` (default) \| `opencode` \| `hermes` \| `dsh`. |
| `--profile NAME` | dsh profile (default `web`, else the only one). |
| `--dry-run` | Report only; wins over `--apply`. |

`remove` checks OpenCode's `model` and `small_model`, including model aliases. In Hermes it checks `model.provider`, `model.default`, per-provider defaults, and `fallback_providers` at the root or inside `model`. A fallback naming a specific provider and model protects that pair. If a reference would dangle, the command refuses before writing; `--force` leaves the reference in place and reports it. dsh's `llm-pi-ai` providers block has no default-route field. Removing an absent provider reports `nothing to remove`; explicitly removing a model from a known provider also records the exclusion when the model is absent from its cache.

### `provider-sync restore <id> [--model M]… [--target T] [--profile NAME] [--dry-run]`

Lifts tombstones written by `remove`, so the next `sync --apply` re-adds the models the server still reports. Pass a provider ID or its URL. The current endpoint can identify a route under a different name in another selected harness. `restore` uses the effective OpenCode entry and respects a home-level dsh patch that overrides the profile. It looks up recorded aliases only in the selected targets. Without `--model`, all matching exclusions are lifted. Only the state file is written, and only if an exclusion changes.

### `provider-sync migrate --target opencode [--apply] [--dry-run]`

Converts legacy OpenCode 1.x `provider.<id>` entries into the native 2.x `providers.<id>` shape (`npm` → `package`, `options` → `settings`, `modalities` → `capabilities`, `tool_call` → `capabilities.tools`, `reasoning` → `capabilities.reasoning`, `release_date` → `releaseDate`). This is what makes the desktop/web picker honour the release dates provider-sync writes: OpenCode 2.x drops the legacy `release_date` when it migrates an entry at load.

Migration preserves an inherited runtime, model aliases, the effective endpoint (`options.baseURL` before `api`), and supported headers, model options and variants. If a setting cannot be translated, the command reports why and leaves that provider in legacy form. A field neither model shape defines — the `think` key some hand-edited configs carry, for example — is dropped with a note. A `providers.<id>` entry that already exists is never shadowed. Without `--apply` nothing is written. The replacement is checked, written atomically with a backup, then read back; a mismatch restores the original file. Re-running reports `nothing to migrate` for entries already converted.

### `provider-sync update [--dry-run]`

Updates the checkout provider-sync was installed from — no need to remember where it was cloned. The running script is resolved to its real path, so both `npm link` and a `~/.local/bin` symlink work. It runs `git fetch` and then a fast-forward merge of the current branch, printing both ends with dates:

```
current: 1.2.2 (2026-10-18) +13 commits (2026-11-19)
new:     1.3.0 (2026-11-25) (origin/main, 1 commit)

updated ~/code/provider-sync (origin/main, 1 commit)
```

The date comes from the release's `CHANGELOG.md` heading, then its `vX.Y.Z` tag, then its commit. `+N commits (date)` marks a checkout ahead of its version tag, so a release date is not mistaken for the date of the installed code. `--dry-run` fetches and reports the plan without moving the branch. `update` never touches a harness config or the tombstone state file.

It refuses to move the branch when the copy is not a git checkout (for example installed from an archive), the working tree has uncommitted changes, HEAD is detached, the branch has no upstream, or local and upstream history have diverged. `--apply` is not needed and is rejected.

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
- **Keys:** a configured literal key or environment reference (`{env:VAR}`, `key_env:`, `apiKeyEnv:`) can be copied. Values read from `auth.json`, the environment, `~/.hermes/.env` or the dsh credential store are probe-only. OpenCode database lookups read IDs, not key values. When only a private credential is available, a new target gets no key (or `dummy` where required). An existing target key is kept.
- **Ids:** a new target entry takes the source id if it is free; on a collision it uses `host-port` with a numeric suffix if needed (e.g. `127-0-0-1-8080`, then `-2`). OpenCode overrides without a URL, known built-ins, and detected sign-ins reserve their IDs. An existing route matched by URL keeps its ID. On dsh, another route's sign-in or credential reference is also reserved.
- **Protocols:** OpenCode and Hermes speak OpenAI-compatible only, so a dsh route using Anthropic or Gemini is skipped there with `skipped — non-OpenAI protocol`; dsh can receive any of its protocols but only when exactly one applies (ambiguity is a skip). An OpenCode package that does not map to a known protocol is skipped too.
- **Disabled state is respected:** an OpenCode provider listed in `disabled_providers` is never written (it stays a source), and a Hermes entry with `enabled: false` is not a source; a target entry that is disabled or flow-style is not rewritten or duplicated.

Example report:

```
mesh:
  opencode + hm (from hermes, 2 models, key copied)
  dsh ~ oc: +oc-2 (from opencode)
  hermes 127-0-0-1-8080: skipped — exists in a flow-style entry, cannot rewrite
```

The offline union can briefly show a model that the server no longer serves. For OpenCode, mesh checks the local catalog and reserves known built-in IDs, including the locally discovered `ollama`, `lmstudio` and `vllm` runtimes. The optional read-only `sqlite3` lookup also finds provider IDs in the checkpointed 2.x catalog and account records. When these sources are unavailable or stale, new built-in IDs and sign-ins may be unknown.

## How it works

**Server detection.** Unsloth UI (root `/openapi.json` says so) → LM Studio (a model listing at `/api/v0/models`; embedding models are skipped) → llama.cpp (`status.args` / `preset` / `architecture` in `/v1/models`) → an OpenAI-compatible model listing. HTTP 200 by itself is not a catalog. Models are removed only from a recognized, complete listing; an error on a continuation page is not evidence that the remaining models disappeared. For dsh routes the `api:` field decides the endpoint (see [DeepSeek Harness](#deepseek-harness-dsh)).

**Context window, first match wins:**

1. the server — llama.cpp preset `--ctx-size` (else the allocated `n_ctx`), LM Studio loaded (else max) context, Unsloth UI `context_length`;
2. `--ctx N` (`0` = no limit);
3. an interactive prompt in a terminal, with the best guess shown (Enter accepts it);
4. omitted with a note when writing non-interactively without `--ctx` — in report mode a guess is displayed instead, so you can see what `--apply` would do.

When the server omits context, an existing configured limit is retained. `set-ctx` can change it explicitly in OpenCode. The server phase does not write heuristic context guesses to Hermes or dsh; mesh can also transfer a context already declared for the same model in another harness.

**Modalities.** llama.cpp's `architecture.input_modalities` is ground truth and corrects wrong declarations; LM Studio reports VLM models as text+image; otherwise a heuristic on the model id (`qwen3.8*` → text+image+video, `qwen*`/`gemma*` → text+image, else text).

**New models in OpenCode** additionally get: attachment support when input is more than text, `tool_call` disabled for `*base*` model ids, `reasoning` enabled for thinking-style ids (`qwen3.5+`, `qwen4`, `muse-glimmer`, `*thinking*`), and a release date (`releaseDate` in the 2.x shape, `release_date` in the legacy one) so the desktop/web model picker's default visibility window does not hide them. Dates older than 90 days are refreshed.

## Keys

`add` probes with the supplied `--key` or the value of `--key-env` when available; otherwise it looks for an existing credential for that endpoint. A value borrowed from a private store or resolved from an environment variable is never persisted as a literal. `--key-env` writes the reference; `--key` explicitly supplies a key to store.

| Harness | `add --key K` writes | Existing credential sources for probes |
| --- | --- | --- |
| OpenCode | the provider entry itself — `provider.<id>.options.apiKey` (1.x shape) or `providers.<id>.settings.apiKey` (2.x shape) — which OpenCode sends as the bearer token | entry value, then `auth.json` (1.x); the 2.x database reports presence only |
| Hermes | `api_key:` in the entry (or `key_env: VAR` with `--key-env`) | entry literal → `${VAR}` / `key_env` from `~/.hermes/.env` → the OpenCode key of a provider on the same server URL |
| dsh | `~/.dsh/.credentials.yaml` (mode `600`). New references start at `<ID>_API_KEY`; if reserved, `_2`, `_3`, … are tried. Rotating a shared key gives the edited route its own reference. | `apiKeyEnv` in the launch environment → that reference in the credential store → `~/.dsh/.env`; a route with **no** `apiKeyEnv` authenticates from its own record `llm-pi-ai/<route>` in the store (what a dsh sign-in writes). |

A keyless OpenAI-compatible dsh route gets the placeholder `dummy`, because such a request fails with `MISSING_CREDENTIAL` otherwise.

## Files touched

| File | What provider-sync does |
| --- | --- |
| `$OPENCODE_CONFIG`, else `opencode.jsonc`, then `opencode.json` in `$OPENCODE_CONFIG_DIR` or the global OpenCode config directory (override: `PS_CONFIG`) | Provider entries: models, limits, modalities and the API key. The 1.x fallback also checks `config.json`. A symlinked config is written through to its target. |
| `auth.json` and `opencode.db` in the OpenCode data directory (`$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`) | Read-only. An `auth.json` key can authenticate a probe for its configured endpoint. The 2.x database supplies provider IDs for collision checks and credential presence; its secret values are never selected. |
| `~/.hermes/config.yaml` — the `providers:` mapping, or the legacy `custom_providers:` list when that is what the file carries (Hermes' config v12 migration moves the list into the mapping and deletes it; a file with neither gets `providers:`) | entries created/updated by `add`; their `models:` maps or lists (the offline fallback catalog) refreshed by `sync`. Surgical line edits — comments and every other field survive byte for byte. A symlinked config is written through to its target, and the link stays a link. Skipped if Hermes is not installed. |
| `~/.hermes/.env` | key source for Hermes providers. Read-only. |
| `~/.dsh/settings.yaml` (the dsh home is `$DSH_HOME`, tilde expanded, or `~/.dsh`) | the `llm-pi-ai` providers block of the pre-0.2 document. dsh imports this file into the active profile at its next boot and renames it `settings.yaml.imported`, so provider-sync writes here only while it exists (a re-created file is imported again). |
| `~/.dsh/profiles/<name>/cordis.patch.yml` | the live provider state: `config.providers` of the `- id: llm-pi-ai` patch item. Default profile `web`; `--profile NAME` picks another; with no profile yet, `add` falls back to `settings.yaml`. Only the providers subtree is regenerated. |
| `~/.dsh/.credentials.yaml` | dsh's credential store — literal keys and the `dummy` placeholder are written owner-only (`600`); `--key-env` writes the reference in the route and stores no secret. |
| `~/.config/provider-sync/state.json` (override: `PS_STATE`) | model tombstones written by `remove` and cleared by `restore`; keeps `sync`/`add` from re-adding deliberately removed models. Written atomically with a rotating backup and read back; a corrupt file is reported, never silently discarded. Never contains API keys. |

## Per-harness behaviour

### OpenCode

**A config file is optional.** OpenCode can run on built-in models without an `opencode.jsonc`. `list` shows providers declared in the selected file only; it does not enumerate the built-in catalog or merge global, project and managed config files the way OpenCode does. `add` creates a config when needed. `sync --target opencode --apply` can also create one if another harness has a provider to import. With no source there is nothing to write.

Each provider is kept in **exactly one entry shape** — the one its entry already uses. A config may carry both the legacy `provider.<id>` shape and the 2.x native `providers.<id>` shape; on 2.x a native entry *replaces* a legacy one wholesale, so a second, partial entry for the same id would shadow and break the real provider. provider-sync therefore updates a `providers.<id>` entry in place (`package` / `settings` / `models`) and leaves a legacy one legacy (2.x migrates it at load). A brand-new provider follows the file's dialect: 2.x shape only in a config that has `providers` and no `provider`, legacy everywhere else.

For a **new file**, `add` and mesh choose native `providers` when the OpenCode config directory contains `cli.json` or `service.json`, or its state directory contains `service.json`. Without a 2.x marker they use the compatible legacy shape. Both versions use SQLite; an `opencode.db` alongside `auth.json` does not identify a 2.x installation.

OpenCode 2.x's desktop/web picker hides models whose release date is more than about six months old; a model without one reaches the client as `time.released: 0`, which it normalizes to `1970-01-01` and hides. provider-sync therefore writes the date a model was last seen — `releaseDate` in the native shape, `release_date` in the legacy one — and refreshes it after 90 days. OpenCode 2.x drops the legacy `release_date` during its migration, so the desktop fix reaches a legacy entry only after `provider-sync migrate --target opencode --apply` converts it to the native shape (see [above](#provider-sync-migrate---target-opencode---apply---dry-run)).

OpenCode provider model entries are checked locally before a write, including known model fields, modalities and limits. These checks cover what provider-sync manages; see [OpenCode's published schema](https://opencode.ai/config.json) for the full config format. A configured model alias retains its selectable name and settings when its upstream model is still served.

`disabled_providers` entries are skipped by `sync`.

### Hermes

**Both surfaces are managed.** Hermes config v12 keeps providers in the root `providers:` mapping; its migration moves the old `custom_providers:` list there and deletes it. provider-sync reads and writes whichever surface the file carries (a file carrying both is managed on both and says so), and a file with neither gets `providers:`. `add` matches by base URL across both surfaces, so re-running updates instead of duplicating.

**Canonical v12 fields are read as Hermes reads them.** The endpoint is the first nonempty value of `api:`, `url:`, `base_url:` in that order. `default_model:` is the model field, with `model:` as its alias. `models:` may be a mapping or a list (`- id: model`). A provider with `enabled: false` is listed as disabled; `sync` and `add` leave it alone. Fields provider-sync does not manage (`discover_models`, `free_only`, `capabilities`, `extra_body`, …) are preserved, and one entry with an unknown layout does not stop the rest of the section from being processed.

Only `context_length` is written per model — it is the only per-model field Hermes reads from config — and the file's own spelling and shape are preserved: a mapping stays a mapping, and a list stays a list (`- id: …` plus `context_length`). The top-level `model:` block is never touched.

**A stale `default_model:` is repointed.** When the server no longer lists the model an entry's `default_model:` (or legacy `model:`) names, `sync` reports the change and repoints it to the first visible model on `--apply`. Repairing only the default does not rewrite `models:`. If a listing supplies no context for a model, its configured `context_length` is retained. A default still served, including one hidden by `remove`, is kept; a value naming several models is reported and left as written.

In `custom_providers:`, a one-line entry such as `- {name: x, base_url: y}` is listed read-only. In the `providers:` mapping, a nonempty one-line entry is reported as an unsupported layout. `sync` and `add` skip entries they cannot safely edit, including catalogs with comments that a rewrite would discard. `remove --model` does not record an exclusion for a catalog it cannot change. `add` uses a clean legacy list if the mapping is only partly readable; if the same ID is unreadable or neither surface permits an append, it reports why.

### DeepSeek Harness (`dsh`)

**Where state lives.** The `llm-pi-ai` providers block of `~/.dsh/settings.yaml` while that file exists (the pre-0.2 document, which dsh imports at its next boot), otherwise the `config.providers` block of the `- id: llm-pi-ai` item in `~/.dsh/profiles/<profile>/cordis.patch.yml`. Only that subtree is regenerated — everything else in the file survives byte for byte.

**No default route.** The managed `llm-pi-ai` providers subtree has no default-route field. provider-sync never reads or rewrites dsh's default model/route selection, so a removal has no dsh default reference to check or dangle.

**Probing follows the wire protocol.** `api: openai-completions` / `openai-responses` list at `{baseURL}/models` with a bearer token (llama.cpp and LM Studio keep their richer listings). `anthropic-messages` lists at `{root}/v1/models` with `x-api-key` and `anthropic-version`; `google-generative-ai` lists at `{base}/models` with `x-goog-api-key` (or `?key=` when the header is refused). Both paginated protocols are read to the last page. Gemini ids lose their `models/` prefix; `inputTokenLimit` is their context window and embedding-only models are skipped. When the targets include dsh, `add` can detect Anthropic-only and Gemini-only endpoints and register them **only in dsh**. It reports why the OpenAI-compatible targets were skipped. A run narrowed to OpenCode or Hermes does not probe dsh-only protocols.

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

Each line identifies the file and what changed, or gives the skip reason (`not installed`, `not selected`, or the writer's refusal).

## Safety

- Each file is written atomically (temp file + `fsync` + `rename`); before replacing an existing file, provider-sync keeps a `.bak-provider-sync-*` backup (last 3 per file). The state file is read back after writing, and a corrupt one produces a warning instead of being silently treated as empty.
- A config that is a symlink stays a symlink: the write follows the link chain (relative targets included) and updates the file it points at, so a config kept in a dotfiles repository actually changes. A symlink loop is refused rather than replaced.
- The Hermes config and the dsh configs are re-read after writing and rolled back from the backup if they no longer parse or say what was intended; OpenCode provider entries are checked before writing.
- `migrate` stages the native replacement and legacy removal together; on a read-back mismatch the previous file content is restored.
- `remove` without `--apply` writes nothing. `remove --apply` records model exclusions in the state file. If a later write fails, it rolls back the files it touched, including credential-store permissions. An abrupt process or machine shutdown between files can still leave a partial removal; the backups are per file.
- `~/.dsh/.credentials.yaml` is written owner-only (`600`). `remove --purge-credentials` keeps sign-ins and key references still used by a route in any profile, by the settings/home-level document, or by a surviving sign-in record. If usage cannot be checked, it leaves the store intact and reports why.
- `update` only fast-forwards a clean git checkout. It never merges, rebases, or touches harness configs; a dirty tree, detached HEAD, missing upstream or diverged history is a refusal.
- Secrets are never printed; only where a key came from is.
- Writing commands (`add`, `sync --apply`, `set-ctx`, `remove --apply`, `restore`, `migrate --apply`) lock the config directory and the resolved harness and state paths. Two writers sharing a file, including `PS_STATE`, cannot run together even with different homes or temporary directories. Read-only commands take no lock.
- `--dry-run` writes no harness config, credential or tombstone and wins over `--apply` on the same line. `update --dry-run` does run `git fetch` (and updates Git's remote-tracking data); it does not move the checked-out branch.

## Exit codes

`0` on success. Non-zero, with an explanation on stderr, when something you asked for did not happen: `add` on a server that is unreachable or rejects the key, a flag that means nothing for the command, a config that cannot be parsed, a write that could not be verified, a refused layout, a `remove` that would leave a dangling reference without `--force`, a `migrate` target other than `opencode` (or no OpenCode config at all), an `update` that cannot fast-forward (not a git checkout, uncommitted changes, detached HEAD, no upstream, diverged history, unreachable origin), or a model entry OpenCode's schema rejects. A run that merely *reports* problems — a server down during `sync`, an offline entry — is still a successful run: nothing was asked of it, so it exits `0`.

## Known limits

- OpenCode and Hermes entries created by `add` use an OpenAI-compatible package. Endpoints that answer only Anthropic or Gemini listings are registered only in dsh.
- dsh `maxTokens` is never written; dsh's default (32768) applies.
- Hermes offline catalogs carry context lengths only, because that is the only per-model field Hermes reads from configuration.
- A server must expose a recognized model listing to be registered. A health check or an HTML response with status 200 is not sufficient.
- `migrate` leaves a provider in legacy form when a setting cannot be mapped, for example `interleaved` or a malformed variant. Supported model settings, variants and aliases are translated; unknown model fields such as `think` are dropped with a note.

## Troubleshooting

| Symptom | What it means |
| --- | --- |
| `command not found` after install | `PATH` does not contain `$(npm prefix -g)/bin`. |
| `no <file>` / `not found — skipped` | That harness is not installed here; the other targets still ran. |
| `no config file — OpenCode runs on its built-in models` | There are no file-declared providers to refresh. `add` can create the config, as can `sync --apply` when another harness has a provider to import. |
| `sync --apply` says `APPLIED` but the models do not change | On versions before 1.3.1 a symlinked config was replaced by a regular file, so the real target kept the old models. Update to 1.3.1 and re-run; `readlink ~/.hermes/config.yaml` shows whether the config is a link. |
| `OFFLINE (…) — skipped` | That server could not be queried. Its live catalog was not reconciled; mesh can still report additions based on cached models from another harness. |
| `AUTH 401 — …` | The key for that server is missing, unreadable or rejected. The message says which. |
| `skipped — <reason>` | provider-sync will not rewrite that shape; the reason names what it found. Fix it by hand — do not force it. |
| OpenCode validation error | Read the named provider, model and field. A change that introduces a validation error is refused before replacing the config. |
| `update` says `not a git checkout` | This copy was installed without a clone (archive, package); update it the way you installed it, or reinstall with `git clone … && npm link`. |
| `update` says `working tree has uncommitted changes` | Commit or stash your edits — update never overwrites local work. |
| `update` says `diverged` | The branch has both local and upstream commits; run `git pull --rebase` (or merge) yourself, then `provider-sync update`. |
| An edit you made disappears | A harness rewrote its own config after you edited it by hand. provider-sync never writes OpenCode's credential stores, and it handles both Hermes surfaces, so it can be re-applied on top. |

## Development

```sh
npm test        # uses temporary homes and local test servers
```

Pure ESM, zero dependencies, tests run in-process and through the real CLI with a temporary `$HOME`. CI covers Node 18 and 22 on Linux, macOS and Windows.

## License

MIT
