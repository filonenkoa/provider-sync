// remove/restore: providers and single models, across both OpenCode shapes and
// both Hermes surfaces, with tombstones so a later `sync` cannot resurrect a
// deliberately deleted model.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { runCli, runCliAsyncP, flat } from "./helpers.js";

let server, url;
const homes = [];

before(async () => {
  server = http.createServer((q, s) => {
    if (q.url === "/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [{ id: "m1", context_length: 4096 }, { id: "m2", context_length: 8192 }] }));
      return;
    }
    s.statusCode = 404;
    s.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => { server.close(); for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const homeWith = (files) => {
  const home = mkdtempSync(path.join(tmpdir(), "ps-remove-"));
  homes.push(home);
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(home, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, content);
  }
  return home;
};
const read = (home, rel) => readFileSync(path.join(home, rel), "utf8");
const statePath = (home) => path.join(home, ".config/provider-sync/state.json");
const state = (home) => JSON.parse(read(home, ".config/provider-sync/state.json"));
const runFail = (home, args) => {
  try { runCli(home, args); }
  catch (e) { return { status: e.status, out: String(e.stdout || "") + String(e.stderr || "") }; }
  assert.fail(`expected provider-sync ${args.join(" ")} to fail`);
};

const OC = (top = "") => `{
  ${top}"provider": {
    "keepme": { "models": { "m1": {} }, "options": { "baseURL": "${url}" } },
    "dropme": { "models": { "m1": {}, "m2": {} }, "options": { "baseURL": "${url}" } }
  }
}
`;
const HERMES = (top = "") => `${top}providers:
  keep:
    api: ${url}
    default_model: m1
    models:
      - m1
  dropme:
    api: ${url}
    default_model: m1
    models:
      - m1
      - m2
custom_providers:
  - name: keep
    base_url: ${url}
    model: m1
    models:
      m1: {}
  - name: dropme
    base_url: ${url}
    model: m1
    models:
      m1: {}
      m2: {}
`;

test("remove --apply deletes the provider from both OpenCode shapes and both Hermes surfaces", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC(), ".hermes/config.yaml": HERMES() });
  const out = flat(runCli(home, ["remove", "dropme", "--apply"]));
  assert.match(out, /removed/);
  const oc = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.equal(oc.provider.dropme, undefined);
  assert.ok(oc.provider.keepme, "other providers survive");
  const h = read(home, ".hermes/config.yaml");
  assert.doesNotMatch(h, /dropme/, "both surfaces are cleaned");
  assert.match(h, /keep/);
  assert.equal(existsSync(statePath(home)), false, "a provider tombstone is not needed");
});

test("remove keeps a section header when an unparsed item still follows it", () => {
  // collapsing the header to `custom_providers: []` while an indented item
  // remains writes invalid YAML; the unparsed item must keep the block form
  const home = homeWith({
    ".hermes/config.yaml": `custom_providers:
  - name: good
    base_url: http://good/v1
    models:
      m1: {}
  - weird_key: 1
    other: 2
`,
  });
  const out = flat(runCli(home, ["remove", "good", "--target", "hermes", "--apply"]));
  assert.match(out, /hermes\s+removed 1 entry/);
  const h = read(home, ".hermes/config.yaml");
  assert.doesNotMatch(h, /custom_providers: \[\]/);
  assert.match(h, /custom_providers:\n {2}- weird_key: 1\n {4}other: 2/);
});

test("remove still removes a parsed providers entry when a sibling is unparseable", () => {
  const home = homeWith({
    ".hermes/config.yaml": `providers:
  good:
    api: http://good/v1
    default_model: m1
    models:
      - m1
  bad:
    api: http://bad/v1
    models: {x: 1}
`,
  });
  const out = flat(runCli(home, ["remove", "good", "--target", "hermes", "--apply"]));
  assert.match(out, /hermes\s+removed 1 entry/);
  const h = read(home, ".hermes/config.yaml");
  assert.doesNotMatch(h, /^ {2}good:/m);
  assert.match(h, /^ {2}bad:\n {4}api: http:\/\/bad\/v1\n {4}models: \{x: 1\}/m);
});

test("remove refuses an unparseable requested entry instead of claiming success", () => {
  const home = homeWith({
    ".hermes/config.yaml": `providers:
  bad:
    api: http://bad/v1
    models: {x: 1}
`,
  });
  const before = read(home, ".hermes/config.yaml");
  const bad = runFail(home, ["remove", "bad", "--target", "hermes", "--apply"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.out, /hermes.*entry "bad" skipped — .*inline value/);
  assert.equal(read(home, ".hermes/config.yaml"), before, "nothing was written");
});

test("remove reports an opaque root providers mapping and cannot tombstone a model inside it", () => {
  const file = ".hermes/config.yaml";
  const text = `providers: {office: {api: "${url}", models: {m1: {}}}}\n`;
  const home = homeWith({ [file]: text });
  const refused = runFail(home, ["remove", "office", "--model=m1", "--target=hermes", "--apply"]);
  assert.match(refused.out, /hermes.*skipped.*providers:/);
  assert.equal(read(home, file), text);
  assert.equal(existsSync(statePath(home)), false);
});

test("removing the last Hermes entry keeps the empty collection and its header comment", () => {
  const file = ".hermes/config.yaml";
  const home = homeWith({ [file]: `providers:  # local routes\n  p:\n    api: ${url}\n` });
  runCli(home, ["remove", "p", "--target=hermes", "--apply"]);
  assert.equal(read(home, file), "providers: {}  # local routes\n");
});

test("an opaque Hermes surface does not roll back removal from a writable sibling", () => {
  const file = ".hermes/config.yaml";
  const fixed = `providers: {fixed: {api: "${url}"}}\n`;
  const home = homeWith({ [file]: fixed + `custom_providers:\n  - name: live\n    base_url: ${url}\n` });
  const partial = runFail(home, ["remove", "live", "--target=hermes", "--apply"]);
  assert.match(partial.out, /hermes\s+removed 1 entry/);
  assert.match(partial.out, /hermes\s+skipped — providers:/);
  assert.equal(read(home, file), fixed + "custom_providers: []\n");
});

test("remove --model skips a flow-style Hermes entry and records no tombstone", () => {
  const line = `  - {name: Flow, base_url: "${url}", model: m1, models: {m1: {}, m2: {}}}`;
  const home = homeWith({ ".hermes/config.yaml": `custom_providers:\n${line}\n` });
  const before = read(home, ".hermes/config.yaml");
  const out = flat(runCli(home, ["remove", "Flow", "--model", "m2", "--target", "hermes", "--apply"]));
  assert.match(out, /hermes .*entry "Flow" skipped — .*flow-style/);
  assert.equal(read(home, ".hermes/config.yaml"), before, "the flow line is untouched");
  assert.equal(existsSync(statePath(home)), false, "a skipped removal must not tombstone the model");
});

test("remove follows the provider's server into the other Hermes surface", () => {
  const home = homeWith({
    ".hermes/config.yaml": `providers:
  dropme:
    api: ${url}
    default_model: m1
    models:
      - m1
custom_providers:
  - name: Friendly
    base_url: ${url}
    model: m1
    models:
      m1: {}
`,
  });
  const out = flat(runCli(home, ["remove", "dropme", "--target", "hermes", "--apply"]));
  assert.match(out, /hermes\s+removed 2 entries/);
  const h = read(home, ".hermes/config.yaml");
  assert.doesNotMatch(h, /dropme/);
  assert.doesNotMatch(h, /Friendly/);
});

test("remove without --apply writes nothing", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC(), ".hermes/config.yaml": HERMES() });
  const beforeOc = read(home, ".config/opencode/opencode.jsonc");
  const beforeH = read(home, ".hermes/config.yaml");
  const out = flat(runCli(home, ["remove", "dropme"]));
  assert.match(out, /would be removed/);
  assert.equal(read(home, ".config/opencode/opencode.jsonc"), beforeOc);
  assert.equal(read(home, ".hermes/config.yaml"), beforeH);
  assert.equal(existsSync(statePath(home)), false);
});

