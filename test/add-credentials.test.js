// Re-adding a protected server should use the existing credential for discovery
// without turning a private store or an environment lookup into a config value.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLI, hermeticEnv, runCliAsync } from "./helpers.js";
import { parseDshSettings, parseDshStore } from "../lib/dsh-yaml.js";

const OC = ".config/opencode/opencode.jsonc";
const AUTH = ".local/share/opencode/auth.json";
const H = ".hermes/config.yaml";
const D = ".dsh/settings.yaml";
const STORE = ".dsh/.credentials.yaml";
const secret = "fixture-probe-value";
const bareDsh = "llm-pi-ai:\n  providers:\n";
let server, base;
const publicHeaders = new Set();
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url.startsWith("/public/") && req.headers.authorization) publicHeaders.add(req.headers.authorization);
    if (req.url === "/scoped/v1/models") {
      const id = req.headers.authorization === "Bearer fixture-local" ? "local-model" : "other-model";
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id }] }));
    }
    if (!req.url.endsWith("/v1/models")) res.writeHead(404);
    else if (!req.url.startsWith("/public/") && req.headers.authorization !== `Bearer ${secret}`) res.writeHead(401);
    else {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "discovered", context_length: 4096 }] }));
    }
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => server.close());

function homeWith(t, files) {
  const home = mkdtempSync(path.join(tmpdir(), "ps-add-creds-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    writeFileSync(path.join(home, file), text);
  }
  return home;
}
const read = (home, file) => readFileSync(path.join(home, file), "utf8");
const oc = (options) => JSON.stringify({ provider: { local: { options, models: {} } } });
const hermes = (key) => `providers:\n  existing:\n    api: ${base}\n    ${key}\n`;
const dsh = (key = "") => bareDsh + `    old:\n      baseURL: ${base}\n      api: openai-completions\n${key}      models: []\n`;
async function add(home, args = [], env = {}, url = base) {
  const result = await runCliAsync(process.execPath, [CLI, "add", "local", url, ...args], { env: hermeticEnv(home, env) });
  assert.ok(!(result.stdout + result.stderr).includes(secret), "a probe key must not be printed");
  return result.stdout;
}

test("add probes with auth.json but never writes that value to any harness or credential store", async (t) => {
  const auth = JSON.stringify({ local: { key: secret, type: "api" } });
  const home = homeWith(t, { [OC]: oc({ baseURL: base }), [AUTH]: auth, [H]: "providers:\n", [D]: bareDsh });
  const out = await add(home);
  for (const file of [OC, H, D, STORE]) assert.ok(!read(home, file).includes(secret), file);
  assert.equal(read(home, AUTH), auth);
  assert.equal(JSON.parse(read(home, OC)).provider.local.options.apiKey, undefined);
  assert.match(read(home, H), /discovered/);
  assert.doesNotMatch(out, /api key for "local"/);
  assert.doesNotMatch(out, /the server needs no auth/);
});

test("Hermes-only add rotates to an unset --key-env after probing with the existing Hermes literal", async (t) => {
  const home = homeWith(t, { [H]: hermes(`api_key: ${secret}`), [OC]: oc({ baseURL: base, apiKey: "other-fixture-key" }) });
  await add(home, ["--target", "hermes", "--key-env", "PS_TEST_NEW_REF"], { PS_TEST_NEW_REF: "" });
  assert.match(read(home, H), /key_env: PS_TEST_NEW_REF/);
  assert.match(read(home, H), /discovered/);
  assert.ok(!read(home, H).includes(secret));
  assert.match(read(home, OC), /other-fixture-key/);
});

test("an explicit --key-env remains a reference when --key supplies the probe credential", async (t) => {
  const home = homeWith(t, { [OC]: "{}", [H]: "providers:\n", [D]: bareDsh });
  await add(home, ["--key", secret, "--key-env", "PS_TEST_NEW_REF"], { PS_TEST_NEW_REF: "" });
  assert.equal(JSON.parse(read(home, OC)).provider.local.options.apiKey, "{env:PS_TEST_NEW_REF}");
  assert.match(read(home, H), /key_env: PS_TEST_NEW_REF/);
  assert.match(read(home, D), /apiKeyEnv: PS_TEST_NEW_REF/);
  for (const file of [OC, H, D]) assert.ok(!read(home, file).includes(secret), file);
  assert.equal(existsSync(path.join(home, STORE)), false);
});

test("a value resolved from .hermes/.env can probe but cannot become a literal key in any target", async (t) => {
  const home = homeWith(t, {
    [OC]: "{}", [D]: bareDsh, [H]: hermes("key_env: PS_TEST_HERMES_REF"),
    ".hermes/.env": `PS_TEST_HERMES_REF=${secret}\n`,
  });
  await add(home);
  assert.match(read(home, H), /key_env: PS_TEST_HERMES_REF/);
  assert.match(read(home, OC), /discovered/);
  for (const file of [OC, H, D]) assert.ok(!read(home, file).includes(secret), file);
});

test("a dsh sign-in record on the same URL can probe without being copied or shadowed", async (t) => {
  const store = `version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/old:\n    kind: api-key\n    key: ${secret}\n`;
  const home = homeWith(t, { [OC]: "{}", [H]: "providers:\n", [D]: dsh(), [STORE]: store });
  await add(home);
  assert.match(read(home, H), /discovered/);
  for (const file of [OC, H, D]) assert.ok(!read(home, file).includes(secret), file);
  assert.doesNotMatch(read(home, D), /apiKeyEnv/);
  assert.equal(read(home, STORE), store);
});

test("an OpenCode env reference does not overwrite existing Hermes and dsh keys on re-add", async (t) => {
  const store = "version: 1\nrefs:\n  DSH_FIXTURE_KEY: another-fixture-key\n";
  const home = homeWith(t, {
    [OC]: oc({ baseURL: base, apiKey: "{env:PS_TEST_OC_REF}" }),
    [H]: hermes("api_key: hermes-fixture-key"), [D]: dsh("      apiKeyEnv: DSH_FIXTURE_KEY\n"), [STORE]: store,
  });
  await add(home, [], { PS_TEST_OC_REF: secret });
  assert.equal(JSON.parse(read(home, OC)).provider.local.options.apiKey, "{env:PS_TEST_OC_REF}");
  assert.match(read(home, H), /api_key: hermes-fixture-key/);
  assert.match(read(home, D), /apiKeyEnv: DSH_FIXTURE_KEY/);
  assert.equal(read(home, STORE), store);
});

test("add prefers a real target credential to another harness's dummy placeholder", async (t) => {
  const home = homeWith(t, { [OC]: oc({ baseURL: base, apiKey: "dummy" }), [H]: hermes(`api_key: ${secret}`) });
  await add(home);
  assert.match(read(home, OC), /discovered/);
  assert.equal(JSON.parse(read(home, OC)).provider.local.options.apiKey, "dummy");
});

test("an unreadable selected Hermes file gets a per-target refusal", async (t) => {
  const home = homeWith(t, {});
  mkdirSync(path.join(home, H), { recursive: true });
  await assert.rejects(() => add(home, ["--target", "hermes"], {}, base.replace("/v1", "/public/v1")), (err) => {
    assert.equal(err.code, 1);
    assert.match(err.stdout, /hermes\s+\S+config\.yaml\s+skipped — /);
    return true;
  });
});

test("new targets inherit a same-server raw reference rather than the resolved OpenCode key", async (t) => {
  const home = homeWith(t, { [OC]: oc({ baseURL: base, apiKey: "{env:PS_TEST_OC_REF}" }), [H]: "providers:\n", [D]: bareDsh });
  await add(home, [], { PS_TEST_OC_REF: secret });
  assert.match(read(home, H), /key_env: PS_TEST_OC_REF/);
  assert.match(read(home, D), /apiKeyEnv: PS_TEST_OC_REF/);
  for (const file of [OC, H, D]) assert.ok(!read(home, file).includes(secret), file);
});

test("an id collision in an unselected harness never sends its key to the new endpoint", async (t) => {
  const old = oc({ baseURL: base });
  const home = homeWith(t, { [OC]: old, [AUTH]: JSON.stringify({ local: { key: secret } }), [H]: "providers:\n" });
  publicHeaders.clear();
  await add(home, ["--target", "hermes"], {}, base.replace("/v1", "/public/v1"));
  assert.equal(publicHeaders.size, 0, "the other URL should receive no Authorization header");
  assert.match(read(home, H), /discovered/);
  assert.ok(!read(home, H).includes(secret));
  assert.equal(read(home, OC), old);
});

test("an OpenCode credential without a bound endpoint is not borrowed by add", async (t) => {
  const config = oc({ apiKey: secret });
  const auth = JSON.stringify({ local: { type: "api", key: secret } });
  const home = homeWith(t, { [OC]: config, [AUTH]: auth, [H]: "providers: {}\n" });
  const newURL = base.replace("/v1", "/public/v1");
  publicHeaders.clear();
  await add(home, ["--target=hermes"], {}, newURL);
  assert.equal(publicHeaders.size, 0);
  assert.ok(!read(home, H).includes(secret));
  await assert.rejects(() => add(home, ["--target=opencode"], {}, newURL), /different URL|bound endpoint/);
  assert.equal(read(home, OC), config);
  assert.equal(read(home, AUTH), auth);
});

test("a Gemini version candidate uses the dsh credential belonging to that URL", async (t) => {
  const gemini = http.createServer((req, res) => {
    if (req.url === "/v1beta/models" && req.headers["x-goog-api-key"] === secret) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ models: [{ name: "models/discovered" }] }));
    }
    res.writeHead(401);
    res.end("{}");
  });
  await new Promise((resolve) => gemini.listen(0, "127.0.0.1", resolve));
  t.after(() => gemini.close());
  const root = `http://127.0.0.1:${gemini.address().port}`;
  const route = `    local:\n      baseURL: ${root}/v1beta\n      api: google-generative-ai\n      apiKeyEnv: GEM_FIXTURE_KEY\n`;
  const store = `version: 1\nrefs:\n  GEM_FIXTURE_KEY: ${secret}\n`;
  const home = homeWith(t, { [D]: bareDsh + route, [STORE]: store });
  await add(home, ["--target", "dsh"], {}, root);
  assert.match(read(home, D), /- id: discovered/);
  assert.equal(read(home, STORE), store);
});

