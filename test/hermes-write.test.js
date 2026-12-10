// hermes writes: entry creation, upsert-by-url, refusal to guess a layout.
// The module reads ~/.hermes/config.yaml from HOME at import time, so the
// tests point HOME at a temp dir and import dynamically afterwards.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pinHomeForImport } from "./helpers.js";

const home = mkdtempSync(path.join(tmpdir(), "ps-hermes-"));
pinHomeForImport(home);
const { HERMES_CFG, hermesUpsert } = await import("../bin/provider-sync.js");
const { parseHermes, parseHermesProviders } = await import("../lib/hermes-yaml.js");

const MODELS = [
  { id: "IY/Qwen3.8-27B-262Kctx", ctx: 262144 },
  { id: "tiny", ctx: null },
];
const write = (text) => { mkdirSync(path.dirname(HERMES_CFG), { recursive: true }); writeFileSync(HERMES_CFG, text); };
const read = () => readFileSync(HERMES_CFG, "utf8");
const BASE = `model:
  default: x

# must survive
custom_providers:
  - name: Existing
    base_url: http://127.0.0.1:8080/v1
    api_key: dummy
    models:
      gemma-4-12b-it:
        context_length: 131072

trailing_key:
  keep: me
`;

before(() => write(BASE));
after(() => rmSync(home, { recursive: true, force: true }));

test("creates an entry, keeping comments and other sections", () => {
  const r = hermesUpsert({ name: "New One", base: "http://10.0.0.5:64980/v1", key: "sk-1", model: "tiny", models: MODELS, dryRun: false });
  assert.equal(r.status, "created");
  const out = read();
  assert.match(out, /# must survive/);
  assert.match(out, /trailing_key:/);
  assert.match(out, /- name: New One\n {4}base_url: http:\/\/10\.0\.0\.5:64980\/v1\n {4}api_key: sk-1/);
  assert.match(out, / {4}models_discovered: true/);
  assert.doesNotMatch(out, /},/); // no stray comma — we write yaml, not json
});

test("writes dummy as the key when the server needs none", () => {
  write(BASE);
  hermesUpsert({ name: "NoAuth", base: "http://10.0.0.6:64980/v1", key: null, model: "tiny", models: MODELS, dryRun: false });
  assert.match(read(), /api_key: dummy/);
});

test("matches by base url so re-running updates instead of duplicating", () => {
  write(BASE);
  hermesUpsert({ name: "First", base: "http://10.0.0.7:64980/v1", key: "k1", model: "tiny", models: MODELS, dryRun: false });
  hermesUpsert({ name: "Second", base: "http://10.0.0.7:64980/v1", key: "k2", model: "tiny", models: MODELS, dryRun: false });
  const out = read();
  assert.equal(out.match(/http:\/\/10\.0\.0\.7:64980/g).length, 1, "url appears once");
  assert.match(out, /api_key: k2/, "key updated on the existing entry");
  assert.doesNotMatch(out, /- name: Second/);
});

