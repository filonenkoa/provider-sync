# Межharness-сетка (mesh) — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Научить `provider-sync sync` переносить провайдеров и модели между OpenCode, Hermes и dsh так, чтобы знание из любого harness появлялось в остальных.

**Architecture:** Сначала из `add` выносится общий writer OpenCode-провайдера. Затем появляется чистый модуль `lib/mesh.js`: группировка источников по нормализованному baseURL, слияние моделей, политика id, протоколов и план по цели. `bin/provider-sync.js` собирает источники из трёх harness, делает один probe на группу, планирует и пишет каждую выбранную цель существующими writer'ами (`upsertOpencodeProvider`, `hermesUpsert`, `dshUpsert`). Mesh работает после серверной фазы `sync`, только добавляет и обогащает, ничего не удаляет.

**Tech Stack:** Node.js >= 18, ESM, `node:test`, без внешних зависимостей.

**Spec:** `docs/superpowers/specs/2026-11-28-cross-harness-mesh-design.md`

## Global Constraints

- Каждый шаг начинается с падающего теста; полный `npm test` — после каждого task.
- Записи атомарные, с `.bak-provider-sync-*` backup и read-back проверкой.
- Симлинк конфига остаётся симлинком; запись идёт в его target.
- Верхнеуровневый `model:` Hermes никогда не читается и не переписывается.
- Значения из `auth.json`, БД OpenCode 2.x и хранилища dsh используются только для probe и никогда не копируются.
- Mesh только добавляет и обогащает; никогда не удаляет провайдеров, модели, ключи или поля и не пишет state.
- `--dry-run` всегда побеждает `--apply`; mesh не задаёт вопросов и не зависит от TTY.
- `--provider ID` отключает mesh; `--target` ограничивает запись, но не чтение источников.
- Код и комментарии — на английском; документация и план — на русском.
- Версия релиза: `1.4.0`.

## Review Focus

- Hermes-запись в flow-style на том же URL: mesh не должен создать вторую запись в `providers:`.
- Один сервер под разными id в разных harness: mesh не должен создать дубликат в третьем harness.
- Сервер offline + tombstones: union кэшей не должен воскресить удалённую модель.
- OpenCode `disabled_providers`: провайдер не добавляется в OpenCode, но остаётся источником для Hermes/dsh.
- dsh-провайдер с `anthropic-messages`/`google-generative-ai`: не должен попасть в OpenCode или Hermes.

---

### Task 1: Общий writer OpenCode-провайдера

**Files:**
- Modify: `bin/provider-sync.js` (рядом с `providerShape`/`storeConfigApiKey`; использовать в `cmdAdd`)
- Test: `test/opencode-upsert.test.js` (новый)

**Interfaces:**
- Produces: `upsertOpencodeProvider(cfg, { id, name, base, models, key = null }, { shape } = {}) -> { shape, entry }`
  - `models` — готовый объект `{ [modelId]: entry }`, не массив.
  - `key` — сырое значение: литерал или `{env:VAR}`; `null` — не трогать ключ.
  - `shape` — `"legacy"` | `"native"`; по умолчанию `providerShape(cfg, id).shape`.
  - Мутирует `cfg`, возвращает запись и её форму.
- Consumes: `providerShape`, `storeConfigApiKey`.

- [ ] **Step 1: Write the failing tests**

Создать `test/opencode-upsert.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { upsertOpencodeProvider } from "../bin/provider-sync.js";

test("legacy: writes options and preserves user fields", () => {
  const cfg = { provider: { mm: { name: "Old", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://old/v1", foo: "bar" }, models: {} } } };
  const r = upsertOpencodeProvider(cfg, {
    id: "mm", name: "MM", base: "http://new/v1",
    models: { m1: { name: "m1" } }, key: "K1",
  });
  assert.equal(r.shape, "legacy");
  assert.equal(r.entry, cfg.provider.mm);
  assert.equal(cfg.provider.mm.options.baseURL, "http://new/v1");
  assert.equal(cfg.provider.mm.options.foo, "bar");
  assert.equal(cfg.provider.mm.options.apiKey, "K1");
  assert.deepEqual(cfg.provider.mm.models, { m1: { name: "m1" } });
});

test("native: writes package/settings and preserves user fields", () => {
  const cfg = { providers: { mm: { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "http://old/v1", foo: "bar" }, models: {} } } };
  const r = upsertOpencodeProvider(cfg, {
    id: "mm", name: "MM", base: "http://new/v1", models: { m1: { name: "m1" } },
  });
  assert.equal(r.shape, "native");
  assert.equal(cfg.providers.mm.package, "@opencode/ai/providers/openai-compatible");
  assert.equal(cfg.providers.mm.settings.baseURL, "http://new/v1");
  assert.equal(cfg.providers.mm.settings.foo, "bar");
});

test("a new id follows the requested default shape", () => {
  const legacy = { provider: {} };
  upsertOpencodeProvider(legacy, { id: "n", name: "N", base: "http://h/v1", models: { m: {} } }, { shape: "native" });
  assert.ok(legacy.providers.n);
  assert.equal(legacy.provider.n, undefined);
});

test("an omitted key never replaces an existing one", () => {
  const cfg = { provider: { mm: { options: { apiKey: "OLD" }, models: {} } } };
  upsertOpencodeProvider(cfg, { id: "mm", name: "MM", base: "http://h/v1", models: {} });
  assert.equal(cfg.provider.mm.options.apiKey, "OLD");
});

test("an env reference is stored verbatim", () => {
  const cfg = { provider: {} };
  upsertOpencodeProvider(cfg, { id: "mm", name: "MM", base: "http://h/v1", models: {}, key: "{env:MM_KEY}" });
  assert.equal(cfg.provider.mm.options.apiKey, "{env:MM_KEY}");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/opencode-upsert.test.js`
Expected: FAIL — `upsertOpencodeProvider is not a function` / not exported.

- [ ] **Step 3: Extract the writer from `cmdAdd`**

В `bin/provider-sync.js` добавить функцию рядом с `providerShape`:

```js
export function upsertOpencodeProvider(cfg, { id, name, base, models, key = null }, { shape } = {}) {
  // ... uses providerShape(cfg, id).entry as oldProv, preserves its shape and fields;
  // new entry: name, package/npm, settings/options.baseURL, models; key via storeConfigApiKey
}
```

Правила тела:

- `const resolved = shape || providerShape(cfg, id).shape;`
- `const oldProv = providerShape(cfg, id).entry || {};`
- legacy: `{ ...oldProv, name: name || oldProv.name || id, npm: oldProv.npm || "@ai-sdk/openai-compatible", options: { ...(oldProv.options || {}), baseURL: base }, models }`
- native: `{ ...oldProv, name: name || oldProv.name || id, package: oldProv.package || "@opencode/ai/providers/openai-compatible", settings: { ...(oldProv.settings || {}), baseURL: base }, models }`
- **сначала** записать готовую запись в `cfg.provider[id]` или `cfg.providers[id]` по `resolved`;
- **потом** `if (key !== null) storeConfigApiKey(cfg, id, key);` — `storeConfigApiKey` определяет форму через `providerShape`, поэтому видит только что созданную запись, а не пустой конфиг;
- вернуть `{ shape: resolved, entry }` (entry — та же ссылка, что лежит в `cfg`).