test("repointing a credentialed OpenCode id needs a new key or reference", async (t) => {
  const old = oc({ baseURL: base, apiKey: secret });
  const home = homeWith(t, { [OC]: old });
  const newURL = base.replace("/v1", "/public/v1");
  publicHeaders.clear();
  await assert.rejects(() => add(home, ["--target", "opencode"], {}, newURL), /different.*URL|already.*(URL|server)/i);
  assert.equal(publicHeaders.size, 0);
  assert.equal(read(home, OC), old);
  await add(home, ["--target", "opencode", "--key", "new-fixture-key"], {}, newURL);
  assert.equal(JSON.parse(read(home, OC)).provider.local.options.apiKey, "new-fixture-key");
});

test("moving a Hermes provider by id requires an explicit replacement for its old credential", async (t) => {
  const old = hermes("key_env: ORIGINAL_ROUTE_KEY").replace("  existing:", "  local:");
  const home = homeWith(t, { [H]: old });
  const newURL = base.replace("/v1", "/public/v1");
  await assert.rejects(() => add(home, ["--target", "hermes"], {}, newURL), (err) => {
    assert.match(err.stdout + err.stderr, /different.*URL/);
    return true;
  });
  assert.equal(read(home, H), old);
  await add(home, ["--target", "hermes", "--key-env", "NEW_ROUTE_KEY"], {}, newURL);
  assert.match(read(home, H), /key_env: NEW_ROUTE_KEY/);
  assert.ok(read(home, H).includes(newURL));
});