test("an {env:VAR} key becomes key_env, never the opencode reference", () => {
  write(BASE);
  const r = hermesUpsert({ name: "EnvRef", base: "http://10.0.0.11:64980/v1", key: "{env:MY_KEY}", model: "tiny", models: MODELS, dryRun: false });
  assert.equal(r.status, "created");
  const out = read();
  assert.match(out, /key_env: MY_KEY/);
  assert.match(out, /api_key: dummy/);
  assert.doesNotMatch(out, /\{env:/, "the opencode-specific reference must not leak into hermes");
});

test("switching an entry to key_env clears the literal key that would shadow it", () => {
  write(BASE);
  hermesUpsert({ name: "Existing", base: "http://127.0.0.1:8080/v1", key: "old-secret", model: "tiny", models: MODELS, dryRun: false });
  assert.match(read(), /api_key: old-secret/);
  hermesUpsert({ name: "Existing", base: "http://127.0.0.1:8080/v1", key: "{env:MY_KEY}", model: "tiny", models: MODELS, dryRun: false });
  const out = read();
  assert.match(out, /key_env: MY_KEY/);
  assert.match(out, /api_key: dummy/);
  assert.doesNotMatch(out, /old-secret/);
});

test("localhost and 127.0.0.1 are the same server, so no duplicate appears", () => {
  write(BASE);
  hermesUpsert({ name: "Localhost", base: "http://localhost:8080/v1", key: null, model: "tiny", models: MODELS, dryRun: false });
  const r = hermesUpsert({ name: "Loopback", base: "http://127.0.0.1:8080/v1", key: null, model: "tiny", models: MODELS, dryRun: false });
  assert.equal(r.status, "updated");
  assert.equal(r.name, "Existing", "the existing entry is reused, not renamed");
  assert.equal(read().match(/base_url: http:\/\/127\.0\.0\.1:8080\/v1/g).length, 1);
});

test("dryRun reports the plan without touching the file", () => {
  write(BASE);
  const before = read();
  const r = hermesUpsert({ name: "Ghost", base: "http://10.0.0.9:64980/v1", key: "k", model: "tiny", models: MODELS, dryRun: true });
  assert.equal(r.status, "created");
  assert.equal(read(), before);
  assert.doesNotMatch(read(), /Ghost/);
});

test("refuses to append next to list items it does not understand", () => {
  write("custom_providers:\n  - opaque: 1\n    x: 2\n");
  const before = read();
  const r = hermesUpsert({ name: "Nope", base: "http://10.0.0.8:64980/v1", key: null, model: "tiny", models: MODELS, dryRun: false });
  assert.equal(r.status, "unparsed");
  assert.equal(read(), before);
});

test("does not rewrite a disabled entry", () => {
  write(`providers:
  off:
    api: http://10.0.0.12:64980/v1
    enabled: false
    default_model: old
    models:
      - old
`);
  const before = read();
  const r = hermesUpsert({ name: "Off", base: "http://10.0.0.12:64980/v1", key: "new-key", model: "tiny", models: MODELS, dryRun: false });
  assert.equal(r.status, "disabled");
  assert.match(r.why, /disabled/);
  assert.equal(read(), before, "the disabled entry is byte-identical");
});

test("reports a missing hermes install instead of failing", () => {
  rmSync(HERMES_CFG);
  const r = hermesUpsert({ name: "X", base: "http://10.0.0.4:1/v1", key: null, model: null, models: MODELS, dryRun: false });
  assert.equal(r.status, "absent");
  assert.equal(existsSync(HERMES_CFG), false);
});

test("a config with neither section gets the modern providers: mapping", () => {
  // Hermes defaults `providers: {}` (config v12+) and migrates a
  // `custom_providers:` list into it, so that is what a fresh entry creates
  write("model:\n  default: x\n");
  const r = hermesUpsert({ name: "X", keyName: "x", base: "http://10.0.0.4:1/v1", key: null, model: null, models: MODELS, dryRun: false });
  assert.equal(r.status, "created");
  assert.match(read(), /^model:\n  default: x\n\nproviders:\n  x:\n    name: X\n    api: http:\/\/10\.0\.0\.4:1\/v1\n/);
  assert.equal(parseHermesProviders(read()).entries.length, 1);
});

test("an empty inline models: {} is expanded, in both surfaces", () => {
  // `models: {}` is how Hermes' own dumper spells an empty catalog
  for (const [doc, reparse] of [
    [`custom_providers:\n  - name: E\n    base_url: http://10.0.0.14:64980/v1\n    api_key: dummy\n    models: {}\n`, parseHermes],
    [`providers:\n  e:\n    name: E\n    base_url: http://10.0.0.14:64980/v1\n    api_key: dummy\n    models: {}\n`, parseHermesProviders],
  ]) {
    write(doc);
    const r = hermesUpsert({ name: "E", base: "http://10.0.0.14:64980/v1", key: "k", model: "tiny", models: MODELS, dryRun: false });
    assert.equal(r.status, "updated");
    const out = read();
    assert.doesNotMatch(out, /models: \{\}/, "the inline mapping is gone");
    assert.equal((out.match(/^\s*models:$/gm) || []).length, 1, "one models key");
    assert.equal(reparse(out).entries.length, 1);
    assert.deepEqual(reparse(out).entries[0].models.map((m) => m.id), ["IY/Qwen3.8-27B-262Kctx", "tiny"]);
    assert.match(out, /context_length: 262144/);
  }
});

test("a mapping entry with no models block gets one, fields in place", () => {
  write(`providers:
  h1:
    base_url: http://10.0.0.12:64980/v1
    name: No models yet
`);
  const r = hermesUpsert({ name: "No models yet", base: "http://10.0.0.12:64980/v1", key: "k", model: "tiny", models: MODELS, dryRun: false });
  assert.equal(r.status, "updated");
  const out = read();
  assert.match(out, /^providers:\n {2}h1:\n {4}base_url: http:\/\/10\.0\.0\.12:64980\/v1\n {4}api_key: k\n {4}default_model: tiny\n {4}name: No models yet\n {4}models:\n/m,
    "the key goes next to base_url and the rest of the entry keeps its order");
  assert.match(out, / {4}default_model: tiny\n/, "an entry with no model field gets the canonical v12 name");
  assert.match(out, / {6}IY\/Qwen3\.8-27B-262Kctx:\n {8}context_length: 262144\n/);
  assert.match(out, / {4}models_discovered: true/);
  const entries = parseHermesProviders(out).entries;
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].models.map((m) => m.id), ["IY/Qwen3.8-27B-262Kctx", "tiny"]);
});