test("remove --model tombstones the model and sync does not resurrect it", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": `{
  "provider": { "dropme": { "models": { "m1": {}, "m2": {} }, "options": { "baseURL": "${url}" } } }
}
`, ".hermes/config.yaml": `providers:
  dropme:
    api: ${url}
    default_model: m1
    models:
      - m1
      - m2
` });
  flat(runCli(home, ["remove", "dropme", "--model", "m2", "--apply"]));
  const oc = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.deepEqual(Object.keys(oc.provider.dropme.models), ["m1"]);
  assert.doesNotMatch(read(home, ".hermes/config.yaml"), /m2/);
  const st = state(home);
  assert.equal(st.excluded.length, 2);
  assert.deepEqual(st.excluded.map((e) => e.target).sort(), ["hermes", "opencode"]);
  assert.deepEqual(st.excluded.map((e) => e.models), [["m2"], ["m2"]]);

  const rep = flat(await runCliAsyncP(home, ["sync", "--apply"]));
  assert.match(rep, /hidden by provider-sync remove/);
  const ocAfter = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.deepEqual(Object.keys(ocAfter.provider.dropme.models), ["m1"], "sync did not add m2 back");
  assert.doesNotMatch(read(home, ".hermes/config.yaml"), /m2/);
});

test("restore lifts the tombstone and the next sync re-adds the model", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": `{
  "provider": { "dropme": { "models": { "m1": {} }, "options": { "baseURL": "${url}" } } }
}
`, ".hermes/config.yaml": `providers:
  dropme:
    api: ${url}
    default_model: m1
    models:
      - m1
