// The dsh target end to end: listing, drift reporting, writing the live
// profile patch (or settings.yaml while dsh has not imported it yet), the
// credential store, and the refusals that keep the user's own YAML safe.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { runCliAsyncP, runCli, flat, hermeticEnv } from "./helpers.js";

let server, url, authServer, authUrl, anthServer, anthUrl, vlmServer, vlmUrl;
const homes = [];
before(async () => {
  server = http.createServer((q, s) => {
    if (q.url === "/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [
        { id: "qwen3.8-27b", context_length: 262144 },
        { id: "new-model", context_length: 32768 },
      ] }));
    } else { s.statusCode = 404; s.end("{}"); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/v1`;
  authServer = http.createServer((q, s) => {
    if (q.headers.authorization) { s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ data: [{ id: "m1" }] })); }
    else { s.statusCode = 401; s.end("{}"); }
  });
  await new Promise((r) => authServer.listen(0, "127.0.0.1", r));
  authUrl = `http://127.0.0.1:${authServer.address().port}/v1`;
  // an Anthropic-Messages endpoint: x-api-key + anthropic-version, and it
  // answers nothing to a bearer-token request
  anthServer = http.createServer((q, s) => {
    if (q.url.startsWith("/v1/models")) {
      if (q.headers["x-api-key"] !== "sk-ant" || !q.headers["anthropic-version"]) { s.statusCode = 401; s.end("{}"); return; }
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [
        { id: "claude-local", display_name: "Claude", context_window: 200000 },
        { id: "claude-haiku", max_input_tokens: 100000 },
      ] }));
      return;
    }
    s.statusCode = 404; s.end("{}");
  });
  await new Promise((r) => anthServer.listen(0, "127.0.0.1", r));
  anthUrl = `http://127.0.0.1:${anthServer.address().port}`;
});
after(() => { server.close(); authServer.close(); anthServer.close(); vlmServer?.close(); for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const homeWith = (files) => {
  const home = mkdtempSync(path.join(tmpdir(), "ps-dsh-"));
  homes.push(home);
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(home, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, content);
  }
  return home;
};
const inHome = (home, rel) => path.join(home, rel);
const read = (home, rel) => readFileSync(inHome(home, rel), "utf8");
const list = (home, args = []) => flat(runCli(home, ["list", ...args]));
const sync = async (home, args = []) => flat(await runCliAsyncP(home, ["sync", ...args]));
const add = async (home, args = []) => flat(await runCliAsyncP(home, ["add", "mm", url, ...args]));

const patchWith = (providers) => `# Your patch layer for this dsh profile.
- id: ui-settings
  name: "@deepseek-ai/dsh-ui-settings"
  config:
    theme: dark
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
${providers}`;
const m4maxBlock = (base) => `      m4max:
        displayName: M4 Max
        api: openai-completions
        baseURL: ${base}
        apiKeyEnv: M4MAX_API_KEY
        models:
          - id: qwen3.8-27b
            contextWindow: 4096
          - id: stale-model
            contextWindow: 1024
`;
const M4MAX = m4maxBlock("http://127.0.0.1:9/v1"); // list-only tests never probe
const WEB = ".dsh/profiles/web/cordis.patch.yml";
const STORE = ".dsh/.credentials.yaml";

test("an entry that tunes its catalog with modelOverrides is never given a models list", async () => {
  // dsh refuses modelOverrides beside a models list; writing one would take the
  // route out of every picker
  const block = `      catalog-route:
        api: openai-completions
        baseURL: ${url}
        modelOverrides:
          qwen3.8-27b:
            contextWindow: 99999
`;
  const home = homeWith({ [WEB]: patchWith(block) });
  const before = read(home, WEB);
  const s = await sync(home, ["--target", "dsh"]);
  assert.match(s, /catalog-route: the entry "catalog-route" tunes the installed catalog with modelOverrides/);
  const out = await add(home, []);
  assert.match(out, /dsh \S*cordis\.patch\.yml skipped — the entry "catalog-route" tunes the installed catalog/);
  assert.equal(read(home, WEB), before, "nothing was written");
  assert.equal(existsSync(inHome(home, STORE)), false, "no key was stored either");
});

test("an entry dsh already serves from a models list is still synced", async () => {
  const home = homeWith({ [WEB]: patchWith(
    `      listed:\n        api: openai-completions\n        baseURL: ${url}\n        models:\n          - id: stale\n            contextWindow: 8\n`) });
  const out = await sync(home, ["--target", "dsh", "--apply"]);
  assert.match(out, /APPLIED 3 change\(s\)/);
  assert.match(read(home, WEB), /- id: qwen3\.8-27b/);
});

test("sync: an anthropic-messages route is interrogated the way dsh does", async () => {
  const home = homeWith({ [WEB]: patchWith(
    `      anth:\n        api: anthropic-messages\n        baseURL: ${anthUrl}\n        apiKeyEnv: ANTH_API_KEY\n        models:\n          - id: old-model\n`) , [STORE]: "version: 1\nrefs:\n  ANTH_API_KEY: sk-ant\n" });
  const out = await sync(home, ["--target", "dsh", "--apply"]);
  assert.match(out, /anth \(anthropic, http:\/\/127\.0\.0\.1:\d+\): 2 on server, 1 in config/);
  assert.match(out, /APPLIED 3 change\(s\)/);
  const cfg = read(home, WEB);
  assert.match(cfg, /- id: claude-local\n\s+contextWindow: 200000\n/, "context_window is read");
  assert.match(cfg, /- id: claude-haiku\n\s+contextWindow: 100000\n/, "max_input_tokens is read");
  assert.doesNotMatch(cfg, /old-model/);
  assert.match(cfg, /api: anthropic-messages/, "the protocol is preserved");
});

test("sync: a route whose key cannot be read is not mistaken for an OpenAI 401", async () => {
  const home = homeWith({ [WEB]: patchWith(`      anth:\n        api: anthropic-messages\n        baseURL: ${anthUrl}\n        apiKeyEnv: ANTH_API_KEY\n        models: []\n`) });
  const out = await sync(home, ["--target", "dsh"]);
  assert.match(out, /AUTH 401 — its key is ANTH_API_KEY, which is not set here/);
});

test("sync: a protocol this build cannot interrogate is reported, not probed", async () => {
  const home = homeWith({ [WEB]: patchWith(`      odd:\n        api: aws-bedrock\n        baseURL: ${url}\n        models: []\n`) });
  const out = await sync(home, ["--target", "dsh"]);
  assert.match(out, /odd: dsh protocol "aws-bedrock" is not one this build can serve/);
});

test("add: an Anthropic-compatible endpoint is detected and gets api: anthropic-messages", async () => {
  const home = homeWith({ [WEB]: "# h\n[]\n" });
  const out = flat(await runCliAsyncP(home, ["add", "anth", anthUrl, "--key", "sk-ant", "--target", "dsh"]));
  assert.match(out, /note: the server answers the Anthropic Messages listing/);
  assert.match(out, /provider "anth" created \(2 models, key ref ANTH_API_KEY\)/);
  const cfg = read(home, WEB);
  assert.match(cfg, /api: anthropic-messages/);
  assert.match(cfg, /baseURL: http:\/\/127\.0\.0\.1:\d+\/v1\n/, "the /v1 the Anthropic wire protocol needs");
  assert.match(cfg, /- id: claude-local\n\s+contextWindow: 200000\n/);
  // and the entry it wrote is one dsh can serve: re-syncing finds no drift
  assert.match(await sync(home, ["--target", "dsh"]), /in sync/);
});

test("add: --key-env with an unset variable names the variable, not a bad key", async () => {
  const home = homeWith({ [WEB]: "# h\n[]\n" });
  await assert.rejects(
    () => runCliAsyncP(home, ["add", "anth", anthUrl, "--key-env", "PS_UNSET_VAR"]),
    /--key-env PS_UNSET_VAR is not set in this environment/,
  );
});

test("sync: a vision model's image input is declared, and nothing dsh cannot parse is", async () => {
  vlmServer = http.createServer((q, s) => {
    if (q.url === "/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [
        // llama.cpp reports the build's modalities in architecture.input_modalities
        { id: "vlm-12b", architecture: { input_modalities: ["text", "image"] } },
        { id: "audio-only", architecture: { input_modalities: ["text", "audio"] } },
      ] }));
      return;
    }
    s.statusCode = 404; s.end("{}");
  });
  await new Promise((r) => vlmServer.listen(0, "127.0.0.1", r));
  vlmUrl = `http://127.0.0.1:${vlmServer.address().port}/v1`;
  const home = homeWith({ [WEB]: patchWith(`      vlm:\n        api: openai-completions\n        baseURL: ${vlmUrl}\n        models:\n          - id: vlm-12b\n`) });
  const out = await sync(home, ["--target", "dsh", "--apply"]);
  assert.match(out, /~ input vlm-12b: \["text"\] -> \["text","image"\]/);
  const cfg = read(home, WEB);
  assert.match(cfg, /- id: vlm-12b\n\s+input:\n\s+- text\n\s+- image\n/);
  // dsh's model schema accepts exactly text and image, so an audio-only report
  // must leave the declaration out rather than write an input dsh rejects
  assert.match(cfg, /- id: audio-only\n/, "an audio-only report leaves the declaration out");
  assert.doesNotMatch(cfg, /- audio\n/, "dsh's model schema has no audio modality — it would take the model out of the picker");
  assert.equal((cfg.match(/input:/g) || []).length, 1, "declared once");
  // and a second run has nothing left to do
  assert.match(await sync(home, ["--target", "dsh"]), /in sync/);
});