В `cmdAdd` заменить ручную сборку `prov` (блок `const prov = shape === "native" ? ... : ...`) вызовом:

```js
const { shape: provShape, entry: prov } = upsertOpencodeProvider(
  cfg,
  { id, name: flags.name || oldProv.name || id, base, models: res.models, key: keyValue },
  { shape },
);
```

`provShape` использовать там, где раньше использовался `shape`; `prov` — где раньше использовался `prov`. Удалить отдельный `if (keyValue) storeConfigApiKey(cfg, id, keyValue)` в блоке записи: writer уже записал ключ.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/opencode-upsert.test.js`
Expected: PASS (5 tests).

- [ ] **Step 5: Run the existing regression suite**

Run: `node --test test/add-targets.test.js test/opencode-2x.test.js test/reconcile.test.js test/validate.test.js`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add bin/provider-sync.js test/opencode-upsert.test.js
git commit -m "refactor: extract the OpenCode provider writer"
```

---

### Task 2: Чистый каталог `lib/mesh.js`

**Files:**
- Create: `lib/mesh.js`
- Test: `test/mesh-catalog.test.js` (новый)

**Interfaces:**
- Produces:
  - `groupSources(sources) -> Group[]`
  - `chooseProtocol(group, target) -> { ok, api, why }`
  - `chooseProviderId(group, { existingId = null, taken = new Map() }) -> { id }`
  - `planTarget(group, { target, existing = null, probe = null, state, taken = new Map(), today = todayIso() }) -> Plan`
- Source:
  ```js
  { target, id, name, baseURL, api, pkg, models, key, enabled, writable, why }
  // models: [{ id, ctx, input, releaseDate }]
  // key: { kind: "literal" | "env" | "store" | "none", value?, ref? }
  ```
- Group:
  ```js
  { key, baseURL, displayName, sources, models, ctxNotes, key }
  // models: [{ id, ctx, input, releaseDate, from }]
  ```
- Plan:
  ```js
  { action: "create" | "update" | "key" | "none" | "skip",
    id, name, protocol,
    added: [Model], models: [Model], key, from, why, ctxNotes }
  ```
- `existing`: `{ id, models: [{ id, ctx, input }], hasKey }` или `null`.
- `probe`: `{ status: "ok" | "offline" | "auth" | "zero", models?: [Model] }` или `null`.
- Consumes: `normUrl` из `lib/hermes-yaml.js`, `isExcluded` из `lib/state.js`.

- [ ] **Step 1: Write the failing tests**

Создать `test/mesh-catalog.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { groupSources, chooseProtocol, chooseProviderId, planTarget } from "../lib/mesh.js";
import { emptyState, excludeModels } from "../lib/state.js";

const base = "http://127.0.0.1:8080/v1";
const src = (target, id, baseURL = base, models = [], extra = {}) => ({
  target, id, name: id, baseURL, api: "openai-completions", pkg: null,
  models, key: { kind: "none" }, enabled: true, writable: true, why: null, ...extra,
});
const m = (id, ctx = null) => ({ id, ctx, input: null, releaseDate: null });
```

Тесты (имена и главные assertions):

```js
test("groups aliases by normalized URL and names the group from OpenCode", () => {
  const g = groupSources([
    src("opencode", "oc", "http://LOCALHOST:8080/v1", [m("m1", 4096)]),
    src("hermes", "hm", "http://127.0.0.1:8080", [m("m1", 8192), m("m2", 2048)]),
  ]);
  assert.equal(g.length, 1);
  assert.equal(g[0].displayName, "oc");
  assert.deepEqual(g[0].models.map((x) => x.id), ["m1", "m2"]);
  assert.equal(g[0].models[0].ctx, 4096); // OpenCode beats Hermes
});

test("metadata priority is dsh > opencode > hermes and releaseDate is the newest OpenCode date", () => {
  const g = groupSources([
    src("hermes", "h", base, [{ id: "m1", ctx: 100, input: null, releaseDate: null }]),
    src("opencode", "o", base, [{ id: "m1", ctx: 200, input: ["text", "image"], releaseDate: "2026-01-01" }]),
    src("dsh", "d", base, [{ id: "m1", ctx: 300, input: null, releaseDate: null }]),
  ])[0];
  assert.equal(g.models[0].ctx, 300);
  assert.deepEqual(g.models[0].input, ["text", "image"]);
  assert.equal(g.models[0].releaseDate, "2026-01-01");
  assert.equal(g.ctxNotes.length, 1);
});

test("invalid, disabled and unusable sources are ignored", () => {
  const g = groupSources([
    src("opencode", "no-base", null),
    src("hermes", "off", base, [], { enabled: false }),
    src("dsh", "bad", "not a url"),
  ]);
  assert.equal(g.length, 0);
});

test("OpenCode/Hermes accept only an OpenAI-compatible protocol", () => {
  const anth = groupSources([src("dsh", "a", base, [], { api: "anthropic-messages" })])[0];
  assert.equal(chooseProtocol(anth, "opencode").ok, false);
  assert.equal(chooseProtocol(anth, "hermes").ok, false);
  assert.deepEqual(chooseProtocol(anth, "dsh"), { ok: true, api: "anthropic-messages", why: null });
  const mixed = groupSources([
    src("dsh", "a", base, [], { api: "anthropic-messages" }),
    src("hermes", "b", base, [], { api: "openai-completions" }),
  ])[0];
  assert.deepEqual(chooseProtocol(mixed, "dsh"), { ok: true, api: "anthropic-messages", why: null });
  const ambiguous = groupSources([
    src("dsh", "a", base, [], { api: "anthropic-messages" }),
    src("dsh", "b", base, [], { api: "google-generative-ai" }),
  ])[0];
  assert.equal(chooseProtocol(ambiguous, "dsh").why, "ambiguous protocol");
  const pkg = groupSources([src("opencode", "p", base, [], { pkg: "@ai-sdk/openai" })])[0];
  assert.equal(chooseProtocol(pkg, "dsh").why, "unknown OpenCode package");
  const nativePkg = groupSources([src("opencode", "n", base, [], { pkg: "@opencode/ai/providers/openai-compatible" })])[0];
  assert.deepEqual(chooseProtocol(nativePkg, "dsh"), { ok: true, api: "openai-completions", why: null });
  assert.equal(chooseProtocol(nativePkg, "hermes").ok, true);
});

test("provider id is sanitized, then falls back to host-port on collision", () => {
  const g = groupSources([src("hermes", "Local (127.0.0.1:61002)", "http://127.0.0.1:61002/v1")])[0];
  assert.equal(chooseProviderId(g, { taken: new Map() }).id, "Local-127.0.0.1-61002");
  assert.equal(chooseProviderId(g, { taken: new Map([["Local-127.0.0.1-61002", "http://other/v1"]]) }).id, "127-0-0-1-61002");
  assert.equal(chooseProviderId(g, {
    taken: new Map([["127-0-0-1-61002", "http://a/v1"], ["127-0-0-1-61002-2", "http://b/v1"]]),
  }).id, "127-0-0-1-61002-3");
  assert.equal(chooseProviderId(g, { existingId: "keep" }).id, "keep");
});

test("a live server is the truth for additions", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1", 1), m("m2", 2)])])[0];
  const p = planTarget(g, {
    target: "opencode",
    probe: { status: "ok", models: [m("m1", 1), m("m3", 3)] },
    state: emptyState(),
  });
  assert.equal(p.action, "create");
  assert.deepEqual(p.added.map((x) => x.id), ["m1", "m3"]);
  assert.equal(p.added[1].from, "server");
});

test("an offline server falls back to the union of caches, minus tombstones", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1"), m("m2")])])[0];
  const state = excludeModels(emptyState(), { target: "opencode", provider: "h", baseURL: base, models: ["m2"] });
  const p = planTarget(g, { target: "opencode", probe: { status: "offline" }, state });
  assert.deepEqual(p.added.map((x) => x.id), ["m1"]);
});

test("zero models from a live server is a skip, not a cache fallback", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1")])])[0];
  const p = planTarget(g, { target: "opencode", probe: { status: "zero" }, state: emptyState() });
  assert.equal(p.action, "skip");
  assert.equal(p.why, "server reports 0 models");
});

test("an existing target keeps its models and gets only the missing ones", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1", 1), m("m2", 2)])])[0];
  const p = planTarget(g, {
    target: "hermes",
    existing: { id: "h", models: [{ id: "m1", ctx: 10 }], hasKey: true },
    probe: { status: "ok", models: [m("m1", 1), m("m2", 2)] },
    state: emptyState(),
  });
  assert.equal(p.action, "update");
  assert.deepEqual(p.added.map((x) => x.id), ["m2"]);
  assert.deepEqual(p.models.map((x) => x.id), ["m1", "m2"]);
  assert.equal(p.models[0].ctx, 10); // existing value preserved
  assert.equal(p.key.kind, "none"); // hasKey true
});

test("a key-only enrichment is an update without new models", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1")], { key: { kind: "literal", value: "K" } })])[0];
  const p = planTarget(g, {
    target: "opencode",
    existing: { id: "h", models: [{ id: "m1", ctx: null }], hasKey: false },
    probe: { status: "ok", models: [m("m1")] },
    state: emptyState(),
  });
  assert.equal(p.action, "key");
  assert.deepEqual(p.key, { kind: "literal", value: "K" });
});

test("a provider with no known models is skipped", () => {
  const g = groupSources([src("hermes", "h", base, [])])[0];
  const p = planTarget(g, { target: "opencode", probe: { status: "offline" }, state: emptyState() });
  assert.equal(p.action, "skip");
  assert.equal(p.why, "no models known");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/mesh-catalog.test.js`