` });
  flat(runCli(home, ["remove", "dropme", "--model", "m2", "--apply"]));
  const out = flat(runCli(home, ["restore", "dropme", "--model", "m2"]));
  assert.match(out, /restored/);
  assert.deepEqual(state(home).excluded, []);
  flat(await runCliAsyncP(home, ["sync", "--apply"]));
  const oc = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.deepEqual(Object.keys(oc.provider.dropme.models).sort(), ["m1", "m2"]);
  assert.match(read(home, ".hermes/config.yaml"), /- id: m2/);
});

test("a default-model reference refuses removal without --force", () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC(`"model": "dropme/m1",\n  `),
    ".hermes/config.yaml": HERMES("model:\n  provider: dropme\n  default: m1\n"),
  });
  const beforeOc = read(home, ".config/opencode/opencode.jsonc");
  const beforeH = read(home, ".hermes/config.yaml");
  const bad = runFail(home, ["remove", "dropme", "--apply"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.out, /--force/);
  assert.equal(read(home, ".config/opencode/opencode.jsonc"), beforeOc);
  assert.equal(read(home, ".hermes/config.yaml"), beforeH);
  const ok = runCli(home, ["remove", "dropme", "--apply", "--force"]);
  assert.match(flat(ok), /removed/);
  assert.doesNotMatch(read(home, ".hermes/config.yaml"), /^ {4}dropme:/m);
});

test("--force leaves a Hermes default_model pointing at the removed model", () => {
  const home = homeWith({
    ".hermes/config.yaml": `providers:
  dropme:
    api: ${url}
    default_model: m1
    models:
      - m1
      - m2
`,
  });
  const out = flat(runCli(home, ["remove", "dropme", "--model", "m1", "--target", "hermes", "--apply", "--force"]));
  assert.match(out, /hermes\s+removed 1 model/);
  const h = read(home, ".hermes/config.yaml");
  assert.match(h, /default_model: m1\n/, "the reference the user forced past stays as written");
  assert.doesNotMatch(h, /- m1\n/, "the model itself is gone");
  assert.match(h, /- m2\n/);
});

test("removing an unconfigured model still records the intent", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": `{
  "provider": { "dropme": { "models": { "m1": {} }, "options": { "baseURL": "${url}" } } }
}
` });
  flat(runCli(home, ["remove", "dropme", "--model", "m2", "--apply"]));
  assert.deepEqual(state(home).excluded.map((e) => e.models), [["m2"]]);
  flat(await runCliAsyncP(home, ["sync", "--apply"]));
  const oc = JSON.parse(read(home, ".config/opencode/opencode.jsonc"));
  assert.deepEqual(Object.keys(oc.provider.dropme.models), ["m1"]);
});

test("remove keeps rotating backups of every file it changes", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC(), ".hermes/config.yaml": HERMES() });
  runCli(home, ["remove", "dropme", "--apply"]);
  const ocBaks = readdirSync(path.join(home, ".config/opencode")).filter((f) => f.startsWith("opencode.jsonc.bak-provider-sync-"));
  const hBaks = readdirSync(path.join(home, ".hermes")).filter((f) => f.startsWith("config.yaml.bak-provider-sync-"));
  assert.ok(ocBaks.length >= 1, "opencode config was backed up");
  assert.ok(hBaks.length >= 1, "hermes config was backed up");
});

test("list reports how many models remove is hiding", () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": `{
  "provider": { "dropme": { "models": { "m1": {}, "m2": {} }, "options": { "baseURL": "${url}" } } }
}
`,
    ".hermes/config.yaml": `providers:
  dropme:
    api: ${url}
    default_model: m1
    models:
      - m1
      - m2