test("list: dsh providers, key states and notes", () => {
  const home = homeWith({
    [WEB]: patchWith(M4MAX),
    [STORE]: "version: 1\nrefs:\n  M4MAX_API_KEY: sk-secret\n",
    ".dsh/settings.yaml.imported": "llm-pi-ai:\n  providers:\n",
  });
  const out = list(home, ["--target", "dsh"]);
  assert.match(out, /dsh \S*cordis\.patch\.yml \(profile web\)/);
  assert.match(out, /m4max\s+2 models\s+http:\/\/127\.0\.0\.1:9\/v1\s+key \(stored\)/);
  assert.match(out, /note: settings\.yaml\.imported exists/);
  assert.doesNotMatch(out, /opencode|hermes/);
});

test("list: an unset reference is named, not guessed", () => {
  const home = homeWith({ [WEB]: patchWith(M4MAX) });
  const out = list(home, ["--target", "dsh"]);
  assert.match(out, /no-key \(M4MAX_API_KEY unset here\)/);
});

test("list: disabled and env sources are shown", () => {
  const home = homeWith({ [WEB]: patchWith(M4MAX).replace("- id: llm-pi-ai\n", "- id: llm-pi-ai\n  disabled: true\n") });
  const out = list(home, ["--target", "dsh"]);
  assert.match(out, /note: the llm-pi-ai patch item is disabled/);
  // the launch environment wins over the store; the label names the variable
  const envOut = flat(runCli(home, ["list", "--target", "dsh"], { env: hermeticEnv(home, { M4MAX_API_KEY: "sk-env" }) }));
  assert.match(envOut, /key \(env M4MAX_API_KEY\)/);
});