Expected: FAIL — cannot find module `../lib/mesh.js`.

- [ ] **Step 3: Implement `lib/mesh.js`**

Реализовать без fs и сети:

- `groupSources`: фильтровать `enabled !== false`, `why`, пустой/невалидный `baseURL` (`new URL` и протокол `http:`/`https:`); группировать по `normUrl`; `displayName` — первый непустой `name` в порядке OpenCode → Hermes → dsh, иначе host; `models` — объединение по id с приоритетом `ctx`/`input` dsh → OpenCode → Hermes и самым свежим `releaseDate` из OpenCode; `ctxNotes` — если у модели больше одного разного непустого `ctx`; `key` — первый литерал (OpenCode → Hermes → dsh), иначе первая env-ссылка, иначе store, иначе none.
- `chooseProtocol` — по правилам spec §7:
  - OpenCode/Hermes: `pkg` известен и не `@ai-sdk/openai-compatible`/`@opencode/ai/providers/openai-compatible` → `unknown OpenCode package`; все `api` (null = `openai-completions`) равны `openai-completions` → ok, иначе `non-OpenAI protocol` или `sources disagree on protocol`.
  - dsh: `pkg` неизвестен → `unknown OpenCode package`; нет не-OpenAI протоколов → `openai-completions`; ровно один не-OpenAI протокол → он (даже если рядом есть OpenAI-compatible источник); больше одного → `ambiguous protocol`.
  - `planTarget` пропускает `chooseProtocol` для цели OpenCode, если `existing` уже есть: запись не переводится, к ней только добавляются модели.
- `chooseProviderId`: `existingId` побеждает; иначе первый id/name в порядке OpenCode → Hermes → dsh; санитизация `[^A-Za-z0-9._-]` → `-`, схлопнуть `-`, срезать ведущие/хвостовые `-`/`.`; если пусто, не начинается с буквы/цифры или занято другим URL — `host-port` (`new URL`, host с `.`/`:` → `-`, явный порт через `-`), при коллизии `-2`, `-3`, …
- `planTarget`:
  - protocol через `chooseProtocol` (для OpenCode с `existing` — пропустить проверку); `!ok` → skip с `why`.
  - `probe.status === "zero"`: модели для добавления пусты; если `existing` нет — skip `server reports 0 models`; если есть — провайдер уже существует, поэтому это не skip, а `none`/`key` по общим правилам.
  - `probe.status === "ok"` → модели probe (с `from: "server"`); `offline`/`auth`/`null` → `group.models` (с их `from`).
  - отфильтровать tombstones через `isExcluded(state, { target, provider: id, baseURL, model })`; `id` вычислить до фильтра.
  - `added` — модели, которых нет в `existing.models`.
  - если `existing` и `added` пусто: при `!existing.hasKey` и `group.key.kind` literal/env → `action: "key"`; иначе `none`.
  - если `!existing` и `added` пусто → skip `no models known`.
  - `models` — existing (как есть) + added; `key` — `none`, если `existing.hasKey`, иначе group key literal/env (store → none).
  - вернуть `id`, `name`, `protocol`, `from` (первый источник добавленных моделей), `ctxNotes`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/mesh-catalog.test.js`
Expected: PASS (11 tests).

- [ ] **Step 5: Commit**

```bash
git add lib/mesh.js test/mesh-catalog.test.js
git commit -m "feat: add the pure mesh catalog"
```

---

### Task 3: Mesh-фаза и OpenCode как цель

**Files:**
- Modify: `bin/provider-sync.js` (`cmdSync`, новые функции коллекторов и `runMesh`)
- Test: `test/mesh.test.js` (новый)

**Interfaces:**
- Produces:
  - `opencodeMeshSources(cfg, auth) -> Source[]`
  - `hermesMeshSources(text, { cfg = {}, auth = {} }) -> Source[]`
  - `dshMeshSources(dshSt) -> Source[]`
  - `async function runMesh({ apply, target, auth, state, out }) -> { report: string[], written: string[], changes: number }`
- Consumes: `groupSources`, `planTarget`, `chooseProtocol`, `chooseProviderId` из `lib/mesh.js`; `upsertOpencodeProvider`; `probeCached`/`probeDshCached`; `fetchModels`; `derefKey`; `credentialFor`; `hermesKey`; `dshKeyOf`; `filterServerModels`; `emptyState`.

- [ ] **Step 1: Write the failing integration tests**

Создать `test/mesh.test.js` (каркас):

```js
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { runCliAsyncP, flat } from "./helpers.js";

