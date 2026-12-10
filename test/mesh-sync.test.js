import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { parseDshSettings, parseDshStore, writeDshSettings } from "../lib/dsh-yaml.js";
import { parseHermesConfig } from "../lib/hermes-yaml.js";
import { runCliAsyncP } from "./helpers.js";

const OC = ".config/opencode/opencode.jsonc";
const HERMES = ".hermes/config.yaml";
const DSH = ".dsh/settings.yaml";
const STORE = ".dsh/.credentials.yaml";
const OFFLINE = "http://127.0.0.1:1/v1";
const nativeEmpty = JSON.stringify({ providers: {} });
const dsh = (providers) => writeDshSettings("", providers).text;
const hermes = (providers) => "providers:\n" + Object.entries(providers).map(([id, p]) =>
  `  ${id}:\n    api: ${p.baseURL}\n` + (p.key ? `    api_key: ${p.key}\n` : "") +
  "    models:\n" + (p.models || ["cached"]).map((m) => `      ${m}: {}\n`).join("")
).join("");

function fixture(t, files) {
  const home = mkdtempSync(path.join(tmpdir(), "ps-mesh-sync-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [rel, contents] of Object.entries(files)) {
    const file = path.join(home, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  const read = (rel) => readFileSync(path.join(home, rel), "utf8");
  return {
    home,
    read,
    config: () => JSON.parse(read(OC)),
    routes: () => parseDshSettings(read(DSH)).providers,
    sync: (target, ...args) => runCliAsyncP(home, ["sync", "--target", target, ...args], {
      XDG_DATA_HOME: path.join(home, ".local/share"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      OPENCODE_MODELS_PATH: "",
      PS_MESH_KEY: "",
    }),
  };
}

// Only this loopback fixture answers requests; unknown paths deliberately fail
// so that using a guessed endpoint cannot satisfy an assertion on membership.
async function endpoint(t, listing) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    const body = listing(request);
    response.writeHead(typeof body === "number" ? body : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(typeof body === "number" ? {} : { data: body }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { root: `http://127.0.0.1:${server.address().port}`, requests };
}

test("mesh preserves URL-free OpenCode overrides in both dialects", async (t) => {
  const native = { settings: { apiKey: "{env:CLOUD_KEY}" }, models: { cloud: { name: "Keep" } } };
  const legacy = { options: { headers: { "X-Tenant": "private" } } };
  const f = fixture(t, {
    [OC]: JSON.stringify({ providers: { openai: native }, provider: { privatecloud: legacy } }),
    [HERMES]: hermes({ openai: { baseURL: OFFLINE }, privatecloud: { baseURL: OFFLINE + "/other" } }),
  });
  await f.sync("opencode", "--apply");
  const config = f.config();
  assert.deepEqual(config.providers.openai, native);
  assert.deepEqual(config.provider.privatecloud, legacy);
  assert.deepEqual(Object.keys(config.provider).sort(), ["127-0-0-1-1", "127-0-0-1-1-2", "privatecloud"]);
});

test("a fresh OpenCode config never assigns a local URL to an implicit catalog or signed-in provider", async (t) => {
  const ids = [
    "opencode", "opencode-go", "openai", "anthropic", "openrouter", "groq", "ollama", "lmstudio", "vllm",
    "claude-agent", "litellm", "cloud-from-cache", "signed-in",
  ];
  const sources = Object.fromEntries(ids.map((id) => [id, { baseURL: `http://127.0.0.1:1/${id}/v1` }]));
  const f = fixture(t, {
    [HERMES]: hermes(sources),
    ".local/share/opencode/auth.json": JSON.stringify({ "signed-in": { type: "oauth" } }),
    "cache/opencode/models.json": JSON.stringify({ "cloud-from-cache": { id: "cloud-from-cache", models: {} } }),
  });
  await f.sync("opencode", "--apply");
  const { provider } = f.config();
  assert.deepEqual(Object.keys(provider).filter((id) => ids.includes(id)), []);
  assert.deepEqual(Object.values(provider).map((p) => p.options.baseURL).sort(), Object.values(sources).map((p) => p.baseURL).sort());
  assert.match(await f.sync("opencode"), /mesh: in sync/);
});

test("the first mesh import reserves catalog and signed-in OpenCode 2.x IDs without changing the database", {
  skip: spawnSync("sqlite3", ["-version"], { stdio: "ignore" }).status !== 0,
}, async (t) => {
  const f = fixture(t, {
    [HERMES]: hermes({ "new-catalog-cloud": { baseURL: OFFLINE }, "signed-in": { baseURL: OFFLINE + "/other" } }),
    ".config/opencode/cli.json": "{}",
  });
  const dir = path.join(f.home, ".local/share/opencode");
  mkdirSync(dir, { recursive: true });
  const db = path.join(dir, "opencode.db");
  const seed = path.join(f.home, "catalog-fixture.sqlite");
  // OpenCode 2.x stores the serialized models.dev response in kv.value.body.
  execFileSync("sqlite3", ["-init", devNull, seed], { input: `
    PRAGMA journal_mode=WAL;
    CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE credential(id TEXT PRIMARY KEY, integration_id TEXT NOT NULL, value TEXT NOT NULL);
    INSERT INTO credential VALUES ('fixture-account', 'signed-in', 'fixture-private');
    INSERT INTO kv VALUES ('models-dev:v2:catalog', json_object(
      'updatedAt', 123, 'body', '{"index-key":{"id":"new-catalog-cloud","models":{}}}'));
    PRAGMA wal_checkpoint(TRUNCATE);
  ` });
  copyFileSync(seed, db);
  const before = readFileSync(db);
  await f.sync("opencode", "--apply");
  assert.deepEqual(Object.keys(f.config().providers), ["127-0-0-1-1", "127-0-0-1-1-2"]);
  assert.ok(!f.read(OC).includes("fixture-private"));
  assert.deepEqual(readFileSync(db), before);
  assert.deepEqual(readdirSync(dir), ["opencode.db"]);
});

test("an explicit OpenCode URL match retains its builtin ID and its own unresolved key", async (t) => {
  const f = fixture(t, {
    [OC]: JSON.stringify({ providers: { openai: { settings: { baseURL: OFFLINE, apiKey: "{env:PS_MESH_KEY}" } } } }),
    [HERMES]: hermes({ local: { baseURL: OFFLINE, key: "external-key" } }),
  });
  await f.sync("opencode", "--apply");
  const { providers } = f.config();
  assert.deepEqual(Object.keys(providers), ["openai"]);
  assert.deepEqual(Object.keys(providers.openai.models), ["cached"]);
  assert.equal(providers.openai.settings.apiKey, "{env:PS_MESH_KEY}");
});

test("enriching an explicit OpenCode route preserves a sign-in without a readable API key", async (t) => {
  const auth = JSON.stringify({ local: { type: "oauth", access: "sign-in-token" } });
  const f = fixture(t, {
    [OC]: JSON.stringify({ providers: { local: { settings: { baseURL: OFFLINE } } } }),
    ".local/share/opencode/auth.json": auth,
    [HERMES]: hermes({ copy: { baseURL: OFFLINE, key: "external-key" } }),
  });
  await f.sync("opencode", "--apply");
  assert.deepEqual(Object.keys(f.config().providers.local.models), ["cached"]);
  assert.deepEqual(f.config().providers.local.settings, { baseURL: OFFLINE });
  assert.equal(f.read(".local/share/opencode/auth.json"), auth);
});

test("a new dsh route cannot claim another route's implicit sign-in", async (t) => {
  const store = "version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/local:\n    kind: api-key\n    key: other-route-key\n";
  const f = fixture(t, { [DSH]: dsh({}), [STORE]: store, [HERMES]: hermes({ local: { baseURL: OFFLINE } }) });
  await f.sync("dsh", "--apply");
  assert.deepEqual(Object.keys(f.routes()), ["127-0-0-1-1"]);
  assert.equal(f.routes()["127-0-0-1-1"].baseURL, OFFLINE);
  assert.match(f.read(STORE), /llm-pi-ai\/local:\n    kind: api-key\n    key: other-route-key/);
  assert.match(await f.sync("dsh"), /mesh: in sync/);
});

test("a new dsh route cannot overwrite another route's generated credential reference", async (t) => {
  const f = fixture(t, {
    [DSH]: dsh({ existing: { apiKeyEnv: "LOCAL_API_KEY" } }),
    [STORE]: "version: 1\nrefs:\n  LOCAL_API_KEY: other-route-key\n",
    [HERMES]: hermes({ local: { baseURL: OFFLINE, key: "source-key" } }),
  });
  await f.sync("dsh", "--apply");
  assert.equal(f.routes().existing.apiKeyEnv, "LOCAL_API_KEY");
  assert.match(f.read(STORE), /LOCAL_API_KEY: other-route-key/);
  assert.deepEqual(Object.keys(f.routes()).sort(), ["127-0-0-1-1", "existing"]);
});

test("filling an existing dsh URL match cannot replace a different route's credential", async (t) => {
  const f = fixture(t, {
    [DSH]: dsh({ local: { baseURL: OFFLINE }, other: { apiKeyEnv: "LOCAL_API_KEY" } }),
    [STORE]: "version: 1\nrefs:\n  LOCAL_API_KEY: other-route-key\n",
    [HERMES]: hermes({ h: { baseURL: OFFLINE, key: "source-key" } }),
  });
  await f.sync("dsh", "--apply");
  const { local, other } = f.routes();
  const { refs } = parseDshStore(f.read(STORE));
  assert.equal(refs.get(other.apiKeyEnv)?.value, "other-route-key");
  assert.equal(refs.get(local.apiKeyEnv)?.value, "source-key");
  assert.deepEqual(local.models.map((m) => m.id), ["cached"]);
  assert.match(await f.sync("dsh"), /mesh: in sync/);
});

test("a dsh source incompatible with every selected target causes no requests", async (t) => {
  const { root, requests } = await endpoint(t, () => [{ id: "remote" }]);
  const f = fixture(t, {
    [OC]: nativeEmpty, [HERMES]: "providers:\n",
    [DSH]: dsh({ local: { api: "anthropic-messages", baseURL: root, models: [{ id: "cached" }] } }),
  });
  for (const target of ["opencode", "hermes"]) {
    assert.match(await f.sync(target), /skipped — non-OpenAI protocol/);
    assert.deepEqual(requests, []);
  }
});

test("mesh reads a Hermes transport before deciding whether to probe its endpoint", async (t) => {
  const { root, requests } = await endpoint(t, (req) => {
    if (req.url === "/v1/models?limit=1000" && req.headers["x-api-key"] === "source-key") return [{ id: "served" }];
    return 404;
  });
  const f = fixture(t, {
    [OC]: nativeEmpty, [DSH]: dsh({}),
    [HERMES]: `providers:\n  proxy:\n    api: ${root}\n    api_mode: anthropic_messages\n    api_key: source-key\n    models: {}\n`,
  });
  assert.match(await f.sync("opencode"), /skipped — non-OpenAI protocol/);
  assert.deepEqual(requests, []);
  await f.sync("dsh", "--apply");
  assert.equal(f.routes().proxy.api, "anthropic-messages");
  assert.deepEqual(f.routes().proxy.models.map((m) => m.id), ["served"]);
});

test("a modelOverrides-only mesh target reports the same refusal before and during apply without probing", async (t) => {
  const { root, requests } = await endpoint(t, (req) => req.url === "/v1/models" ? [{ id: "remote" }] : 404);
  const patch = dsh({ custom: { baseURL: root + "/v1", modelOverrides: { remote: { contextWindow: 4096 } } } });
  const f = fixture(t, { [HERMES]: hermes({ h: { baseURL: root + "/v1" } }), [DSH]: patch });
  for (const args of [[], ["--apply"]]) {
    const out = await f.sync("dsh", ...args);
    assert.match(out, /mesh:[\s\S]*dsh .*skipped — .*modelOverrides/);
    assert.doesNotMatch(out, /mesh: .*pending/);
    assert.deepEqual(requests, []);
    assert.equal(f.read(DSH), patch);
  }
});

test("a Hermes target that cannot append a provider never probes its source", async (t) => {
  const { root, requests } = await endpoint(t, (req) => req.url === "/v1/models" ? [{ id: "served" }] : 404);
  const broken = "providers:\n  unreadable: {api: https://example.invalid}\n";
  const f = fixture(t, {
    [OC]: JSON.stringify({ providers: { o: { settings: { baseURL: root + "/v1" } } } }),
    [HERMES]: broken,
  });
  for (const args of [[], ["--apply"]]) {
    const out = await f.sync("hermes", ...args);
    assert.match(out, /mesh:[\s\S]*hermes .*skipped — .*unreadable/);
    assert.deepEqual(requests, []);
    assert.equal(f.read(HERMES), broken);
  }
});

test("mesh respects the server phase's membership for an existing untranslatable OpenCode package", async (t) => {
  const { root } = await endpoint(t, (req) => req.url === "/v1/models" ? [{ id: "live", context_length: 4096 }] : 404);
  const baseURL = root + "/v1";
  const f = fixture(t, {
    [OC]: JSON.stringify({ providers: { local: { package: "custom-adapter", settings: { baseURL }, models: { obsolete: {} } } } }),
    [HERMES]: hermes({ copy: { baseURL, key: "source-key", models: ["obsolete"] } }),
  });
  await f.sync("opencode", "--apply");
  const p = f.config().providers.local;
  assert.deepEqual(Object.keys(p.models), ["live"]);
  assert.equal(p.package, "custom-adapter");
  assert.equal(p.settings.apiKey, "source-key");
  assert.doesNotMatch(await f.sync("opencode"), /change\(s\) pending/);
});

test("a dsh source lists at its configured non-v1 base", async (t) => {
  const { root } = await endpoint(t, (req) => req.url === "/gateway/models" ? [
    { id: "served", contextWindow: 65536 },
    { id: "photo", status: { args: ["--ctx-size", "8192"] }, architecture: { input_modalities: ["text", "image"] } },
  ] : 404);
  const f = fixture(t, {
    [OC]: nativeEmpty,
    [DSH]: dsh({ route: { baseURL: root + "/gateway", api: "openai-completions", models: [{ id: "obsolete" }] } }),
  });
  await f.sync("opencode", "--apply");
  const { models } = f.config().providers.route;
  assert.deepEqual(Object.keys(models), ["served", "photo"]);
  assert.equal(models.served.limit.context, 65536);
  assert.equal(models.photo.limit?.context, 8192);
  assert.deepEqual(models.photo.capabilities.input, ["text", "image"]);
});

test("a dsh custom path takes precedence over a different, reachable v1 listing for preview and apply", async (t) => {
  const { root } = await endpoint(t, (req) => {
    if (req.url === "/gateway/models") return [{ id: "served", contextWindow: 8192 }];
    if (req.url === "/gateway/v1/models") return [{ id: "wrong-catalog" }];
    return 404;
  });
  const f = fixture(t, {
    [OC]: nativeEmpty, [DSH]: dsh({ d: { baseURL: root + "/gateway", models: [{ id: "cached" }] } }),
  });
  const preview = await f.sync("all");
  assert.match(preview, /\+ served/);
  assert.doesNotMatch(preview, /wrong-catalog/);
  await f.sync("all", "--apply");
  assert.deepEqual(Object.keys(f.config().providers.d.models), ["served"]);
  assert.deepEqual(f.routes().d.models.map((m) => m.id), ["served"]);
});

test("an empty listing at the configured dsh path does not revive its cached models", async (t) => {
  const { root } = await endpoint(t, (req) => req.url === "/gateway/models" ? [] : 404);
  const f = fixture(t, {
    [OC]: nativeEmpty, [DSH]: dsh({ d: { baseURL: root + "/gateway", models: [{ id: "obsolete" }] } }),
  });
  const out = await f.sync("opencode", "--apply");
  assert.match(out, /skipped — server reports 0 models/);
  assert.equal(f.read(OC), nativeEmpty);
});

test("an auth refusal on a dsh custom path does not select a public sibling catalog", async (t) => {
  const { root, requests } = await endpoint(t, (req) => req.url === "/gateway/models" ? 401 : [{ id: "public" }]);
  const f = fixture(t, {
    [OC]: nativeEmpty, [DSH]: dsh({ d: { baseURL: root + "/gateway", models: [{ id: "private" }] } }),
  });
  const out = await f.sync("opencode", "--apply");
  assert.match(out, /cached; the server rejected the key/);
  assert.deepEqual(Object.keys(f.config().providers.d.models), ["private"]);
  assert.deepEqual(requests, ["/gateway/models"]);
});

test("the dsh phase keeps distinct live listings for a custom path and its v1 sibling", async (t) => {
  const { root } = await endpoint(t, (req) => {
    if (req.url === "/gateway/models") return [{ id: "direct" }];
    if (req.url === "/gateway/v1/models") return [{ id: "versioned" }];
    return 404;
  });
  const f = fixture(t, { [DSH]: dsh({ a: { baseURL: root + "/gateway" }, b: { baseURL: root + "/gateway/v1" } }) });
  await f.sync("dsh", "--apply");
  assert.deepEqual(f.routes().a.models.map((m) => m.id), ["direct"]);
  assert.deepEqual(f.routes().b.models.map((m) => m.id), ["versioned"]);
});

test("an existing dsh URL match keeps its exact listing path when mesh enriches it", async (t) => {
  const f = fixture(t, {
    [OC]: JSON.stringify({ provider: { o: { options: { baseURL: OFFLINE }, models: { extra: {} } } } }),
    [DSH]: dsh({ kept: { baseURL: "http://localhost:1", models: [{ id: "known" }] } }),
    [STORE]: "version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/kept:\n    kind: grant\n",
  });
  await f.sync("dsh", "--apply");
  const { kept } = f.routes();
  assert.deepEqual(kept.models.map((m) => m.id), ["known", "extra"]);
  assert.equal(kept.baseURL, "http://localhost:1");
  assert.equal(kept.apiKeyEnv, undefined);
});

for (const [source, files] of [
  ["dsh", { [STORE]: "version: 1\nrefs:\n  PS_MESH_KEY: store-only-value\n" }],
  ["hermes", { ".hermes/.env": "PS_MESH_KEY=store-only-value\n" }],
]) {
  test(`a ${source} reference resolved in its own store authenticates mesh but only the reference is copied`, async (t) => {
    const { root } = await endpoint(t, (req) => {
      if (req.url !== "/v1/models") return 404;
      return req.headers.authorization === "Bearer store-only-value" ? [{ id: "served" }] : 401;
    });
    const baseURL = root + "/v1";
    const config = source === "dsh"
      ? { [DSH]: dsh({ route: { baseURL, apiKeyEnv: "PS_MESH_KEY", models: [{ id: "obsolete" }] } }) }
      : { [HERMES]: `providers:\n  route:\n    api: ${baseURL}\n    key_env: PS_MESH_KEY\n    models:\n      obsolete: {}\n` };
    const f = fixture(t, { [OC]: nativeEmpty, ...config, ...files });
    const out = await f.sync("opencode", "--apply");
    const p = f.config().providers.route;
    assert.deepEqual(Object.keys(p.models), ["served"]);
    assert.equal(p.settings.apiKey, "{env:PS_MESH_KEY}");
    assert.doesNotMatch(out + f.read(OC), /store-only-value/);
  });
}

test("a generated dsh dummy reference does not turn a keyless server into a keyed OpenCode route", async (t) => {
  const { root } = await endpoint(t, (req) => {
    if (req.url !== "/v1/models") return 404;
    return req.headers.authorization === "Bearer dummy" ? [{ id: "served" }] : 401;
  });
  const baseURL = root + "/v1";
  const f = fixture(t, {
    [OC]: nativeEmpty,
    [DSH]: dsh({ route: { baseURL, apiKeyEnv: "ROUTE_API_KEY", models: [{ id: "cached" }] } }),
    [STORE]: "version: 1\nrefs:\n  ROUTE_API_KEY: dummy\n",
  });
  await f.sync("opencode", "--apply");
  assert.deepEqual(Object.keys(f.config().providers.route.models), ["served"]);
  assert.deepEqual(f.config().providers.route.settings, { baseURL });
  assert.match(await f.sync("opencode"), /mesh: in sync/);
});

test("a live addition keeps cached context and input only for IDs the server still serves", async (t) => {
  const { root } = await endpoint(t, (req) => req.url === "/v1/models"
    ? [{ id: "photo" }, { id: "pinned", context_length: 32768 }] : 404);
  const f = fixture(t, {
    [OC]: nativeEmpty,
    [DSH]: dsh({ route: { baseURL: root + "/v1", models: [
      { id: "photo", contextWindow: 4096, input: ["text", "image"] },
      { id: "pinned", contextWindow: 512 }, { id: "obsolete" },
    ] } }),
  });
  await f.sync("opencode", "--apply");
  const { models } = f.config().providers.route;
  assert.deepEqual(Object.keys(models), ["photo", "pinned"]);
  assert.equal(models.photo.limit?.context, 4096);
  assert.deepEqual(models.photo.capabilities.input, ["text", "image"]);
  assert.equal(models.pinned.limit.context, 32768);
});

test("the Hermes server phase retains same-ID context when its sparse listing feeds mesh", async (t) => {
  const { root } = await endpoint(t, (req) => req.url === "/v1/models" ? [{ id: "kept" }, { id: "new" }] : 404);
  const f = fixture(t, {
    [OC]: nativeEmpty,
    [HERMES]: `providers:\n  proxy:\n    api: ${root}/v1\n    models:\n      kept:\n        context_length: 8192\n      obsolete: {}\n`,
  });
  await f.sync("all", "--apply");
  const { models } = f.config().providers.proxy;
  assert.deepEqual(Object.keys(models), ["kept", "new"]);
  assert.equal(models.kept.limit?.context, 8192);
  assert.equal(models.new.limit, undefined);
  assert.doesNotMatch(await f.sync("all"), /change\(s\) pending/);
});

test("a preview does not report a mesh addition already planned by the only harness", async (t) => {
  const { root } = await endpoint(t, (req) => req.url === "/v1/models" ? [{ id: "served" }] : 404);
  const raw = JSON.stringify({ providers: { route: { settings: { baseURL: root + "/v1" }, models: {} } } });
  const f = fixture(t, { [OC]: raw });
  const preview = await f.sync("opencode");
  assert.match(preview, /\+ served/);
  assert.match(preview, /mesh: in sync/);
  assert.equal(f.read(OC), raw);
  assert.match(await f.sync("opencode", "--apply"), /mesh: in sync/);
});

test("mesh preview accounts for pending membership across all three server phases", async (t) => {
  const { root } = await endpoint(t, (req) => req.url === "/v1/models" ? [{ id: "new", context_length: 32768 }] : 404);
  const baseURL = root + "/v1";
  const f = fixture(t, {
    [OC]: JSON.stringify({ providers: { o: { settings: { baseURL }, models: {} } } }),
    [HERMES]: hermes({ h: { baseURL } }),
    [DSH]: dsh({ d: { baseURL, models: [{ id: "cached" }] } }),
  });
  for (const args of [[], ["--apply"], []]) {
    const out = await f.sync("all", ...args);
    assert.match(out, /mesh: in sync/);
    assert.doesNotMatch(out, /mesh:[\s\S]*~ (o|h|d): \+new/);
  }
});

test("preview does not promote an OpenCode context prompt hint into a cross-harness catalog conflict", async (t) => {
  const { root } = await endpoint(t, (req) => req.url === "/v1/models" ? [{ id: "served" }] : 404);
  const baseURL = root + "/v1";
  const f = fixture(t, {
    [OC]: JSON.stringify({ providers: { o: { settings: { baseURL }, models: {} } } }),
    [DSH]: dsh({ d: { baseURL, models: [{ id: "served", contextWindow: 8192 }] } }),
    [HERMES]: "providers:\n",
  });
  for (const args of [[], ["--apply"]]) {
    const out = await f.sync("all", ...args);
    assert.match(out, /hermes \+ o\b/);
    assert.doesNotMatch(out, /context differs across harnesses/);
  }
  assert.equal(parseHermesConfig(f.read(HERMES)).entries[0].models[0].ctx, 8192);
});

test("mesh does not undo a successful reconciliation when two credentials list different models at one URL", async (t) => {
  const { root } = await endpoint(t, (req) => {
    if (req.url !== "/v1/models") return 404;
    return [{ id: req.headers.authorization === "Bearer first" ? "first-model" : "second-model" }];
  });
  const baseURL = root + "/v1";
  const f = fixture(t, {
    [OC]: JSON.stringify({ providers: { o: { settings: { baseURL, apiKey: "first" }, models: {} } } }),
    [DSH]: dsh({ d: { baseURL, apiKeyEnv: "PS_MESH_KEY" } }),
    [STORE]: "version: 1\nrefs:\n  PS_MESH_KEY: second\n",
  });
  await f.sync("all", "--apply");
  assert.deepEqual(Object.keys(f.config().providers.o.models), ["first-model"]);
  assert.deepEqual(f.routes().d.models.map((m) => m.id), ["second-model"]);
  assert.doesNotMatch(await f.sync("all"), /change\(s\) pending/);
});

for (const [section, alias, settings] of [["providers", "modelID", "settings"], ["provider", "id", "options"]]) {
  test(`mesh exports ${section} aliases once under the ID served by the endpoint`, async (t) => {
    const models = { picker: { [alias]: "served" }, second: { [alias]: "served" } };
    const raw = JSON.stringify({ [section]: { local: { [settings]: { baseURL: OFFLINE }, models } } });
    const f = fixture(t, { [OC]: raw, [HERMES]: "providers:\n" });
    await f.sync("hermes", "--apply");
    assert.deepEqual(parseHermesConfig(f.read(HERMES)).entries[0].models.map((m) => m.id), ["served"]);
    assert.equal(f.read(OC), raw);
  });

  test(`mesh preserves the occupied picker key of a ${section} alias and does not add its bare wire ID`, async (t) => {
    const model = { [alias]: "served", name: "My alias" };
    const f = fixture(t, {
      [OC]: JSON.stringify({ [section]: { local: { [settings]: { baseURL: OFFLINE }, models: { picker: model } } } }),
      [HERMES]: hermes({ copy: { baseURL: OFFLINE, models: ["served", "picker", "extra"] } }),
    });
    await f.sync("opencode", "--apply");
    const { models } = f.config()[section].local;
    assert.deepEqual(Object.keys(models).sort(), ["extra", "picker"]);
    assert.deepEqual(models.picker, model);
    assert.match(await f.sync("opencode"), /mesh: in sync/);
  });
}

test("an unresolved local Hermes reference is not shadowed by a literal from another harness", async (t) => {
  const f = fixture(t, {
    [HERMES]: `providers:\n  kept:\n    api: ${OFFLINE}\n    key_env: PS_MESH_KEY\n    models: {}\n`,
    [OC]: JSON.stringify({ provider: { other: { options: { baseURL: OFFLINE, apiKey: "source-key" }, models: { m: {} } } } }),
  });
  await f.sync("hermes", "--apply");
  const [e] = parseHermesConfig(f.read(HERMES)).entries;
  assert.deepEqual(e.models.map((m) => m.id), ["m"]);
  assert.equal(e.key_env, "PS_MESH_KEY");
  assert.doesNotMatch(f.read(HERMES), /source-key/);
});