test("list: dsh missing is reported as skipped, and other targets do not mention it", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": '{ "provider": {} }\n' });
  assert.match(list(home), /dsh \S*\.dsh: not found — skipped/);
  const out = list(home, ["--target", "opencode"]);
  assert.doesNotMatch(out, /dsh/);
});

test("sync: drift is reported and nothing is written without --apply", async () => {
  const home = homeWith({ [WEB]: patchWith(m4maxBlock(url)) });
  const before = read(home, WEB);
  const out = await sync(home, ["--target", "dsh"]);
  assert.match(out, /dsh \(\S*cordis\.patch\.yml \(profile web\)\): 1 provider\(s\)/);
  assert.match(out, /m4max \(\w+, http:\/\/127\.0\.0\.1:\d+\/v1\): 2 on server, 2 in config/);
  assert.match(out, /\+ new-model/);
  assert.match(out, /- stale-model \(no longer on server\)/);
  assert.match(out, /~ ctx qwen3\.8-27b: 4096 -> 262144/);
  assert.match(out, /3 change\(s\) pending — re-run with --apply to write/);
  assert.equal(read(home, WEB), before, "read-only run must not touch the file");
});

test("sync --apply: model drift is written, the rest of the file survives", async () => {
  const home = homeWith({ [WEB]: patchWith(m4maxBlock(url)) });
  const before = read(home, WEB);
  const out = await sync(home, ["--target", "dsh", "--apply"]);
  assert.match(out, /APPLIED 3 change\(s\)/);
  assert.match(out, /written:\n\s+dsh \S*cordis\.patch\.yml 3 change\(s\) in 1 provider\(s\)/);
  const after = read(home, WEB);
  assert.equal(after.slice(0, after.indexOf("    providers:")), before.slice(0, before.indexOf("    providers:")),
    "the ui-settings item and the header are byte-identical");
  assert.match(after, /- id: new-model\n\s+contextWindow: 32768\n/);
  assert.match(after, /- id: qwen3\.8-27b\n\s+contextWindow: 262144\n/);
  assert.doesNotMatch(after, /stale-model/);
  const baks = readdirSync(inHome(home, ".dsh/profiles/web")).filter((f) => f.includes(".bak-provider-sync-"));
  assert.equal(baks.length, 1, "a backup was kept");
  // a second run finds nothing left to do
  const again = await sync(home, ["--target", "dsh"]);
  assert.match(again, /in sync/);
});