let server, url, zeroServer, zeroUrl, modelRequests = 0;
const homes = [];
before(async () => {
  server = http.createServer((q, s) => {
    if (q.url === "/v1/models") {
      modelRequests++;
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [
        { id: "h-1", context_length: 8192 },
        { id: "h-2", context_length: 4096 },
      ] }));
    } else { s.statusCode = 404; s.end("{}"); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/v1`;
  zeroServer = http.createServer((q, s) => {
    s.setHeader("content-type", "application/json");
    s.end(JSON.stringify({ data: [] }));
  });
  await new Promise((r) => zeroServer.listen(0, "127.0.0.1", r));
  zeroUrl = `http://127.0.0.1:${zeroServer.address().port}/v1`;
});
after(() => { server.close(); zeroServer.close(); for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const homeWith = (files) => {
  const home = mkdtempSync(path.join(tmpdir(), "ps-mesh-"));
  homes.push(home);
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(home, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, content);
  }
  return home;
};
const sync = async (home, args = []) => flat(await runCliAsyncP(home, ["sync", ...args]));
const read = (home, rel) => readFileSync(path.join(home, rel), "utf8");

const OC_EMPTY = '{\n  "provider": {}\n}\n';
const hermesWith = (base) => `providers:
  hm:
    name: H
    api: ${base}
    api_key: K1
    default_model: h-1
    models:
      h-1:
        context_length: 8192
      h-2:
        context_length: 4096
`;
```

Тесты:

```js
test("a Hermes-only provider appears in OpenCode with its models and key", async () => {
  const home = homeWith({ ".hermes/config.yaml": hermesWith(url), ".config/opencode/opencode.jsonc": OC_EMPTY });
  const out = await sync(home, ["--apply", "--target", "opencode"]);
  assert.match(out, /mesh:/);
  assert.match(out, /opencode \+ hm \(from hermes, 2 models, key copied\)/);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.equal(cfg.provider.hm.options.baseURL, url);
  assert.equal(cfg.provider.hm.options.apiKey, "K1");
  assert.deepEqual(Object.keys(cfg.provider.hm.models).sort(), ["h-1", "h-2"]);
  assert.equal(cfg.provider.hm.models["h-1"].limit.output, 65536);
});

test("one probe serves every target in the same run", async () => {
  const home = homeWith({
    ".hermes/config.yaml": hermesWith(url),
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers: {}
`,
  });
  modelRequests = 0;
  await sync(home, ["--apply", "--target", "all"]);
  assert.equal(modelRequests, 1);
});

test("without --apply mesh reports pending changes and writes nothing", async () => {
  const home = homeWith({ ".hermes/config.yaml": hermesWith(url), ".config/opencode/opencode.jsonc": OC_EMPTY });
  const out = await sync(home, ["--target", "opencode"]);
  assert.match(out, /mesh: 1 change\(s\) pending — re-run with --apply to write/);
  assert.equal(read(home, ".config/opencode/opencode.jsonc"), OC_EMPTY);
});

test("an offline server falls back to the source cache", async () => {
  const home = homeWith({
    ".hermes/config.yaml": hermesWith("http://127.0.0.1:1/v1"),
    ".config/opencode/opencode.jsonc": OC_EMPTY,
  });
  const out = await sync(home, ["--apply", "--target", "opencode"]);
  assert.match(out, /cached; server offline/);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.deepEqual(Object.keys(cfg.provider.hm.models).sort(), ["h-1", "h-2"]);
});

test("--provider disables mesh", async () => {
  const home = homeWith({
    ".hermes/config.yaml": hermesWith(url),
    ".config/opencode/opencode.jsonc": JSON.stringify({ provider: { other: { name: "X", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:1/v1" }, models: {} } } }, null, 2),
  });
  const out = await sync(home, ["--apply", "--provider", "other"]);
  assert.match(out, /mesh: skipped — --provider/);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.equal(cfg.provider.hm, undefined);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/mesh.test.js`
Expected: FAIL — no `mesh:` block; `cfg.provider.hm` is undefined.

- [ ] **Step 3: Implement the collectors**

В `bin/provider-sync.js`:

- `opencodeMeshSources(cfg, auth)`:
  - для каждого `providerIds(cfg)`; `providerShape`; `base = entryBaseURL`;
  - `models` из `entry.models` (объект): `{ id, ctx: m.limit?.context ?? null, input: native ? m.capabilities?.input : m.modalities?.input, releaseDate: m.releaseDate ?? m.release_date ?? null }`;
  - `api` — `entry.api` или null; `pkg` — `entry.package ?? entry.npm ?? null`;
  - `key`: `configApiKey(cfg, id)`; env-ссылка → `{kind:"env", ref}`; литерал (кроме `dummy`) → `{kind:"literal", value}`; иначе `credentialFor(id, auth, cfg)`; `c.key` → `{kind:"store", value}`; `stored`/`unknown` → `{kind:"store"}`; иначе `none`;
  - `enabled: true`, `writable: true`.
- `hermesMeshSources(text, { cfg, auth })`:
  - `hermesDocs(text).entries`, пропускать `e.enabled === false`, `!e.base_url`;
  - `models` из `e.models` (`{id, ctx}`);
  - `api` — `e.api`; `pkg: null`; `writable: !e.flow`;
  - `key`: `e.key_env` → env; `e.api_key` `${VAR}` → env; `e.api_key` литерал кроме `dummy` → literal; иначе `hermesKey(e, cfg, auth)`: `key` → store, иначе none.
- `dshMeshSources(st)`:
  - `dshProvidersOf(st)`; пропускать не-объекты и `!baseURL`;
  - `models` из `p.models` (`{id, ctx: contextWindow ?? null, input}`), `api` из `p.api ?? "openai-completions"`, `pkg: null`;
  - `key`: `p.apiKeyEnv` → env; иначе `dshKeyOf(p, pid)`: `key` → store, `grant`/`opaque`/`stored` → store без value, иначе none.

- [ ] **Step 4: Implement `runMesh` for the OpenCode target**

`runMesh`:

1. `const selected = target === "all" ? ["opencode", "hermes", "dsh"] : [target];`
2. Прочитать источники из всех установленных harness:
   - OpenCode: `existsSync(CFG) ? loadCfg() : {}`;
   - Hermes: `existsSync(HERMES_CFG) ? readFileSync(HERMES_CFG, "utf8") : null`;
   - dsh: `existsSync(DSH_HOME) ? dshState() : null` (только если `kind !== "empty"`, без `error` и без `dshHomeOverride()`: home-level patch перекрывает профиль, и читать перекрытые записи как источник нельзя).
3. `const groups = groupSources([...])`.
4. Для каждой цели определить `existing` и `taken`; для OpenCode — `cfg` (перечитать), `taken` по `providerIds`/`entryBaseURL`, `existing` — первый провайдер с `normUrl(baseURL) === group.key`, `models` из его `entry.models`, `hasKey` — `credentialFor`: `state === "value"` и `key !== "dummy"` (реальный литерал), либо `state === "stored"` (ключ в БД OpenCode); `unresolved` и `dummy` — это не рабочий ключ.
5. Probe только для групп, которых не хватает хотя бы одной выбранной цели и чей протокол допустим:
   - ключ: `literal.value`, иначе `derefKey('{env:REF}')` для env, иначе `store.value`, иначе `flags.key` (одноразовый ключ `sync --key`, только для probe и никогда не записывается), иначе null;
   - OpenAI-протокол → `probeCached(baseURL, key)` + `fetchModels`;
   - иначе → `probeDshCached(baseURL, api, key)` + `fetchModels`;
   - из списка убрать `m.skip` (embedding-only), остальные привести к `{ id, ctx, input, releaseDate: null }`;
   - `offline`/`auth` — сохранить статус; исключение fetch → `offline` с сообщением; 0 моделей после фильтра → `zero`.
6. `planTarget` для каждой пары группа×цель.
7. При `apply` писать OpenCode: собрать все планы `action !== "none" && action !== "skip"` в один `cfg`, для каждого плана `models = { ...existingModels }` + `upsertEntry(null, {id,ctx,input}, {out, shape, today})` для `added`; вызвать `upsertOpencodeProvider` с `key` (raw `value` или `{env:REF}`), `saveCfg`, `reportValidate`; `fresh` — если конфига не было и OpenCode установлен.
8. Отчёт (`runMesh` возвращает `{ summary, report, written }`, где `summary` — одна строка статуса, `report` — строки по провайдерам):
   - без `apply` и есть изменения: `summary = "N change(s) pending — re-run with --apply to write"`, `report` — что именно изменилось бы;
   - нет изменений: `summary = "in sync"`;
   - `--provider`: `summary = "skipped — --provider"`;
   - иначе `report` — строки `opencode + id (from hermes, N models, key copied|key reference copied|key not copied)` / `~ id: +model (from …)` / `skipped — why`.
   - `changes` считает планы с `action` `create`/`update`/`key`, а не модели: создание провайдера с двумя моделями — это `1 change`.
9. `written:` строка для OpenCode: `  opencode  <cfg>  N provider(s), M model(s)`.

В `cmdSync` после блоков серверной фазы (перед `if (written.length)`) вызвать:

```js
const mesh = await runMesh({ apply, target, auth, state, out: numFlag(flags.output, 1) ?? 65536 });
if (mesh.summary) console.log(`mesh: ${mesh.summary}`);
if (mesh.report.length) {
  console.log("mesh:");
  for (const l of mesh.report) console.log("  " + l);
}
written.push(...mesh.written);
```

При `summary` и непустом `report` (dry-run) сначала печатается `mesh: <summary>`, затем блок `mesh:` со строками — тесты проверяют обе формы.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `node --test test/mesh.test.js`
Expected: PASS (5 tests).

- [ ] **Step 6: Commit**

```bash
git add bin/provider-sync.js test/mesh.test.js
git commit -m "feat: mesh Hermes providers into OpenCode during sync"
```

---

### Task 4: Цели Hermes и dsh

**Files:**
- Modify: `bin/provider-sync.js` (`runMesh`: ветки Hermes и dsh)
- Test: `test/mesh.test.js` (дополнить)

**Interfaces:**
- Consumes: `hermesUpsert({ name, base, key, keyName, model, models, dryRun })`; `dshUpsert({ id, name, base, api, keyRaw, models, create })`.
- Produces: ветки `runMesh` для `target === "hermes"` и `target === "dsh"`.

- [ ] **Step 1: Write the failing tests**

Добавить в `test/mesh.test.js`. Сначала — второй fixture-сервер, который отдаёт модели `oc-1`/`oc-2`: он нужен, потому что при живом сервере истина серверная, и тесты про перенос OpenCode-моделей должны видеть те же id, что и сервер.

```js
let ocServer, ocUrl;
before(async () => {
  ocServer = http.createServer((q, s) => {
    if (q.url === "/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [
        { id: "oc-1", context_length: 4096 },
        { id: "oc-2", context_length: 2048 },
      ] }));
    } else { s.statusCode = 404; s.end("{}"); }
  });
  await new Promise((r) => ocServer.listen(0, "127.0.0.1", r));
  ocUrl = `http://127.0.0.1:${ocServer.address().port}/v1`;
});
```

`after` дополнить `ocServer?.close();`.

```js
const OC_WITH = (base = ocUrl, key = "K1") => JSON.stringify({
  provider: {
    oc: {
      name: "OC", npm: "@ai-sdk/openai-compatible",
      options: { baseURL: base, apiKey: key },
      models: {
        "oc-1": { name: "oc-1", limit: { context: 4096, output: 1024 } },
        "oc-2": { name: "oc-2", limit: { context: 2048, output: 1024 } },
      },
    },
  },
}, null, 2);

const syncEnv = async (home, args, env) => flat(await runCliAsyncP(home, ["sync", ...args], env));

test("an OpenCode-only provider appears in Hermes with its models and key", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_WITH(), ".hermes/config.yaml": "custom_providers:\n" });
  const out = await sync(home, ["--apply", "--target", "hermes"]);
  assert.match(out, /hermes \+ oc \(from opencode, 2 models, key copied\)/);
  const y = read(home, ".hermes/config.yaml");
  assert.match(y, /- name: oc/);
  assert.match(y, /base_url: .*127\.0\.0\.1/);
  assert.match(y, /api_key: K1/);
  assert.match(y, /oc-1/);
  assert.match(y, /oc-2/);
});