test("an entry written on one line in the mapping is refused, not split", () => {
  const doc = "providers:\n  h1: {name: x, base_url: 'http://10.0.0.13:64980/v1'}\n";
  write(doc);
  const r = hermesUpsert({ name: "x", base: "http://10.0.0.13:64980/v1", key: "k", model: null, models: MODELS, dryRun: false });
  assert.equal(r.status, "unparsed");
  assert.match(r.why, /written on one line/);
  assert.equal(read(), doc, "the file is byte-identical");
});

test("preserves CRLF line endings", () => {
  write(BASE.replace(/\n/g, "\r\n"));
  hermesUpsert({ name: "Win", base: "http://10.0.0.3:64980/v1", key: "k", model: "tiny", models: MODELS, dryRun: false });
  assert.equal(read().includes("\r\n"), true);
  assert.equal(/[^\r]\n/.test(read()), false, "no bare LF was introduced");
});

test("keeps a rotating backup of the previous file", () => {
  write(BASE);
  for (const port of [2, 5, 6, 7])
    hermesUpsert({ name: "Bak" + port, base: `http://10.0.0.${port}:64980/v1`, key: "k", model: "tiny", models: MODELS, dryRun: false });
  const baks = readdirSync(path.dirname(HERMES_CFG)).filter((f) => f.startsWith("config.yaml.bak-provider-sync-"));
  assert.equal(baks.length, 3, "only the last 3 backups are kept");
  assert.equal(baks.join(), baks.sort().join(), "backups sorted oldest-first by name");
});
test("a canonical v12 entry keeps api/default_model and its models list", () => {
  write(`providers:
  ollama-launch:
    api: http://127.0.0.1:11434/v1
    default_model: qwen3.6:35b-a3b-coding-nvfp4
    models:
      - qwen3.6:35b-a3b-coding-nvfp4
      - qwen3.6:27b-coding-nvfp4
    name: Ollama
`);
  const r = hermesUpsert({
    name: "Ollama", base: "http://127.0.0.1:11434/v1", key: null,
    model: "qwen3.6:35b-a3b-coding-nvfp4",
    models: [{ id: "qwen3.6:35b-a3b-coding-nvfp4", ctx: 262144 }, { id: "new-model", ctx: null }],
    dryRun: false,
  });
  assert.equal(r.status, "updated");
  const out = read();
  assert.match(out, /api: http:\/\/127\.0\.0\.1:11434\/v1/);
  assert.doesNotMatch(out, /base_url:/, "the entry's own spelling survives");
  assert.match(out, /default_model: qwen3\.6:35b-a3b-coding-nvfp4/);
  assert.doesNotMatch(out, /^ {4}model:/m, "no second model field appears");
  assert.match(out, / {4}models:\n {6}- id: qwen3\.6:35b-a3b-coding-nvfp4\n {8}context_length: 262144\n {6}- new-model\n/);
  assert.equal(parseHermesProviders(out).entries[0].modelsShape, "list");
});