test("sync: a server with no ctx writes no contextWindow", async () => {
  const noCtx = http.createServer((q, s) => {
    if (q.url === "/v1/models") { s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ data: [{ id: "bare-model" }] })); }
    else { s.statusCode = 404; s.end("{}"); }
  });
  await new Promise((r) => noCtx.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${noCtx.address().port}/v1`;
  const home = homeWith({ [WEB]: patchWith(`      p:\n        api: openai-completions\n        baseURL: ${base}\n        apiKeyEnv: P_API_KEY\n        models: []\n`) });
  try {
    const out = await sync(home, ["--target", "dsh", "--apply"]);
    assert.match(out, /APPLIED 1 change\(s\)/);
    const after = read(home, WEB);
    assert.match(after, /- id: bare-model\n/);
    assert.doesNotMatch(after, /contextWindow/);
  } finally { noCtx.close(); }
});

test("sync: offline and auth-failing servers are skipped, the rest continues", async () => {
  const home = homeWith({ [WEB]: patchWith(
    `      dead:\n        api: openai-completions\n        baseURL: http://127.0.0.1:9/v1\n        apiKeyEnv: DEAD_API_KEY\n        models: []\n` +
    `      locked:\n        api: openai-completions\n        baseURL: ${authUrl}\n        apiKeyEnv: NOPE_KEY\n        models: []\n` +
    m4maxBlock(url)) });
  const out = await sync(home, ["--target", "dsh"]);
  assert.match(out, /dead \(http:\/\/127\.0\.0\.1:9\/v1\): OFFLINE \(.*\) — skipped/);
  assert.match(out, /locked \(http:\/\/127\.0\.0\.1:\d+\/v1\): AUTH 401 — its key is NOPE_KEY, which is not set here/);
  assert.match(out, /\+ new-model/, "the reachable provider is still checked");
});

test("add: creates the llm-pi-ai item in the profile patch and stores the key", async () => {
  const home = homeWith({ [WEB]: "# Your patch layer.\n[]\n" });
  const out = await add(home, ["--key", "K1"]);
  assert.match(out, /opencode \S* skipped — opencode is not installed here/);
  assert.match(out, /dsh \S*cordis\.patch\.yml provider "mm" created \(2 models, key ref MM_API_KEY\)/);
  assert.match(out, /dsh-keys \S*\.credentials\.yaml key "MM_API_KEY" stored/);
  const cfg = read(home, WEB);
  assert.match(cfg, /- id: llm-pi-ai\n  name: "@deepseek-ai\/dsh-llm-pi-ai"\n  config:\n    providers:\n      mm:\n/);
  assert.match(cfg, /api: openai-completions/);
  assert.match(cfg, /baseURL: http:\/\/127\.0\.0\.1:\d+\/v1/);
  assert.match(cfg, /apiKeyEnv: MM_API_KEY/);
  assert.match(cfg, /- id: qwen3\.8-27b\n\s+contextWindow: 262144\n/);
  assert.equal(read(home, STORE), "version: 1\nrefs:\n  MM_API_KEY: K1\n");
  if (process.platform !== "win32") // process mode bits are POSIX-only
    assert.equal(statSync(inHome(home, STORE)).mode & 0o777, 0o600, "the store is owner-only");
});