test("an existing Hermes entry gets only the missing models and keeps its fields and key", async () => {
  // offline: the server phase cannot reconcile the entry, so this exercises the
  // mesh union (server-phase reconcile is covered by its own tests)
  const offline = "http://127.0.0.1:1/v1";
  const hermes = `providers:
  oc:
    name: Existing
    api: ${offline}
    api_key: OLD
    default_model: oc-1
    models:
      oc-1:
        context_length: 4096
    discover_models: false
`;
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_WITH(offline), ".hermes/config.yaml": hermes });
  await sync(home, ["--apply", "--target", "hermes"]);
  const y = read(home, ".hermes/config.yaml");
  assert.match(y, /oc-1/);
  assert.match(y, /oc-2/);
  assert.match(y, /api_key: OLD/);
  assert.match(y, /default_model: oc-1/);
  assert.match(y, /discover_models: false/);
});

test("--profile selects the dsh profile mesh writes", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_WITH(),
    ".dsh/profiles/alt/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers: {}
`,
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers: {}
`,
  });
  await sync(home, ["--apply", "--target", "dsh", "--profile", "alt"]);
  assert.match(read(home, ".dsh/profiles/alt/cordis.patch.yml"), /oc/);
  assert.doesNotMatch(read(home, ".dsh/profiles/web/cordis.patch.yml"), /oc/);
});

test("an OpenCode-only provider appears in dsh with a reference, not a secret", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_WITH(ocUrl, "{env:OC_KEY}"),
    ".dsh/profiles/web/cordis.patch.yml": `# patch
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      keep:
        api: openai-completions
        baseURL: http://127.0.0.1:1/v1
        models:
          - id: keep-1
`,
  });
  const out = await syncEnv(home, ["--apply", "--target", "dsh"], { OC_KEY: "" });
  assert.match(out, /dsh \+ oc \(from opencode, 2 models, key reference copied\)/);
  const y = read(home, ".dsh/profiles/web/cordis.patch.yml");
  assert.match(y, /apiKeyEnv: OC_KEY/);
  assert.doesNotMatch(y, /OC_KEY:/); // no literal in the file
});