`,
  });
  flat(runCli(home, ["remove", "dropme", "--model", "m2", "--apply"]));
  const out = flat(runCli(home, ["list"]));
  assert.match(out, /dropme\s+1 models\s+.*1 hidden \(remove\)/);
  assert.equal((out.match(/1 hidden \(remove\)/g) || []).length, 2, "both harnesses report it");
});

test("restore finds a tombstone by server URL after the provider is renamed", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": `{
  "provider": { "dropme": { "models": { "m1": {}, "m2": {} }, "options": { "baseURL": "${url}" } } }
}
` });
  flat(runCli(home, ["remove", "dropme", "--model", "m2", "--apply"]));
  const file = path.join(home, ".config/opencode/opencode.jsonc");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  cfg.provider.renamed = cfg.provider.dropme;
  delete cfg.provider.dropme;
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  const out = flat(runCli(home, ["restore", "renamed", "--model", "m2"]));
  assert.match(out, /restored/);
  assert.deepEqual(state(home).excluded, [], "the tombstone was recognized by its server URL");
});

const WEB = ".dsh/profiles/web/cordis.patch.yml";
const STORE = ".dsh/.credentials.yaml";
const DSH_PATCH = () => `# the live profile patch
- id: ui-settings
  name: "@deepseek-ai/dsh-ui-settings"
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      keep:
        displayName: Keep
        api: openai-completions
        baseURL: ${url}
        apiKeyEnv: SHARED_API_KEY
        models:
          - id: m1
            contextWindow: 4096
      dropme:
        api: openai-completions
        baseURL: ${url}
        apiKeyEnv: DROP_API_KEY
        models:
          - id: m1
            contextWindow: 4096
          - id: m2
            contextWindow: 8192
`;

test("remove --apply deletes a dsh provider from the live profile patch", () => {
  const home = homeWith({ [WEB]: DSH_PATCH() });
  const out = flat(runCli(home, ["remove", "dropme", "--apply"]));
  assert.match(out, /dsh/);
  const cfg = read(home, WEB);
  assert.doesNotMatch(cfg, /^ {6}dropme:/m, "the route is gone");
  assert.match(cfg, /^ {6}keep:/m);
  assert.match(cfg, /displayName: Keep/);
  assert.match(cfg, /- id: ui-settings/);
});

test("remove --model on a dsh route filters its models list and sync respects it", async () => {
  const home = homeWith({ [WEB]: DSH_PATCH() });
  flat(runCli(home, ["remove", "dropme", "--model", "m2", "--apply"]));
  const cfg = read(home, WEB);
  assert.match(cfg, /- id: m1/);
  assert.doesNotMatch(cfg, /- id: m2/);
  assert.ok(state(home).excluded.some((e) => e.target === "dsh" && e.models.includes("m2")));
  const rep = flat(await runCliAsyncP(home, ["sync", "--target", "dsh", "--apply"]));
  assert.match(rep, /hidden by provider-sync remove/);
  assert.doesNotMatch(read(home, WEB), /- id: m2/, "sync did not add the model back");
});

test("--purge-credentials deletes a ref no other dsh route uses", () => {
  const home = homeWith({
    [WEB]: DSH_PATCH(),
    [STORE]: "version: 1\nrefs:\n  SHARED_API_KEY: sk-shared\n  DROP_API_KEY: sk-drop\n",
  });
  flat(runCli(home, ["remove", "dropme", "--apply", "--purge-credentials"]));
  const store = read(home, STORE);
  assert.doesNotMatch(store, /DROP_API_KEY/);
  assert.match(store, /SHARED_API_KEY: sk-shared/, "a ref another route still uses survives");
  assert.doesNotMatch(read(home, WEB), /DROP_API_KEY/);
});

test("--dry-run reports the key --purge-credentials would remove, and writes nothing", () => {
  const home = homeWith({
    [WEB]: DSH_PATCH(),
    [STORE]: "version: 1\nrefs:\n  SHARED_API_KEY: sk-shared\n  DROP_API_KEY: sk-drop\n",
  });
  const before = read(home, STORE);
  const out = flat(runCli(home, ["remove", "dropme", "--target", "dsh", "--dry-run", "--purge-credentials"]));
  assert.match(out, /dsh-keys\s+would remove DROP_API_KEY/);
  assert.equal(read(home, STORE), before, "the dry run left the store alone");
});

test("--purge-credentials keeps a ref another route still names", () => {
  const home = homeWith({
    [WEB]: DSH_PATCH().replace("apiKeyEnv: DROP_API_KEY", "apiKeyEnv: SHARED_API_KEY"),
    [STORE]: "version: 1\nrefs:\n  SHARED_API_KEY: sk-shared\n",
  });
  const out = flat(runCli(home, ["remove", "dropme", "--apply", "--purge-credentials"]));
  assert.match(out, /SHARED_API_KEY still used/);
  assert.match(read(home, STORE), /SHARED_API_KEY: sk-shared/);
});

test("--purge-credentials keeps a ref another dsh profile still names", () => {
  const other = ".dsh/profiles/other/cordis.patch.yml";
  const home = homeWith({
    [WEB]: DSH_PATCH(),
    [other]: `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      other:
        api: openai-completions
        baseURL: http://other/v1
        apiKeyEnv: DROP_API_KEY
        models: []