test("add: re-running updates instead of duplicating and keeps the key", async () => {
  const home = homeWith({ [WEB]: "# h\n[]\n" });
  await add(home, ["--key", "K1"]);
  const out = await add(home, []);
  assert.match(out, /provider "mm" updated \(2 models, key ref MM_API_KEY\)/);
  assert.match(out, /dsh-keys \S* no change \(no key to store\)/);
  assert.match(read(home, WEB), /MM_API_KEY/);
  assert.equal(read(home, STORE), "version: 1\nrefs:\n  MM_API_KEY: K1\n", "the stored key is untouched");
  assert.equal((read(home, WEB).match(/providers:/g) || []).length, 1, "no duplicate item");
});

test("add: --key-env sets apiKeyEnv and never writes the store", async () => {
  const home = homeWith({ [WEB]: "# h\n[]\n" });
  const out = await add(home, ["--key-env", "DSH_TEST_KEY"]);
  assert.match(out, /key ref DSH_TEST_KEY\)/);
  assert.match(read(home, WEB), /apiKeyEnv: DSH_TEST_KEY/);
  assert.equal(existsSync(inHome(home, STORE)), false);
});

test("add: a server with no auth gets the dummy placeholder", async () => {
  const home = homeWith({ [WEB]: "# h\n[]\n" });
  const out = await add(home, []);
  assert.match(out, /no key known for MM_API_KEY — storing "dummy"/);
  assert.match(out, /dsh-keys \S* key "MM_API_KEY" set to "dummy"/);
  assert.equal(read(home, STORE), "version: 1\nrefs:\n  MM_API_KEY: dummy\n");
});

test("add: a config write failure removes the key it stored first", async () => {
  const home = homeWith({ [WEB]: "# h\n[]\n" });
  // a directory where atomicWrite wants its temp file makes the config write
  // fail after the credential store was already updated
  mkdirSync(inHome(home, WEB + ".tmp-provider-sync"));
  const out = await add(home, ["--key", "K1"]);
  assert.match(out, /dsh \S* skipped — cannot write/);
  assert.equal(existsSync(inHome(home, STORE)), false, "the key did not outlive the failed config write");
});

test("add: a config write failure restores the key the store already had", async () => {
  const home = homeWith({
    [WEB]: "# h\n[]\n",
    [STORE]: "version: 1\nrefs:\n  MM_API_KEY: OLD\n",
  });
  mkdirSync(inHome(home, WEB + ".tmp-provider-sync"));
  await add(home, ["--key", "K1"]);
  assert.equal(read(home, STORE), "version: 1\nrefs:\n  MM_API_KEY: OLD\n", "the previous key is back");
});

test("list: a route dsh authenticated by a stored record is not called keyless", () => {
  const home = homeWith({
    [WEB]: patchWith("      m4max:\n        displayName: M4 Max\n        api: openai-completions\n        baseURL: http://127.0.0.1:9/v1\n        models:\n          - id: qwen3.8-27b\n"),
    [STORE]: "version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/m4max:\n    kind: api-key\n    key: sk-record\n",
  });
  assert.match(list(home, ["--target", "dsh"]), /m4max\s+1 models\s+http:\/\/127\.0\.0\.1:9\/v1\s+key \(dsh sign-in record\)/);
});

test("list: a stored grant is reported as signed in, not as no key", () => {
  const home = homeWith({
    [WEB]: patchWith("      acme:\n        baseURL: http://127.0.0.1:9/v1\n        models: []\n"),
    [STORE]: "version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/acme:\n    kind: grant\n    payload:\n      type: oauth\n      token: x\n",
  });
  assert.match(list(home, ["--target", "dsh"]), /signed in by dsh, stored as a grant/);
});

test("sync: the record's key is the one the server is probed with", async () => {
  const home = homeWith({
    [WEB]: patchWith("      locked:\n        api: openai-completions\n        baseURL: " + authUrl + "\n        models:\n          - id: old\n            contextWindow: 1024\n"),
    [STORE]: "version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/locked:\n    kind: api-key\n    key: sk-record\n",
  });
  const out = await sync(home, ["--target", "dsh"]);
  assert.match(out, /locked \(\w+, http:\/\/127\.0\.0\.1:\d+\/v1\): 1 on server, 1 in config/);
  assert.doesNotMatch(out, /AUTH 401/);
  assert.match(out, /- old \(no longer on server\)/);
});

