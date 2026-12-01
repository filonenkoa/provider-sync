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