test("a models mapping stays a mapping when it is rewritten", () => {
  write(`providers:
  h1:
    api: http://10.0.0.12:64980/v1
    default_model: tiny
    models:
      old: {}
`);
  const r = hermesUpsert({ name: "H1", base: "http://10.0.0.12:64980/v1", key: "k", model: "tiny", models: MODELS, dryRun: false });
  assert.equal(r.status, "updated");
  const out = read();
  assert.match(out, / {4}models:\n {6}IY\/Qwen3\.8-27B-262Kctx:\n {8}context_length: 262144\n {6}tiny: \{\}\n/);
  assert.equal(parseHermesProviders(out).entries[0].modelsShape, "map");
});

test("add --model updates default_model of an existing canonical entry", () => {
  write(`providers:
  p:
    api: http://10.0.0.20:64980/v1
    default_model: old
    models:
      - old
      - new
`);
  const r = hermesUpsert({ name: "P", base: "http://10.0.0.20:64980/v1", key: "k", model: "new", models: [{ id: "old", ctx: null }, { id: "new", ctx: null }], dryRun: false });
  assert.equal(r.status, "updated");
  assert.match(read(), /default_model: new\n/);
  assert.doesNotMatch(read(), /default_model: old\n/);
});

test("a new providers entry uses the canonical v12 field names", () => {
  write("model:\n  default: x\n");
  const r = hermesUpsert({ name: "Canon", keyName: "canon", base: "http://10.0.0.21:64980/v1", key: "k", model: "tiny", models: MODELS, dryRun: false });
  assert.equal(r.status, "created");
  const out = read();
  assert.match(out, /^ {2}canon:\n {4}name: Canon\n {4}api: http:\/\/10\.0\.0\.21:64980\/v1\n {4}api_key: k\n {4}default_model: tiny\n/m);
  assert.doesNotMatch(out, /base_url:/);
  assert.doesNotMatch(out, /^ {4}model:/m);
});

test("a canonical entry in the legacy list keeps its api/default_model spelling", () => {
  write(`custom_providers:
  - name: Canon
    api: http://10.0.0.22:64980/v1
    default_model: old
    models:
      - old
`);
  const r = hermesUpsert({ name: "Canon", base: "http://10.0.0.22:64980/v1", key: null, model: "new", models: [{ id: "old", ctx: null }, { id: "new", ctx: null }], dryRun: false });
  assert.equal(r.status, "updated");
  const out = read();
  assert.match(out, /api: http:\/\/10\.0\.0\.22:64980\/v1/);
  assert.match(out, /default_model: new/);
  assert.doesNotMatch(out, /base_url:|^\s+model:/m);
  assert.match(out, / {6}- old\n {6}- new\n/);
});

const update = (overrides = {}) => hermesUpsert({
  name: "server", keyName: "server", base: "http://new/v1", model: "tiny", models: MODELS, ...overrides,
});