test("repointing a dsh route cannot leave its sign-in attached to a different case-sensitive URL", async (t) => {
  const old = dsh().replace("    old:\n", "    local:\n").replace(base, base.replace("/v1", "/Public/v1"));
  const store = `version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/local:\n    kind: api-key\n    key: ${secret}\n`;
  const home = homeWith(t, { [D]: old, [STORE]: store });
  publicHeaders.clear();
  await assert.rejects(() => add(home, ["--target", "dsh"], {}, base.replace("/v1", "/public/v1")), (err) => {
    assert.match(err.stdout + err.stderr, /different.*URL|already.*(URL|server|use)/i);
    return true;
  });
  assert.equal(publicHeaders.size, 0);
  assert.equal(read(home, D), old);
  assert.equal(read(home, STORE), store);
});

test("add selects the named OpenCode route's own catalog when two IDs share one endpoint", async (t) => {
  const url = base.replace("/v1", "/scoped/v1");
  const other = { settings: { baseURL: url, apiKey: "fixture-other" }, models: { "other-model": {} } };
  const local = { settings: { baseURL: url, apiKey: "fixture-local" }, models: { "local-model": {} } };
  const config = JSON.stringify({ providers: { other, local } });
  const home = homeWith(t, { [OC]: config, [H]: "providers: {}\n" });
  const preview = await add(home, ["--dry-run"], {}, url);
  assert.doesNotMatch(preview, /- local-model|\+ other-model/);
  assert.equal(read(home, OC), config);
  await add(home, [], {}, url);
  const result = JSON.parse(read(home, OC)).providers;
  assert.deepEqual(Object.keys(result.local.models), ["local-model"]);
  assert.deepEqual(result.other, other);
  assert.match(read(home, H), /api_key: fixture-local/);
});