test("add: a record-authenticated route keeps dsh's own credential", async () => {
  const home = homeWith({
    [WEB]: patchWith(`      m4max:\n        displayName: M4 Max\n        api: openai-completions\n        baseURL: ${url}\n        models:\n          - id: qwen3.8-27b\n            contextWindow: 4096\n`),
    [STORE]: "version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/m4max:\n    kind: api-key\n    key: sk-record\n",
  });
  const out = await add(home, []);
  assert.match(out, /provider "m4max" updated \(2 models, key kept as dsh stored it\)/);
  assert.match(out, /kept the credential dsh stored for "m4max" \(llm-pi-ai\/m4max\)/);
  assert.match(out, /dsh-keys \S* no change \(no key to store\)/);
  const cfg = read(home, WEB);
  assert.doesNotMatch(cfg, /apiKeyEnv/, "naming a reference would override the stored record");
  assert.doesNotMatch(cfg, /dummy/);
  assert.equal(read(home, STORE), "version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/m4max:\n    kind: api-key\n    key: sk-record\n",
    "the record is byte-identical");
});

test("add: --key replaces a record-authenticated route on purpose", async () => {
  const home = homeWith({
    [WEB]: patchWith(`      m4max:\n        api: openai-completions\n        baseURL: ${url}\n        models: []\n`),
    [STORE]: "version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/m4max:\n    kind: api-key\n    key: sk-record\n",
  });
  const out = await add(home, ["--key", "K1"]);
  assert.match(out, /provider "m4max" updated \(2 models, key ref M4MAX_API_KEY\)/);
  assert.match(read(home, WEB), /apiKeyEnv: M4MAX_API_KEY/);
  assert.match(read(home, STORE), /M4MAX_API_KEY: K1/);
});

test("add: an existing settings.yaml is the surface until dsh imports it", async () => {
  const home = homeWith({
    ".dsh/settings.yaml": "ui-onboarding:\n  done: true\nllm-pi-ai:\n  providers:\n",
    [WEB]: "# h\n[]\n",
  });
  const out = await add(home, ["--key", "K1", "--target", "dsh"]);
  assert.match(out, /dsh \S*settings\.yaml provider "mm" created/);
  const s = read(home, ".dsh/settings.yaml");
  assert.match(s, /^ui-onboarding:\n  done: true\nllm-pi-ai:\n  providers:\n    mm:\n/);
  assert.equal(read(home, WEB), "# h\n[]\n", "the patch is not touched while settings.yaml exists");
  const l = list(home, ["--target", "dsh"]);
  assert.match(l, /settings\.yaml \(pre-0\.2 document\)/);
  assert.match(l, /note: settings\.yaml is the pre-0\.2 document/);
});

test("add --target dsh on a machine without dsh creates a profile-agnostic settings.yaml", async () => {
  const home = homeWith({ ".hermes/config.yaml": "custom_providers:\n" });
  const out = await add(home, ["--key", "K1", "--target", "dsh"]);
  assert.match(out, /hermes \S* skipped — not selected \(--target dsh\)/);
  assert.match(out, /dsh \S*settings\.yaml provider "mm" created/);
  const s = read(home, ".dsh/settings.yaml");
  assert.match(s, /^llm-pi-ai:\n  providers:\n    mm:\n/);
  assert.match(list(home, ["--target", "dsh"]), /settings\.yaml \(pre-0\.2 document\)/);
});

test("add: a comment inside the providers block is refused, not dropped", async () => {
  const doc = `llm-pi-ai:
  providers:
    # keep me
    p:
      models: []
`;
  const home = homeWith({ ".dsh/settings.yaml": doc });
  for (const extra of [[], ["--dry-run"]]) {
    await assert.rejects(() => add(home, ["--key", "K1", "--target", "dsh", ...extra]), (err) => {
      assert.equal(err.code, 1);
      assert.match(flat(err.stdout), /dsh \S* skipped — settings\.yaml: the llm-pi-ai provider block: line 3: a comment/);
      return true;
    });
  }
  assert.equal(read(home, ".dsh/settings.yaml"), doc, "the file is byte-identical");
});