test("a dsh-only provider appears in OpenCode", async () => {
  const offline = "http://127.0.0.1:1/v1";
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      dp:
        api: openai-completions
        baseURL: ${offline}
        apiKeyEnv: DP_KEY
        models:
          - id: d-1
            contextWindow: 8192
`,
  });
  const out = await syncEnv(home, ["--apply", "--target", "opencode"], { DP_KEY: "K9" });
  assert.match(out, /cached; server offline/);
  assert.match(out, /opencode \+ dp \(from dsh, 1 model, key reference copied\)/);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.equal(cfg.provider.dp.options.apiKey, "{env:DP_KEY}");
  assert.equal(cfg.provider.dp.models["d-1"].limit.context, 8192);
});

test("an existing target key is never overwritten", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_WITH(ocUrl, "OLD"),
    ".hermes/config.yaml": hermesWith(ocUrl).replace("api_key: K1", "api_key: NEW"),
  });
  await sync(home, ["--apply", "--target", "opencode"]);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.equal(cfg.provider.oc.options.apiKey, "OLD");
});
```

Удалить старую строку `const syncEnv = ...` ниже, если она осталась от предыдущей версии плана.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/mesh.test.js`
Expected: FAIL — no `hermes +`/`dsh +` lines; dsh patch unchanged.

- [ ] **Step 3: Implement the Hermes branch**

- `existing` для Hermes: все `hermesDocs(text).entries` с тем же `normUrl`; если все `enabled === false` → план skip `target entry is disabled`; если все `flow` → skip `exists in a flow-style entry, cannot rewrite`.
- `existing.models` — объединение моделей всех writable-копий; `existing.hasKey` — у каждой копии есть рабочий ключ: литерал не `dummy` или resolvable `key_env` (`hermesKey` вернул `key`). Unset-ссылка и `dummy` — не рабочий ключ.
- `keyName = hermesProviderKey(plan.id)`.
- Для `create`/`update`/`key`:
  ```js
  hermesUpsert({
    name: plan.name, base: group.baseURL, key: rawKey(plan.key),
    keyName,
    // a new entry needs a default; an existing one keeps the user's default_model
    model: plan.action === "create" ? plan.models[0]?.id || null : null,
    models: plan.models.map((m) => ({ id: m.id, ctx: m.ctx ?? null })),
    dryRun: !apply,
  })
  ```
  `rawKey` — `{env:REF}` для env, `value` для literal, `null` для none. При `plan.key.kind === "none"` `hermesUpsert` не трогает существующий `api_key`/`key_env`; у новой записи он напишет `api_key: dummy`, как `add` для сервера без ключа.
- `written:` — `  hermes  <path>  N provider(s), M model(s)`.

- [ ] **Step 4: Implement the dsh branch**

- `st = dshState()`; если `kind === "empty"`, `error` или `dshHomeOverride()` → цель не установлена/пропущена (файл не трогается).
- `existing` — по `normUrl(baseURL)` среди `dshProvidersOf(st)`; `models` из `p.models`; `hasKey` — `dshKeyOf(p, pid)` даёт `key`/`stored`/`env`/`envfile`, но не `none`/`unset` и не literal `dummy`.
- `dshUpsert({ id: plan.id, name: plan.name, base: group.baseURL, api: plan.protocol, keyRaw: rawKey(plan.key), models: plan.models.map((m) => ({ id: m.id, ctx: m.ctx ?? null, input: m.input })), create: false })`.
- `dshUpsert` сам сохраняет `api`/`displayName` существующей записи и объединяет модели; mesh передаёт union, поэтому существующие модели не удаляются.
- На `skipped`/`refused` — строка `skipped — why`, файл не трогается.
- `written:` — `  dsh  <file>  N provider(s), M model(s)`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `node --test test/mesh.test.js`
Expected: PASS (11 tests).

- [ ] **Step 6: Commit**

```bash
git add bin/provider-sync.js test/mesh.test.js
git commit -m "feat: mesh providers into Hermes and dsh"
```

---

### Task 5: Политика: tombstones, disabled, flow, протоколы, ноль моделей

**Files:**
- Modify: `bin/provider-sync.js` (`runMesh`, `cmdSync` при необходимости)
- Test: `test/mesh.test.js` (дополнить)

**Interfaces:**
- Consumes: `filterServerModels`/`isExcluded`, `credentialFor`, `opencodeMeshSources`, `hermesMeshSources`, `dshMeshSources`.
- Produces: skip-причины, совпадающие со spec §7 и §11.

- [ ] **Step 1: Write the failing tests**

Сначала расширить fixture `test/mesh.test.js`: добавить `authServer`/`authUrl` и закрыть его в `after`:

```js
let authServer, authUrl;
before(async () => {
  authServer = http.createServer((q, s) => {
    if (q.headers.authorization === "Bearer SECRET") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [{ id: "a-1", context_length: 4096 }] }));
    } else { s.statusCode = 401; s.end("{}"); }
  });
  await new Promise((r) => authServer.listen(0, "127.0.0.1", r));
  authUrl = `http://127.0.0.1:${authServer.address().port}/v1`;
});
```

`after` дополнить `authServer?.close();`.

Добавить:

```js
test("a live server with zero models does not create a provider", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".hermes/config.yaml": hermesWith(zeroUrl),
  });
  const out = await sync(home, ["--apply", "--target", "opencode"]);
  assert.match(out, /skipped — server reports 0 models/);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.equal(cfg.provider.hm, undefined);
});

test("a disabled Hermes entry is not a source", async () => {
  const y = hermesWith(url).replace("    name: H", "    name: H\n    enabled: false");
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_EMPTY, ".hermes/config.yaml": y });
  await sync(home, ["--apply", "--target", "opencode"]);
  assert.equal(JSON.parse(read(home, ".config/opencode/opencode.jsonc")).provider.hm, undefined);
});