`,
    [STORE]: "version: 1\nrefs:\n  SHARED_API_KEY: sk-shared\n  DROP_API_KEY: sk-drop\n",
  });
  const out = flat(runCli(home, ["remove", "dropme", "--target", "dsh", "--apply", "--purge-credentials"]));
  assert.match(out, /DROP_API_KEY still used/);
  assert.match(read(home, STORE), /DROP_API_KEY: sk-drop/, "another profile still needs it");
});

test("remove --target dsh without a dsh home is skipped, not an error", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC() });
  const out = flat(runCli(home, ["remove", "dropme", "--target", "dsh", "--apply"]));
  assert.match(out, /dsh.*not found — skipped/);
  assert.match(read(home, ".config/opencode/opencode.jsonc"), /dropme/, "opencode was not touched");
});

test("a blank --model is never interpreted as a request to remove or restore everything", () => {
  const file = ".config/opencode/opencode.jsonc";
  const home = homeWith({ [file]: OC() });
  runCli(home, ["remove", "dropme", "--model", "m2", "--apply"]);
  const config = read(home, file);
  const exclusions = readFileSync(statePath(home), "utf8");
  for (const [command, rest] of [["remove", ["--apply"]], ["restore", []]]) {
    for (const args of [["--model="], ["--model", " "], ["--model=m1", "--model="]]) {
      const bad = runFail(home, [command, "dropme", ...args, ...rest]);
      assert.match(bad.out, /--model.*value/);
      assert.equal(read(home, file), config);
      assert.equal(readFileSync(statePath(home), "utf8"), exclusions);
    }
  }
});

test("remove follows a single URL match in every harness regardless of which id was named", async () => {
  for (const from of ["oc-route", "h-route", "d-route"]) {
    const ocFile = ".config/opencode/opencode.jsonc";
    const hFile = ".hermes/config.yaml";
    const home = homeWith({
      [ocFile]: JSON.stringify({ providers: { "oc-route": { settings: { baseURL: url }, models: { m1: {} } } } }),
      [hFile]: `providers:\n  h-route:\n    api: ${url}\n    models:\n      m1: {}\n`,
      [WEB]: DSH_PATCH().replace("keep:", "d-route:").replace(/ {6}dropme:[\s\S]*$/, ""),
    });
    const preview = flat(runCli(home, ["remove", from]));
    assert.equal(preview.match(/1 entry would be removed/g)?.length, 3, from);
    assert.match(read(home, WEB), /d-route:/);
    runCli(home, ["remove", from, "--apply"]);
    assert.deepEqual(JSON.parse(read(home, ocFile)).providers, {});
    assert.doesNotMatch(read(home, WEB), /d-route:/);
    assert.doesNotMatch(read(home, hFile), /h-route:/);
    const after = await runCliAsyncP(home, ["sync", "--apply"]);
    assert.match(after, /mesh: in sync/);
  }
});

test("alias removal checks the actual OpenCode and Hermes routing references", () => {
  const oc = ".config/opencode/opencode.jsonc", he = ".hermes/config.yaml";
  const files = {
    [oc]: JSON.stringify({ model: "office/m1", provider: { office: { options: { baseURL: url }, models: { m1: {} } } } }),
    [he]: `model:\n  provider: home\nproviders:\n  home:\n    api: ${url}\n`,
    [WEB]: DSH_PATCH().replace(/ {6}dropme:[\s\S]*$/, ""),
  };
  const home = homeWith(files);
  const result = runFail(home, ["remove", "keep", "--apply"]);
  assert.match(result.out, /opencode model = office\/m1/);
  assert.match(result.out, /hermes model.provider = home/);
  for (const [rel, text] of Object.entries(files)) assert.equal(read(home, rel), text);
});

test("removing an upstream model protects defaults that refer to it through an OpenCode alias", () => {
  const file = ".config/opencode/opencode.jsonc";
  const config = JSON.stringify({ model: "office/coding", providers: {
    office: { settings: { baseURL: url }, models: { coding: { modelID: "m2" }, m1: {} } },
  } });
  const home = homeWith({ [file]: config });
  assert.match(runFail(home, ["remove", "office", "--model=m2", "--apply"]).out, /office\/coding would dangle/);
  assert.equal(read(home, file), config);
  runCli(home, ["remove", "office", "--model=m2", "--force", "--apply"]);
  const after = JSON.parse(read(home, file));
  assert.deepEqual(Object.keys(after.providers.office.models), ["m1"]);
  assert.equal(after.model, "office/coding", "only --force permits leaving a dangling reference");
});

test("YAML comments on top-level Hermes references do not bypass the removal guard", () => {
  const file = ".hermes/config.yaml";
  const top = 'model: # current selection\n  provider: "office" # the interactive default\n';
  const home = homeWith({ [file]: `${top}providers:\n  office:\n    api: ${url}\n    models:\n      live: {}\n` });
  assert.match(runFail(home, ["remove", "office", "--apply"]).out, /hermes model.provider = office would dangle/);
  assert.ok(read(home, file).startsWith(top));
});

test("ambiguous URL aliases and one ID naming different servers require --force before writing", () => {
  const oc = ".config/opencode/opencode.jsonc";
  const home = homeWith({ [oc]: OC(), [WEB]: DSH_PATCH() });
  const ambiguous = runFail(home, ["remove", "keepme", "--apply"]);
  assert.match(ambiguous.out, /dsh.*--force/);
  assert.equal(read(home, oc), OC());
  const single = DSH_PATCH().replace("      dropme:", "      keepme:").replace(`baseURL: ${url}\n        apiKeyEnv: DROP`, "baseURL: http://second.invalid/v1\n        apiKeyEnv: DROP");
  writeFileSync(path.join(home, WEB), single);
  assert.match(runFail(home, ["remove", "keepme", "--apply"]).out, /different.*--force/);
  assert.equal(read(home, WEB), single);
});

test("an explicit endpoint is not a direct Hermes route name and ambiguity still requires --force", () => {
  const file = ".hermes/config.yaml";
  const doc = `providers:\n  first:\n    api: ${url}\n  second:\n    api: ${url}\n`;
  const home = homeWith({ [file]: doc });
  assert.match(runFail(home, ["remove", url, "--target=hermes", "--apply"]).out, /--force/);
  assert.equal(read(home, file), doc);
  runCli(home, ["remove", url, "--target=hermes", "--force", "--apply"]);
  assert.equal(read(home, file), "providers: {}\n");
});

test("one directly named route cannot delete two aliases in the other Hermes surface without --force", () => {
  const file = ".hermes/config.yaml";
  const doc = `providers:\n  office:\n    api: ${url}\ncustom_providers:\n- name: west\n  base_url: ${url}\n- name: east\n  base_url: ${url}\n`;
  const home = homeWith({ [file]: doc });
  assert.match(runFail(home, ["remove", "office", "--apply"]).out, /--force/);
  assert.equal(read(home, file), doc);
});

test("Hermes fallbacks with comments and flow-style top-level selections are protected", () => {
  const file = ".hermes/config.yaml";
  for (const top of [
    'model:\n  fallback_providers: ["west, local", office] # other accounts\n',
    'model: {provider: office, default: m} # selected account\n',
    'model:\n  provider: office\n  options:\n    provider: unrelated\n',
  ]) {
    const doc = `${top}providers:\n  office:\n    api: ${url}\n`;
    const home = homeWith({ [file]: doc });
    assert.match(runFail(home, ["remove", "office", "--target=hermes", "--apply"]).out, /hermes model\..*would dangle/);
    assert.equal(read(home, file), doc);
  }
});

test("a quoted fallback name containing a comma identifies the exact Hermes route", () => {
  const file = ".hermes/config.yaml";
  const doc = `model: {fallback_providers: ["west, local", other]}\nproviders:\n  "west, local":\n    api: ${url}\n`;
  const home = homeWith({ [file]: doc });
  assert.match(runFail(home, ["remove", "west, local", "--target=hermes", "--apply"]).out, /fallback_providers contains west, local/);
  assert.equal(read(home, file), doc);
});

test("the top-level Hermes fallback chain protects its provider and its specific model", () => {
  const file = ".hermes/config.yaml";
  for (const chain of [
    "fallback_providers:\n- provider: unrelated\n  model: m1\n- model: m2 # alternate\n  provider: office\n",
    "fallback_providers: [{model: m2, provider: office}, {provider: unrelated, model: m1}]\n",
  ]) {
    const doc = `${chain}providers:\n  office:\n    api: ${url}\n    models:\n      m1: {}\n      m2: {}\n`;
    const home = homeWith({ [file]: doc });
    for (const args of [[], ["--model=m2"]])
      assert.match(runFail(home, ["remove", "office", "--target=hermes", "--apply", ...args]).out, /fallback_providers.*would dangle/);
    assert.equal(read(home, file), doc);
    runCli(home, ["remove", "office", "--model=m1", "--target=hermes", "--apply"]);
    assert.ok(read(home, file).startsWith(chain));
    runCli(home, ["remove", "office", "--target=hermes", "--apply", "--force"]);
    assert.ok(read(home, file).startsWith(chain));
  }
});

test("restore by URL reverses a removal from OpenCode alone", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify({ provider: {
    office: { options: { baseURL: url }, models: { m2: {} } },
  } }) });
  runCli(home, ["remove", url, "--target=opencode", "--model=m2", "--apply"]);
  assert.equal(state(home).excluded.length, 1);
  assert.match(runCli(home, ["restore", url, "--target=opencode", "--model=m2"]), /opencode.*restored/);
  assert.deepEqual(state(home).excluded, []);
});

test("restore follows the endpoint to older id-only exclusions in another harness", () => {
  const keep = { target: "opencode", provider: "unrelated", models: ["m"] };
  const home = homeWith({
    ".config/opencode/opencode.jsonc": JSON.stringify({ providers: { office: { settings: { baseURL: url } } } }),
    ".hermes/config.yaml": `providers:\n  home:\n    api: ${url}\n`,
    ".config/provider-sync/state.json": JSON.stringify({ version: 1, excluded: [
      { target: "opencode", provider: "office", models: ["m"] }, keep,
    ] }),
  });
  assert.match(runCli(home, ["restore", "home", "--model=m"]), /opencode.*restored/);
  assert.deepEqual(state(home).excluded, [keep]);
});

test("restore does not infer a selected target's endpoint from an unselected target's exclusion", () => {
  const original = JSON.stringify({ version: 1, excluded: [
    { target: "hermes", provider: "lab", baseURL: url, models: ["m"] },
    { target: "opencode", provider: "office", baseURL: url, models: ["m"] },
  ] });
  const file = ".config/provider-sync/state.json";
  const home = homeWith({ [file]: original });
  assert.match(runCli(home, ["restore", "lab", "--target=opencode"]), /nothing to restore/);
  assert.equal(read(home, file), original);
});

test("restore follows the live home-level dsh route instead of its shadowed profile", () => {
  const live = "http://live.example/v1";
  const route = (base) => `- id: llm-pi-ai\n  config:\n    providers:\n      lab:\n        baseURL: ${base}\n`;
  const keep = { target: "opencode", provider: "office", baseURL: url, models: ["m"] };
  const home = homeWith({
    [WEB]: route(url), ".dsh/cordis.patch.yml": route(live),
    ".config/provider-sync/state.json": JSON.stringify({ version: 1, excluded: [
      keep, { target: "opencode", provider: "other", baseURL: live, models: ["m"] },
    ] }),
  });
  runCli(home, ["restore", "lab"]);
  assert.deepEqual(state(home).excluded, [keep]);
  assert.equal(read(home, WEB), route(url));
  assert.equal(read(home, ".dsh/cordis.patch.yml"), route(live));
});

test("restore uses the effective OpenCode route when a native provider shadows a legacy one", () => {
  const keep = { target: "hermes", provider: "first", baseURL: url, models: ["m"] };
  const live = "http://live.example/v1";
  const home = homeWith({
    ".config/opencode/opencode.jsonc": JSON.stringify({
      provider: { lab: { options: { baseURL: url } } }, providers: { lab: { settings: { baseURL: live } } },
    }),
    ".config/provider-sync/state.json": JSON.stringify({ version: 1, excluded: [
      keep, { target: "hermes", provider: "second", baseURL: live, models: ["m"] },
    ] }),
  });
  runCli(home, ["restore", "lab"]);
  assert.deepEqual(state(home).excluded, [keep]);
});

test("dsh-only restore finds a renamed route by URL and does not rewrite state for absent models", () => {
  const home = homeWith({ [WEB]: DSH_PATCH() });
  runCli(home, ["remove", "dropme", "--model=m2", "--target=dsh", "--apply"]);
  writeFileSync(path.join(home, WEB), read(home, WEB).replace("dropme:", "renamed:"));
  const missing = runCli(home, ["restore", "renamed", "--model=m3", "--target=dsh"]);
  assert.match(missing, /nothing to restore/);
  assert.match(runCli(home, ["restore", "renamed", "--model=m2", "--target=dsh"]), /restored/);
  assert.deepEqual(state(home).excluded, []);
});

test("model removal and restore follow the same group when the command names the dsh alias", () => {
  const oc = ".config/opencode/opencode.jsonc", he = ".hermes/config.yaml";
  const home = homeWith({
    [oc]: JSON.stringify({ providers: { office: { settings: { baseURL: url }, models: { m2: {} } } } }),
    [he]: `providers:\n  home:\n    api: ${url}\n    models:\n      m2: {}\n`,
    [WEB]: DSH_PATCH().replace(/ {6}keep:[\s\S]*?(?= {6}dropme:)/, ""),
  });
  runCli(home, ["remove", "dropme", "--model=m2", "--apply"]);
  assert.deepEqual(state(home).excluded.map((e) => e.provider).sort(), ["dropme", "home", "office"]);
  runCli(home, ["restore", "dropme", "--model=m2"]);
  assert.deepEqual(state(home).excluded, []);
});

test("purging by another harness's id checks credential ownership for each removed dsh alias", () => {
  const secondProfile = DSH_PATCH().replace(/ {6}dropme:[\s\S]*$/, "").replace("keep:", "archive:");
  const home = homeWith({
    ".config/opencode/opencode.jsonc": JSON.stringify({ provider: { office: { options: { baseURL: url } } } }),
    [WEB]: DSH_PATCH(), ".dsh/profiles/other/cordis.patch.yml": secondProfile,
    [STORE]: "version: 1\nrefs:\n  SHARED_API_KEY: fixture-shared\n  DROP_API_KEY: fixture-drop\n",
  });
  const out = runCli(home, ["remove", "office", "--force", "--apply", "--purge-credentials"]);
  assert.match(out, /dsh\s+removed 2 entries/);
  assert.match(read(home, STORE), /SHARED_API_KEY: fixture-shared/);
  assert.doesNotMatch(read(home, STORE), /DROP_API_KEY/);
});

test("a failed state write rolls back removed routes and their purged credentials", () => {
  const stateFile = ".config/provider-sync/state.json";
  const files = {
    [WEB]: DSH_PATCH(), [STORE]: "version: 1\nrefs:\n  DROP_API_KEY: fixture\n",
    [stateFile]: JSON.stringify({ version: 1, excluded: [{ target: "dsh", provider: "dropme", models: ["m"] }] }),
  };
  const home = homeWith(files);
  mkdirSync(path.join(home, `${stateFile}.tmp-provider-sync`));
  if (process.platform !== "win32") chmodSync(path.join(home, STORE), 0o400);
  assert.match(runFail(home, ["remove", "dropme", "--apply", "--purge-credentials", "--target=dsh"]).out, /tmp-provider-sync/);
  for (const [file, text] of Object.entries(files)) assert.equal(read(home, file), text);
  if (process.platform !== "win32") assert.equal(statSync(path.join(home, STORE)).mode & 0o777, 0o400);
});
