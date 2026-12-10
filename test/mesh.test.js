import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { runCliAsyncP, flat } from "./helpers.js";

let server, url, zeroServer, zeroUrl, ocServer, ocUrl, authServer, authUrl, modelRequests = 0;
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
  authServer = http.createServer((q, s) => {
    if (q.headers.authorization === "Bearer SECRET") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [{ id: "a-1", context_length: 4096 }] }));
    } else { s.statusCode = 401; s.end("{}"); }
  });
  await new Promise((r) => authServer.listen(0, "127.0.0.1", r));
  authUrl = `http://127.0.0.1:${authServer.address().port}/v1`;
});
after(() => { server.close(); zeroServer.close(); ocServer?.close(); authServer?.close(); for (const h of homes) rmSync(h, { recursive: true, force: true }); });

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

test("migrating an OpenAI-compatible provider keeps it usable as a mesh source", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_WITH(), ".hermes/config.yaml": "providers: {}\n" });
  await runCliAsyncP(home, ["migrate", "--target=opencode", "--apply"]);
  const imported = await sync(home, ["--target=hermes", "--apply"]);
  assert.match(imported, /hermes \+ oc /);
  assert.match(read(home, ".hermes/config.yaml"), /oc-2:/);
});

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
    ".config/opencode/cli.json": "{}",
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

test("a new group never takes an id already used by another dsh provider", async () => {
  const other = "http://127.0.0.1:1/v1";
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".hermes/config.yaml": hermesWith(url),
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      hm:
        api: openai-completions
        baseURL: ${other}
        models:
          - id: keep-1
`,
  });
  await sync(home, ["--apply", "--target", "dsh"]);
  const y = read(home, ".dsh/profiles/web/cordis.patch.yml");
  // the unrelated provider keeps its URL and models
  assert.match(y, new RegExp(`baseURL: ${other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(y, /- id: keep-1/);
  // the Hermes provider landed under a host-port id instead
  assert.match(y, /127-0-0-1-\d+:/);
});

test("a flow-style Hermes entry is still a source for other harnesses", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".hermes/config.yaml": `custom_providers:\n  - {name: flowp, base_url: ${url}, api_key: K1, models: {}}\n`,
  });
  await sync(home, ["--apply", "--target", "opencode"]);
  const cfg = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.ok(cfg.provider.flowp, "a readable flow-style entry must still be a source");
  assert.deepEqual(Object.keys(cfg.provider.flowp.models).sort(), ["h-1", "h-2"]);
});

test("an existing target does not gain cached models while the server is reachable", async () => {
  const hermes = `providers:
  oc:
    api: ${ocUrl}
    models:
      oc-1:
        context_length: 4096
      oc-gone:
        context_length: 2048
`;
  const cfg = { provider: { oc: { name: "OC", npm: "@ai-sdk/openai-compatible", options: { baseURL: ocUrl }, models: { "oc-1": { name: "oc-1", limit: { context: 4096, output: 1024 } } } } } };
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify(cfg, null, 2), ".hermes/config.yaml": hermes });
  await sync(home, ["--apply", "--target", "opencode"]);
  const after = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.equal(after.provider.oc.models["oc-gone"], undefined, "a live server must not be overruled by a cache union");
});

test("a key in one Hermes copy is not replaced because another copy lacks one", async () => {
  const hermes = `providers:
  oc:
    name: A
    api: ${ocUrl}
    api_key: LOCAL
    models: {}
custom_providers:
  - name: oc-two
    base_url: ${ocUrl}
    models: {}
`;
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_WITH(ocUrl, "K1"), ".hermes/config.yaml": hermes });
  await sync(home, ["--apply", "--target", "hermes"]);
  const y = read(home, ".hermes/config.yaml");
  assert.match(y, /api_key: LOCAL/);
  assert.doesNotMatch(y, /api_key: K1/);
});

test("a failed target write is isolated and fails the run", { skip: process.platform === "win32" }, async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    // Hermes is the source; OpenCode and dsh both receive it
    ".hermes/config.yaml": hermesWith(url),
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers: {}
`,
  });
  chmodSync(path.join(home, ".config/opencode"), 0o555);
  let code = 0, out = "";
  try { out = await sync(home, ["--apply", "--target", "all"]); }
  catch (e) { code = e.code; out = flat(String(e.stdout ?? "") + String(e.stderr ?? "")); }
  finally { chmodSync(path.join(home, ".config/opencode"), 0o755); }
  assert.equal(code, 1, "a failed write must not exit 0");
  assert.match(out, /opencode .*FAILED/);
  // the other targets still ran
  assert.match(read(home, ".hermes/config.yaml"), /hm/);
  assert.match(read(home, ".dsh/profiles/web/cordis.patch.yml"), /hm/);
});

test("a disabled OpenCode provider still feeds the other harnesses", async () => {
  const cfg = {
    provider: { oc: { name: "OC", npm: "@ai-sdk/openai-compatible", options: { baseURL: ocUrl, apiKey: "K1" }, models: { "oc-1": { name: "oc-1", limit: { context: 4096, output: 1024 } } } } },
    disabled_providers: ["oc"],
  };
  const home = homeWith({
    ".config/opencode/opencode.jsonc": JSON.stringify(cfg, null, 2),
    ".hermes/config.yaml": "custom_providers:\n",
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers: {}
`,
  });
  await sync(home, ["--apply", "--target", "hermes"]);
  assert.match(read(home, ".hermes/config.yaml"), /oc-2/);
  await sync(home, ["--apply", "--target", "dsh"]);
  assert.match(read(home, ".dsh/profiles/web/cordis.patch.yml"), /oc-2/);
});

test("a dsh id without a base URL is not repointed either", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_EMPTY,
    ".hermes/config.yaml": hermesWith(url),
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      hm:
        api: openai-completions
        models:
          - id: keep-1
`,
  });
  await sync(home, ["--apply", "--target", "dsh"]);
  const y = read(home, ".dsh/profiles/web/cordis.patch.yml");
  assert.match(y, /- id: keep-1/, "the incomplete entry keeps its models");
  assert.match(y, /127-0-0-1-\d+:/, "the new provider takes a host-port id instead");
});

test("a context conflict between harnesses is reported when mesh merges", async () => {
  const cfg = { provider: { oc: { name: "OC", npm: "@ai-sdk/openai-compatible", options: { baseURL: ocUrl }, models: { "oc-1": { name: "oc-1", limit: { context: 4096, output: 1024 } } } } } };
  const hermes = `providers:
  oc:
    api: ${ocUrl}
    models:
      oc-1:
        context_length: 8192
`;
  const home = homeWith({
    ".config/opencode/opencode.jsonc": JSON.stringify(cfg, null, 2),
    ".hermes/config.yaml": hermes,
    ".dsh/profiles/web/cordis.patch.yml": `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers: {}
`,
  });
  const out = await sync(home, ["--apply", "--target", "dsh"]);
  assert.match(out, /context differs across harnesses/);
});