test("a home-level cordis.patch.yml targeting llm-pi-ai wins and is never fought", async () => {
  const home = homeWith({
    [WEB]: patchWith(M4MAX),
    ".dsh/cordis.patch.yml": "- id: llm-pi-ai\n  config:\n    providers:\n      home:\n        models: []\n",
  });
  const l = list(home, ["--target", "dsh"]);
  assert.match(l, /note: \S*cordis\.patch\.yml targets llm-pi-ai too/);
  const s = await sync(home, ["--target", "dsh"]);
  assert.match(s, /a home-level patch wins over the profile's — skipped/);
});

test("flags: --profile picks the profile, conflicts and typos are refused", async () => {
  const home = homeWith({ [WEB]: "# h\n[]\n", ".dsh/profiles/other/cordis.patch.yml": "# other\n[]\n" });
  const out = await add(home, ["--key", "K1", "--target", "dsh", "--profile", "other"]);
  assert.match(out, /dsh \S*profiles[\\/]other[\\/]cordis\.patch\.yml provider "mm" created/);
  assert.equal(read(home, WEB), "# h\n[]\n", "web was not touched");
  await assert.rejects(() => add(home, ["--target", "dsh", "--profile", "nope"]), /no dsh profile "nope"/);
  await assert.rejects(() => add(home, ["--target", "opencode", "--profile", "other"]),
    /--profile is only for the dsh target/);
  await assert.rejects(() => add(home, ["--no-hermes", "--target", "dsh"]), /--no-hermes conflicts with --target dsh/);
  await assert.rejects(() => runCliAsyncP(home, ["sync", "--target", "dsh", "--provider", "x"]),
    /--provider is only for the opencode target/);
  await assert.rejects(() => runCliAsyncP(home, ["list", "--target", "hermes", "--profile", "web"]),
    /--profile is only for the dsh target/);
});

test("an OpenCode-only machine does not grow a dsh home", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": '{ "provider": {} }\n' });
  const out = await add(home, ["--key", "K1"]);
  assert.match(out, /dsh \S* skipped — dsh is not installed here/);
  assert.equal(existsSync(inHome(home, ".dsh")), false);
});

const geminiServer = (models) => http.createServer((q, s) => {
  if (q.url === "/v1beta/models" && q.headers["x-goog-api-key"] === "sk-g") {
    s.setHeader("content-type", "application/json");
    s.end(JSON.stringify({ models }));
  } else { s.statusCode = 401; s.end("{}"); }
});
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", r));

test("add --target all detects an Anthropic-only endpoint and writes just the dsh route", async () => {
  const oc = ".config/opencode/opencode.jsonc", hermes = ".hermes/config.yaml";
  const home = homeWith({ [WEB]: "# h\n[]\n", [oc]: "{}", [hermes]: "providers:\n" });
  const out = flat(await runCliAsyncP(home, ["add", "anth", anthUrl, "--key", "sk-ant", "--target", "all"]));
  assert.match(out, /note: the server answers the Anthropic Messages listing/);
  assert.match(out, /provider "anth" created/);
  assert.match(read(home, WEB), /api: anthropic-messages/);
  assert.match(out, /opencode .* skipped — .*anthropic-messages/);
  assert.match(out, /hermes .* skipped — .*anthropic-messages/);
  assert.equal(read(home, oc), "{}");
  assert.equal(read(home, hermes), "providers:\n");
});

test("add --target all detects a Gemini endpoint and writes the dsh route", async () => {
  const gem = geminiServer([
    { name: "models/gemini-x", inputTokenLimit: 123, supportedGenerationMethods: ["generateContent"] },
  ]);
  await listen(gem);
  try {
    const home = homeWith({ [WEB]: "# h\n[]\n" });
    const gemUrl = `http://127.0.0.1:${gem.address().port}/v1beta`;
    const out = flat(await runCliAsyncP(home, ["add", "gem", gemUrl, "--key", "sk-g", "--target", "all"]));
    assert.match(out, /google-generative-ai/);
    assert.match(read(home, WEB), /api: google-generative-ai/);
  } finally { gem.close(); }
});