test("add expands the existing empty root providers mapping in place", () => {
  write("model:\n  default: untouched\nproviders: {}  # routes\nother: value\n");
  assert.equal(update().status, "created");
  const out = read();
  assert.equal((out.match(/^providers:/gm) || []).length, 1);
  assert.match(out, /^model:\n  default: untouched\nproviders:  # routes\n  server:\n/);
  assert.ok(out.endsWith("other: value\n"));
});

test("add reuses an empty legacy list and refuses a nonempty inline list", () => {
  write("custom_providers: []  # routes\nmodel:\n  provider: untouched\n");
  assert.equal(update().form, "list");
  assert.match(read(), /^custom_providers:  # routes\n  - name: server/);
  assert.ok(read().endsWith("model:\n  provider: untouched\n"));
  const inline = "custom_providers: [{name: server, base_url: http://old/v1}]\n";
  write(inline);
  assert.equal(update().status, "layout");
  assert.equal(read(), inline);
});

test("an inline nonempty providers mapping refuses append in the preview and the write", () => {
  const doc = "providers: {existing: {api: http://old/v1}}\nmodel:\n  default: untouched\n";
  write(doc);
  for (const dryRun of [true, false]) {
    const r = update({ dryRun });
    assert.equal(r.status, "layout");
    assert.match(r.why, /providers:/);
    assert.equal(read(), doc);
  }
});

test("a previous duplicate providers header is refused instead of writing to a shadowed mapping", () => {
  const doc = "providers: {}\nmodel:\n  default: untouched\nproviders:\n  existing:\n    api: http://old/v1\n";
  write(doc);
  for (const dryRun of [true, false]) {
    assert.equal(update({ dryRun }).status, "layout");
    assert.equal(read(), doc);
  }
});

test("add reuses a moved provider by id and keeps each surface's endpoint spelling and unmanaged fields", () => {
  const unmanaged = "    capabilities:\n      tools: true\n    free_only: false\n";
  write(`model:\n  default: untouched\nproviders:\n  server:\n    name: My route\n    url: http://old/v1\n${unmanaged}`
    + "custom_providers:\n- base_url: http://old/v1\n  name: server\n  discover_models: false\n");
  assert.equal(update({ dryRun: true }).status, "updated");
  assert.equal(update().status, "updated");
  const out = read();
  assert.equal((out.match(/^  server:$/gm) || []).length, 1);
  assert.ok(out.startsWith("model:\n  default: untouched\nproviders:\n  server:\n    name: My route\n    url: http://new/v1\n"));
  assert.ok(out.includes(unmanaged));
  assert.ok(out.includes("- base_url: http://new/v1\n"));
  assert.ok(out.includes("  discover_models: false\n"));
  assert.doesNotMatch(out, /http:\/\/old/);
});

test("a moved provider cannot bypass a disabled or flow-style entry with the same id", () => {
  for (const [status, doc] of [
    ["disabled", "providers:\n  server:\n    api: http://old/v1\n    enabled: false # do not modify\n"],
    ["flow", "custom_providers:\n- {name: server, base_url: http://old/v1}\n"],
  ]) {
    write(doc);
    for (const dryRun of [true, false]) {
      assert.equal(update({ dryRun }).status, status);
      assert.equal(read(), doc);
    }
  }
});

test("an empty provider entry can acquire fields without a duplicate key or a dangling inline mapping", () => {
  write("providers:\n  server: {}\n");
  assert.equal(update().status, "updated");
  const out = read();
  assert.equal((out.match(/^  server:/gm) || []).length, 1);
  assert.match(out, /^providers:\n  server:\n/);
  assert.equal(parseHermesProviders(out).entries[0].base_url, "http://new/v1");
});

test("replacing indentless model rows leaves no stale items and preserves adjacent provider fields", () => {
  const rows = "models:\n    - id: stale\n      context_length: 128\n    - other\n    models_discovered: false\n";
  write(`providers:\n  server:\n    api: http://new/v1\n    ${rows}    free_only: true\n`
    + `custom_providers:\n  - name: legacy\n    base_url: http://new/v1\n    ${rows}    discover_models: false\n`);
  assert.equal(update({ model: "@cf/test", models: [{ id: "@cf/test", ctx: 512 }] }).status, "updated");
  const out = read();
  assert.doesNotMatch(out, /stale|other/);
  const newRows = 'models:\n    - id: "@cf/test"\n      context_length: 512\n    models_discovered: true\n';
  assert.ok(out.includes(newRows + "    free_only: true\n"));
  assert.ok(out.includes(newRows + "    discover_models: false\n"));
});

test("emptying a catalog emits an empty collection of its own shape instead of YAML null", () => {
  for (const [header, models, empty] of [
    ["providers:\n  server:\n    api:", "\n      - old", "[]"],
    ["custom_providers:\n  - name: server\n    base_url:", "\n      old: {}", "{}"],
    ["providers:\n  server:\n    api:", " []", "[]"],
    ["custom_providers:\n  - name: server\n    base_url:", " {}", "{}"],
  ]) {
    write(`${header} http://new/v1\n    models:${models}\n`);
    assert.equal(update({ model: null, models: [] }).status, "updated");
    assert.ok(read().includes(`    models: ${empty}\n`));
  }
});

test("new entries with no visible models get an empty mapping on both surfaces", () => {
  for (const doc of ["providers:\n", "custom_providers:\n"]) {
    write(doc);
    assert.equal(update({ model: null, models: [] }).status, "created");
    assert.match(read(), /^    models: \{\}$/m);
  }
});

test("add retains each cached context where the incoming catalog has none", () => {
  write("providers:\n  server:\n    api: http://new/v1\n    models:\n      tiny: {context_length: 8192}\n"
    + "custom_providers:\n- name: legacy\n  api: http://new/v1\n  models:\n    - id: tiny\n      context_length: 512\n");
  assert.equal(update().status, "updated");
  assert.deepEqual(parseHermesProviders(read()).entries[0].models.map((m) => m.ctx), [262144, 8192]);
  assert.deepEqual(parseHermes(read()).entries[0].models.map((m) => m.ctx), [262144, 512]);
});

test("updating dash-line fields in place keeps their comments and produces exactly one key", () => {
  for (const [field, before, after] of [
    ["default_model", '"old # model"', "tiny"], ["api_key", "old-key", "new-key"], ["models_discovered", "false", "true"],
  ]) {
    write(`custom_providers:\n- ${field}: ${before}  # note\n  api: http://new/v1\n  name: server\n  models: {}\n`);
    assert.equal(update({ key: "new-key" }).status, "updated");
    const out = read();
    assert.ok(out.includes(`- ${field}: ${after}  # note\n`));
    assert.equal((out.match(new RegExp(`^(?:- |  )${field}:`, "gm")) || []).length, 1);
  }
});

test("a dry-run add reports the same refusal as a write for either unsupported list layout", () => {
  for (const [doc, status] of [
    ["custom_providers:\n- opaque: 1\n  other: 2\n", "unparsed"],
    ["custom_providers:\n-   name: different\n    api: http://old/v1\n", "layout"],
  ]) {
    write(doc);
    const preview = update({ dryRun: true });
    assert.equal(preview.status, status);
    assert.deepEqual(update(), preview);
    assert.equal(read(), doc);
  }
});

test("add refuses an unreadable provider's id even when the legacy list is usable", () => {
  const doc = "providers:\n  server: {api: http://old/v1}\ncustom_providers:\n- name: different\n  api: http://other/v1\n";
  write(doc);
  for (const dryRun of [true, false]) {
    assert.equal(update({ dryRun }).status, "unparsed");
    assert.equal(read(), doc);
  }
});

test("add refuses a legacy inline model catalog instead of inserting a duplicate models field", () => {
  const doc = "custom_providers:\n- name: server\n  api: http://new/v1\n  models: {tiny: {context_length: 4096}}\n";
  write(doc);
  for (const dryRun of [true, false]) {
    const r = update({ dryRun });
    assert.equal(r.status, "unparsed");
    assert.equal(read(), doc);
  }
});

test("cached context in a four-space PyYAML model mapping survives an add without live context", () => {
  write("providers:\n    server:\n        api: http://new/v1\n        models:\n"
    + "            tiny:\n                context_length: 4096 # local fallback\n");
  assert.equal(update().status, "updated");
  assert.match(read(), /            tiny:\n                context_length: 4096\n/);
});

test("a clean legacy list does not let add bypass an opaque root providers mapping", () => {
  const doc = "providers: {server: {api: http://old/v1, enabled: false}}\ncustom_providers:\n";
  write(doc);
  for (const dryRun of [true, false]) {
    assert.equal(update({ dryRun }).status, "layout");
    assert.equal(read(), doc);
  }
});

test("a read-only copy at the same endpoint does not prevent updating a writable sibling", () => {
  const locked = "- {name: locked, base_url: http://new/v1, models: {old: {}}}\n";
  write("custom_providers:\n" + locked + "- name: server\n  base_url: http://new/v1\n  models: {}\n");
  assert.equal(update({ dryRun: true }).status, "updated");
  assert.equal(update().status, "updated");
  assert.ok(read().startsWith("custom_providers:\n" + locked));
  assert.deepEqual(parseHermes(read()).entries[1].models.map((m) => m.id), ["IY/Qwen3.8-27B-262Kctx", "tiny"]);
});

test("a comment between indentless legacy model rows refuses the whole catalog edit", () => {
  for (const indent of ["", "  ", "    "]) {
    const doc = "custom_providers:\n- name: server\n  api: http://new/v1\n  models:\n"
      + `  - keep\n${indent}# keep this note\n  - id: tiny\n    context_length: 8192\n  free_only: true\n`;
    write(doc);
    for (const dryRun of [true, false]) {
      const result = update({ dryRun });
      assert.equal(result.status, "unparsed");
      assert.match(result.why, /comment/);
      assert.equal(read(), doc);
    }
  }
});

test("fields beyond a provider-header-aligned comment are updated in place", () => {
  const tail = "# next section\nother: value\n";
  write("custom_providers:\n- name: server\n  api: http://new/v1\n# route settings\n"
    + "  model: old\n  models: {}\n  models_discovered: false\n" + tail);
  assert.equal(update().status, "updated");
  const out = read();
  assert.match(out, /# route settings\n  model: tiny\n  models:\n/);
  assert.equal((out.match(/^  model:/gm) || []).length, 1);
  assert.equal((out.match(/^  models_discovered: true$/gm) || []).length, 1);
  assert.ok(out.endsWith(tail));
});

test("an ambiguous legacy name cannot move multiple endpoints", () => {
  const doc = "custom_providers:\n- name: Personal\n  api: http://west/v1\n- name: Personal\n  api: http://east/v1\n";
  write(doc);
  for (const keyName of ["Personal", "src"]) {
    const result = update({ keyName, name: "Personal" });
    assert.equal(result.status, "layout");
    assert.match(result.why, /different (?:URLs|endpoints)/);
    assert.equal(read(), doc);
  }
});

test("PyYAML-escaped model ids keep their cached contexts when add has no live context", () => {
  write('providers:\n  server:\n    api: http://new/v1\n    models:\n      "caf\\xE9": {context_length: 8192}\n'
    + 'custom_providers:\n- name: server\n  api: http://new/v1\n  models:\n  - id: "caf\\xE9"\n    context_length: 512\n');
  assert.equal(update({ model: "café", models: [{ id: "café", ctx: null }] }).status, "updated");
  const out = read();
  assert.match(out, /      "café":\n        context_length: 8192\n/);
  assert.match(out, /  - id: "café"\n    context_length: 512\n/);
});