test("a non-OpenAI dsh provider is skipped for OpenCode and Hermes", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".hermes/config.yaml": "custom_providers:\n",
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      anth:
        api: anthropic-messages
        baseURL: ${url}
        models:
          - id: claude-local
`,
  });
  // two runs: --target names exactly one harness, so the same source is checked
  // against each OpenCode-compatible target in turn
  const outOc = await sync(home, ["--apply", "--target", "opencode"]);
  assert.match(outOc, /non-OpenAI protocol/);
  assert.equal(JSON.parse(read(home, ".config/opencode/opencode.jsonc")).provider.anth, undefined);
  const outH = await sync(home, ["--apply", "--target", "hermes"]);
  assert.match(outH, /non-OpenAI protocol/);
  assert.doesNotMatch(read(home, ".hermes/config.yaml"), /anth/);
});

test("a flow-style Hermes entry is not duplicated by mesh", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_WITH(url),
    ".hermes/config.yaml": `custom_providers:\n  - {name: oc, base_url: ${url}, api_key: K1, models: {}}\n`,
  });
  const out = await sync(home, ["--apply", "--target", "hermes"]);
  assert.match(out, /exists in a flow-style entry, cannot rewrite/);
  assert.equal((read(home, ".hermes/config.yaml").match(/- \{name: oc/g) || []).length, 1);
});

test("OpenCode disabled_providers skips the target but keeps the source", async () => {
  const cfg = { provider: {}, disabled_providers: ["hm"] };
  const home = homeWith({
    ".config/opencode/opencode.jsonc": JSON.stringify(cfg, null, 2),
    ".hermes/config.yaml": hermesWith(url),
  });
  const out = await sync(home, ["--apply", "--target", "opencode"]);
  assert.match(out, /disabled in OpenCode/);
  assert.equal(JSON.parse(read(home, ".config/opencode/opencode.jsonc")).provider.hm, undefined);
});

test("a tombstoned model is not resurrected from a cache", async () => {
  const state = {
    version: 1,
    excluded: [{ target: "opencode", provider: "hm", baseURL: url, models: ["h-2"] }],
  };
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".hermes/config.yaml": hermesWith("http://127.0.0.1:1/v1"),
    ".config/provider-sync/state.json": JSON.stringify(state, null, 2),
  });
  await sync(home, ["--apply", "--target", "opencode"]);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.deepEqual(Object.keys(cfg.provider.hm.models), ["h-1"]);
});

test("a model without ctx is written without a limit and never prompts", async () => {
  const hermes = `providers:
  hm:
    api: http://127.0.0.1:1/v1
    models:
      h-1: {}
`;
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_EMPTY, ".hermes/config.yaml": hermes });
  const out = await sync(home, ["--apply", "--target", "opencode"]);
  assert.match(out, /mesh:/);
  const m = JSON.parse(read(home, ".config/opencode/opencode.jsonc")).provider.hm.models["h-1"];
  assert.equal(m.limit, undefined);
});

test("an auth.json value is used for the probe but never copied", async () => {
  const auth = { auth: { key: "SECRET" } };
  const home = homeWith({
    ".config/opencode/opencode.jsonc": JSON.stringify({
      provider: { auth: { name: "A", npm: "@ai-sdk/openai-compatible", options: { baseURL: authUrl }, models: {} } },
    }, null, 2),
    ".local/share/opencode/auth.json": JSON.stringify(auth, null, 2),
    ".hermes/config.yaml": "custom_providers:\n",
  });
  const out = await sync(home, ["--apply", "--target", "hermes"]);
  assert.match(out, /key not copied/);
  const y = read(home, ".hermes/config.yaml");
  assert.doesNotMatch(y, /SECRET/);
  assert.match(y, /api_key: dummy/);
});

test("a dsh credential-store value is never copied", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".dsh/.credentials.yaml": `version: 1
refs: {}
records:
  llm-pi-ai/dp:
    kind: api-key
    key: "SECRET"
`,
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      dp:
        api: openai-completions
        baseURL: ${url}
        models:
          - id: d-1
`,
  });
  const out = await sync(home, ["--apply", "--target", "opencode"]);
  assert.match(out, /key not copied/);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.equal(cfg.provider.dp.options.apiKey, undefined);
  assert.doesNotMatch(read(home, ".config/opencode/opencode.jsonc"), /SECRET/);
});

test("a dsh refusal is reported and the file is untouched", async () => {
  const patch = `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      # a comment provider-sync will not drop
      dp:
        api: openai-completions
        baseURL: ${url}
        models:
          - id: d-1
`;
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_WITH(url), ".dsh/profiles/web/cordis.patch.yml": patch });
  const out = await sync(home, ["--apply", "--target", "dsh"]);
  assert.match(out, /skipped —/);
  assert.equal(read(home, ".dsh/profiles/web/cordis.patch.yml"), patch);
});

test("the same server under two ids becomes one provider, not a duplicate", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_WITH(url),
    ".hermes/config.yaml": hermesWith(url),
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers: {}
`,
  });
  await sync(home, ["--apply", "--target", "dsh"]);
  const st = read(home, ".dsh/profiles/web/cordis.patch.yml");
  const providers = (st.match(/^ {6}\w[^:]*:$/gm) || []).filter((l) => !/providers:/.test(l));
  assert.equal(providers.length, 1);
  assert.match(st, /baseURL: .*127\.0\.0\.1/);
});

test("a disabled target entry is not rewritten or duplicated", async () => {
  const hermes = `providers:
  oc:
    name: Existing
    api: ${url}
    enabled: false
    models: {}
`;
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_WITH(url), ".hermes/config.yaml": hermes });
  const out = await sync(home, ["--apply", "--target", "hermes"]);
  assert.match(out, /target entry is disabled/);
  const y = read(home, ".hermes/config.yaml");
  assert.equal((y.match(/^ {2}oc:$/gm) || []).length, 1);
  assert.match(y, /enabled: false/);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/mesh.test.js`
Expected: FAIL — zero-model provider created, disabled source copied, flow duplicate, tombstone resurrected, `disabled_providers` ignored.

- [ ] **Step 3: Enforce the policy in `runMesh`**

- `probe.status === "zero"` → `planTarget` уже даёт skip; убедиться, что `runMesh` не заменяет его кэшем.
- `enabled: false` Hermes → коллектор не отдаёт запись.
- `chooseProtocol` → skip для OpenCode/Hermes (`non-OpenAI protocol`, `sources disagree on protocol`, `unknown OpenCode package`).
- Flow-цель Hermes → `hermesUpsert` вернёт `flow`; не пытаться писать в `providers:` и не создавать вторую запись.
- `disabled_providers` OpenCode: при планировании цели OpenCode пропускать id/URL из `cfg.disabled_providers` (`disabled in OpenCode`); из источников OpenCode не удалять.
- Tombstones: `planTarget` фильтрует `added`; существующие модели не трогаются.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/mesh.test.js`
Expected: PASS (23 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/provider-sync.js test/mesh.test.js
git commit -m "feat: apply mesh policy for tombstones, disabled providers and protocols"
```

---

### Task 6: `--target`, `--dry-run`, id, идемпотентность, симлинк, 2.x

**Files:**
- Modify: `bin/provider-sync.js` (`cmdSync`, `runMesh`)
- Test: `test/mesh.test.js` (дополнить)

**Interfaces:**
- Consumes: `chooseProviderId`; `opencodeInstalled`; `atomicWrite`.
- Produces: поведение spec §3, §8, §9.1.

- [ ] **Step 1: Write the failing tests**

Добавить:

```js
test("--target limits writes but not source reads", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      dp:
        api: openai-completions
        baseURL: ${url}
        models:
          - id: d-1
`,
  });
  await sync(home, ["--apply", "--target", "opencode"]);
  assert.ok(JSON.parse(read(home, ".config/opencode/opencode.jsonc")).provider.dp);
  // the dsh file is unchanged: it was a source, not a target
  assert.doesNotMatch(read(home, ".dsh/profiles/web/cordis.patch.yml"), /opencode/);
});

test("--dry-run wins over --apply and writes nothing", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_EMPTY, ".hermes/config.yaml": hermesWith(url) });
  const before = read(home, ".config/opencode/opencode.jsonc");
  await sync(home, ["--apply", "--dry-run", "--target", "opencode"]);
  assert.equal(read(home, ".config/opencode/opencode.jsonc"), before);
});

test("a colliding source id falls back to host-port", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": JSON.stringify({ provider: { hm: { name: "Other", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:1/v1" }, models: {} } } }, null, 2),
    ".hermes/config.yaml": hermesWith(url),
  });
  await sync(home, ["--apply", "--target", "opencode"]);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  const ids = Object.keys(cfg.provider).filter((id) => id !== "hm");
  assert.equal(ids.length, 1);
  assert.match(ids[0], /^127-0-0-1-\d+$/);
});