test("add detects a Gemini endpoint and writes api: google-generative-ai", async () => {
  const gem = geminiServer([
    { name: "models/gemini-x", inputTokenLimit: 123, supportedGenerationMethods: ["generateContent"] },
    { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
  ]);
  await listen(gem);
  try {
    const home = homeWith({});
    const gemUrl = `http://127.0.0.1:${gem.address().port}/v1beta`;
    const out = flat(await runCliAsyncP(home, ["add", "gem", gemUrl, "--key", "sk-g", "--target", "dsh"]));
    assert.match(out, /google-generative-ai/, "the report names the protocol");
    const cfg = read(home, ".dsh/settings.yaml");
    assert.match(cfg, /api: google-generative-ai/);
    assert.match(cfg, /baseURL: http:\/\/127\.0\.0\.1:\d+\/v1beta/);
    assert.match(cfg, /- id: gemini-x\n\s+contextWindow: 123/);
    assert.doesNotMatch(cfg, /text-embedding-004/, "an embedding-only model is skipped");
  } finally { gem.close(); }
});

test("sync interrogates a google-generative-ai route with the Gemini listing", async () => {
  const gem = geminiServer([
    { name: "models/gemini-x", inputTokenLimit: 123, supportedGenerationMethods: ["generateContent"] },
  ]);
  await listen(gem);
  try {
    const gemUrl = `http://127.0.0.1:${gem.address().port}/v1beta`;
    const home = homeWith({ [WEB]: patchWith(
      `      gem:\n        api: google-generative-ai\n        baseURL: ${gemUrl}\n        apiKeyEnv: GEM_API_KEY\n        models:\n          - id: stale\n`),
      [STORE]: "version: 1\nrefs:\n  GEM_API_KEY: sk-g\n",
    });
    const out = await sync(home, ["--target", "dsh", "--apply"]);
    assert.match(out, /gem \(gemini, http:\/\/127\.0\.0\.1:\d+\/v1beta\): 1 on server, 1 in config/);
    assert.match(out, /APPLIED 2 change\(s\)/);
    const cfg = read(home, WEB);
    assert.match(cfg, /- id: gemini-x\n\s+contextWindow: 123/);
    assert.doesNotMatch(cfg, /stale/);
    assert.match(cfg, /api: google-generative-ai/, "the protocol is preserved");
  } finally { gem.close(); }
});

test("sync: a Gemini listing that only accepts ?key= is still interrogated", async () => {
  const gem = http.createServer((q, s) => {
    const u = new URL(q.url, "http://dsh");
    if (u.pathname === "/v1beta/models" && u.searchParams.get("key") === "sk-query" && !q.headers["x-goog-api-key"]) {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ models: [
        { name: "models/gemini-query", inputTokenLimit: 321, supportedGenerationMethods: ["generateContent"] },
      ] }));
    } else { s.statusCode = 401; s.end("{}"); }
  });
  await listen(gem);
  try {
    const gemUrl = `http://127.0.0.1:${gem.address().port}/v1beta`;
    const home = homeWith({
      [WEB]: patchWith(
        `      gem:\n        api: google-generative-ai\n        baseURL: ${gemUrl}\n        apiKeyEnv: GEM_API_KEY\n        models:\n          - id: stale\n`),
      [STORE]: "version: 1\nrefs:\n  GEM_API_KEY: sk-query\n",
    });
    const out = await sync(home, ["--target", "dsh"]);
    assert.match(out, /gem \(gemini, http:\/\/127\.0\.0\.1:\d+\/v1beta\): 1 on server, 1 in config/);
    assert.doesNotMatch(out, /AUTH 401/);
  } finally { gem.close(); }
});

test("a server value equal to dsh's 1M default is already in sync", async () => {
  const big = http.createServer((q, s) => {
    if (q.url === "/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [{ id: "big-model", context_length: 1000000 }] }));
    } else { s.statusCode = 404; s.end("{}"); }
  });
  await listen(big);
  try {
    const bigUrl = `http://127.0.0.1:${big.address().port}/v1`;
    const home = homeWith({ [WEB]: patchWith(
      `      big:\n        api: openai-completions\n        baseURL: ${bigUrl}\n        models:\n          - id: big-model\n`) });
    const out = await sync(home, ["--target", "dsh"]);
    assert.match(out, /in sync/);
    assert.doesNotMatch(out, /~ ctx big-model/);
  } finally { big.close(); }
});
