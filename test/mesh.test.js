import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { runCliAsyncP, flat } from "./helpers.js";

let server, url, zeroServer, zeroUrl, ocServer, ocUrl, modelRequests = 0;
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
});
after(() => { server.close(); zeroServer.close(); ocServer?.close(); for (const h of homes) rmSync(h, { recursive: true, force: true }); });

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