test("dsh updates the endpoint alias found during discovery when its port is written differently", async (t) => {
  const alias = dsh("      apiKeyEnv: ALIAS_KEY\n").slice(bareDsh.length).replace(base, base.replace(/:(\d+)\/v1$/, ":0$1/v1"));
  const old = "    local:\n      baseURL: http://old.example/v1\n      apiKeyEnv: ORIGINAL_KEY\n      models: []\n";
  const store = `version: 1\nrefs:\n  ALIAS_KEY: ${secret}\n  ORIGINAL_KEY: original\n`;
  const home = homeWith(t, { [D]: bareDsh + old + alias, [STORE]: store });
  await add(home, ["--target=dsh"]);
  const routes = parseDshSettings(read(home, D)).providers;
  assert.equal(routes.local.baseURL, "http://old.example/v1");
  assert.deepEqual(routes.local.models, []);
  assert.equal(routes.old.apiKeyEnv, "ALIAS_KEY");
  assert.deepEqual(routes.old.models.map((m) => m.id), ["discovered"]);
  assert.equal(read(home, STORE), store);
});

test("add borrows the same-server OpenCode key even if another dsh route owns the default ref", async (t) => {
  const home = homeWith(t, {
    [OC]: oc({ baseURL: base, apiKey: secret }),
    [D]: bareDsh + "    other:\n      baseURL: http://other.example/v1\n      apiKeyEnv: LOCAL_API_KEY\n",
    [STORE]: "version: 1\nrefs:\n  LOCAL_API_KEY: other-value\n",
  });
  await add(home, ["--target=dsh"]);
  const { local, other } = parseDshSettings(read(home, D)).providers;
  const { refs } = parseDshStore(read(home, STORE));
  assert.equal(refs.get(other.apiKeyEnv).value, "other-value");
  assert.equal(refs.get(local.apiKeyEnv).value, secret);
  assert.notEqual(other.apiKeyEnv, local.apiKeyEnv);
});

test("dsh re-adds the named route with its own view when an earlier route has the same URL", async (t) => {
  const url = base.replace("/v1", "/scoped/v1");
  const entries = ["other", "local"].map((id) =>
    `    ${id}:\n      baseURL: ${url}\n      apiKeyEnv: ${id.toUpperCase()}_KEY\n      models: []\n`);
  const store = "version: 1\nrefs:\n  OTHER_KEY: fixture-other\n  LOCAL_KEY: fixture-local\n";
  const home = homeWith(t, { [D]: bareDsh + entries.join(""), [STORE]: store });
  await add(home, ["--target=dsh"], {}, url);
  const routes = parseDshSettings(read(home, D)).providers;
  assert.deepEqual(routes.local.models.map((m) => m.id), ["local-model"]);
  assert.deepEqual(routes.other.models, []);
  assert.equal(read(home, STORE), store);
});

for (const [label, section, extra] of [
  ["provider env", "providers", { env: ["FIXTURE_ACCOUNT"] }],
  ["provider headers", "providers", { headers: { "X-Api-Key": "{env:FIXTURE_ACCOUNT}" } }],
  ["legacy option headers", "provider", { options: { headers: { Authorization: "{env:FIXTURE_ACCOUNT}" } } }],
  ["variant headers", "providers", { models: { discovered: { variants: [{ id: "local", headers: { "X-Account": "fixture" } }] } } }],
  ["model-specific credentials", "provider", { models: { discovered: { options: { apiKey: "{env:FIXTURE_ACCOUNT}" } } } }],
]) {
  test(`add keeps ${label} bound to the existing OpenCode endpoint`, async (t) => {
    const options = section === "providers" ? "settings" : "options";
    const config = JSON.stringify({ [section]: { local: { ...extra, [options]: { ...extra[options], baseURL: base } } } });
    const home = homeWith(t, { [OC]: config });
    const dest = base.replace("/v1", "/public/v1");
    for (const flags of [["--dry-run"], ["--key", "fixture-new"]]) {
      await assert.rejects(() => add(home, ["--target=opencode", ...flags], {}, dest), /another (provider )?id/i);
      assert.equal(read(home, OC), config);
    }
    await add(home, ["--target=opencode", "--key", secret]);
    const kept = JSON.parse(read(home, OC))[section].local;
    for (const field of Object.keys(extra)) {
      if (field === "options") assert.deepEqual(kept.options.headers, extra.options.headers);
      else if (field === "models") assert.deepEqual(kept.models.discovered.variants ?? kept.models.discovered.options, extra.models.discovered.variants ?? extra.models.discovered.options);
      else assert.deepEqual(kept[field], extra[field]);
    }
  });
}