test("a second apply is idempotent", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_EMPTY, ".hermes/config.yaml": hermesWith(url) });
  await sync(home, ["--apply", "--target", "opencode"]);
  const out = await sync(home, ["--apply", "--target", "opencode"]);
  assert.match(out, /mesh: in sync/);
});

test("a symlinked OpenCode config stays a symlink", async () => {
  const home = homeWith({
    "dotfiles/opencode.jsonc": OC_EMPTY,
    ".hermes/config.yaml": hermesWith(url),
  });
  mkdirSync(path.join(home, ".config/opencode"), { recursive: true });
  const { symlinkSync } = await import("node:fs");
  symlinkSync(path.join(home, "dotfiles/opencode.jsonc"), path.join(home, ".config/opencode/opencode.jsonc"));
  await sync(home, ["--apply", "--target", "opencode"]);
  const st = (await import("node:fs")).lstatSync(path.join(home, ".config/opencode/opencode.jsonc"));
  assert.equal(st.isSymbolicLink(), true);
  assert.match(read(home, "dotfiles/opencode.jsonc"), /"hm"/);
});

test("an installed 2.x OpenCode with no config gets a native one", async () => {
  const home = homeWith({
    ".local/share/opencode/opencode.db": "",
    ".hermes/config.yaml": hermesWith(url),
  });
  const out = await syncEnv(home, ["--apply", "--target", "opencode"], { XDG_DATA_HOME: path.join(home, ".local/share") });
  assert.match(out, /new config file/);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.ok(cfg.providers.hm);
  assert.equal(cfg.provider, undefined);
  assert.match(JSON.stringify(cfg.providers.hm.models["h-1"]), /releaseDate/);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/mesh.test.js`
Expected: FAIL — `--target opencode` no longer dies for a fresh 2.x config; collision id; idempotency; symlink/2.x assertions.

- [ ] **Step 3: Implement**

- `cmdSync`: заменить
  ```js
  if (!haveOc && (target === "opencode" || flags.provider)) die(...)
  ```
  на:
  ```js
  if (!haveOc && flags.provider) die(...);
  if (!haveOc && target === "opencode" && !opencodeInstalled()) die(...);
  ```
  Серверная фаза при `!haveOc` уже вызывает `opencodeAbsent`; mesh создаёт конфиг.
- `runMesh` для OpenCode:
  - `const wantOc = target === "opencode" || opencodeInstalled();` — при `--target all` на машине без следов OpenCode цель пропускается (`skipped — opencode not installed`), а явный `--target opencode` создаёт файл даже там, как `add`;
  - `fresh = !existsSync(CFG)`; `cfg = fresh ? {} : loadCfg()`;
  - `shape = fresh ? (authInDb ? "native" : "legacy") : providerShape(cfg, id).shape`;
  - после записи печатать `created <CFG>` и `new config file` в отчёте.
- `chooseProviderId` уже реализован; `taken` в `runMesh` строить по всем id цели (включая disabled).
- `--dry-run`: `apply = false` (уже в `cmdSync`); mesh не вызывает writer'ы, только план.
- Симлинк: запись через `saveCfg` → `atomicWrite` (уже сохраняет ссылку).
- `releaseDate`: для нового OpenCode-модели передавать `today: releaseFresh(m.releaseDate, todayIso()) ? m.releaseDate : todayIso()`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/mesh.test.js`
Expected: PASS (29 tests).

- [ ] **Step 5: Run the OpenCode regression tests**

Run: `node --test test/opencode-2x.test.js test/opencode-fresh.test.js test/add-targets.test.js`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add bin/provider-sync.js test/mesh.test.js
git commit -m "feat: complete mesh targets, ids and dry-run behavior"
```

---

### Task 7: Документация, help и релиз 1.4.0

**Files:**
- Modify: `README.md`, `AGENTS.md`, `CHANGELOG.md`, `package.json`, `bin/provider-sync.js` (HELP)
- Test: `test/cli-invoke.test.js` (если проверяет help/version)

**Interfaces:**
- Consumes: всё поведение mesh из Task 3–6.
- Produces: документация и версия `1.4.0`.

- [ ] **Step 1: Update `README.md`**

- В таблицу команд добавить к `sync`: `sync` также добивает недостающих провайдеров/модели из других harness.
- Новый раздел **Cross-harness mesh**:
  - mesh всегда внутри `sync`; без `--apply` — только отчёт;
  - полная сетка OpenCode ↔ Hermes ↔ dsh; `--target` ограничивает запись;
  - `--provider` отключает mesh;
  - ключи: литералы и env-ссылки копируются, значения из `auth.json`/БД/хранилища dsh — нет;
  - модели: живой сервер — истина, offline — union кэшей; ничего не удаляется;
  - id: id источника, иначе `host-port`;
  - протоколы: OpenCode/Hermes только OpenAI-compatible;
  - ограничения: flow-style Hermes, union может временно вернуть удалённое, межharness-удаления нет;
  - пример отчёта `mesh:`.
- В разделе `add`/`sync` упомянуть, что установленный OpenCode без конфига может получить конфиг от mesh.
- Обновить число тестов на фактическое после `npm test`.

- [ ] **Step 2: Update `AGENTS.md`**

- Golden rule 2: mesh — часть `sync --apply`; без `--apply` только отчёт; ничего не удаляет.
- Environment facts: механика mesh (каталог по baseURL, probe, ключи, протоколы, id, `--provider`, `--target`).
- Decision table: строка «провайдер есть только в одном harness» → `provider-sync sync --apply` (mesh добьёт остальные); `--target` для одной цели.
- Не утверждать, что mesh копирует секреты из хранилищ.

- [ ] **Step 3: Update `bin/provider-sync.js` HELP**

В описании `sync` добавить абзац:

```
After the server phase, sync also meshes the harnesses: a provider or model
known to any of OpenCode, Hermes and dsh is added to the others. Without
--apply it is only reported. --provider disables mesh; --target limits which
harnesses are written. Secrets from auth.json, the OpenCode database and the
dsh credential store are never copied.
```

- [ ] **Step 4: Version and changelog**

- `package.json`: `"version": "1.4.0"`.
- `CHANGELOG.md`: секция `## 1.4.0 — 2026-11-30`:
  - Added cross-harness mesh in `sync`;
  - keys literal/env refs only;
  - server truth / offline union;
  - id and protocol rules;
  - limitations.

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: all tests pass, 0 skipped; записать фактическое число.

- [ ] **Step 6: Commit**

```bash
git add README.md AGENTS.md CHANGELOG.md package.json bin/provider-sync.js
git commit -m "docs: document cross-harness mesh and release 1.4.0"
```

---

## Execution notes

- После Task 2 можно запускать `node --test test/mesh-catalog.test.js` без сети.
- После Task 3 mesh уже работает для OpenCode; Hermes/dsh-цели добавляются в Task 4.
- Если существующий тест падает из-за новой mesh-строки, сначала понять, ожидаемое ли это поведение; обновлять assertion осознанно, не подгоняя код под зелёный.
- Любая запись в реальные конфиги на машине пользователя — только после явного одобрения; этот план проверяется на временных home и локальном HTTP-сервере.
