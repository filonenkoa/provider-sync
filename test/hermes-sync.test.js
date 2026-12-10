// sync must use the key that belongs to the server, wherever it is stored:
// the OpenCode config entry (where `add --key` puts it since 1.1.1), auth.json,
// or a hermes key_env / {env:VAR} reference. The report and the probe must
// agree — a "borrowed from" line while the request goes out unauthenticated is
// exactly the lie this file guards against.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { runCliAsyncP, runCli, flat } from "./helpers.js";

let server, url;
const homes = [];

before(async () => {
  server = http.createServer((q, s) => {
    if (q.url === "/no-context/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [{ id: "fresh" }, { id: "@cf/model" }] }));
      return;
    }
    if (q.url === "/v1/models") {
      if (q.headers.authorization === "Bearer SECRET") {
        s.setHeader("content-type", "application/json");
        s.end(JSON.stringify({ data: [{ id: "m1", context_length: 4096 }] }));
      } else {
        s.statusCode = 401;
        s.end("{}");
      }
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
  const home = mkdtempSync(path.join(tmpdir(), "ps-hsync-"));
  homes.push(home);
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(home, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, content);
  }
  return home;
};
const inHome = (home, rel) => path.join(home, rel);

const OC_CFG = (pid, apiKey) => `{
  "provider": {
    "${pid}": { "options": { "baseURL": "${url}"${apiKey ? `, "apiKey": ${JSON.stringify(apiKey)}` : ""} }, "models": {} }
  }
}
`;
// built lazily: `url` only exists after the server in before() has started
const HERMES = () => `custom_providers:
  - name: H
    base_url: ${url}
    api_key: dummy
    models:
      m1:
        context_length: 4096
`;

// the v12+ mapping Hermes migrates custom_providers into
const HERMES_DICT = () => `model:
  default: x

# must survive
providers:
  h1:
    name: H
    base_url: ${url}
    api_key: dummy
    models:
      m1:
        context_length: 1
      stale:
        context_length: 4096
`;

test("sync reads and writes the providers: mapping Hermes migrated into", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"), ".hermes/config.yaml": HERMES_DICT() });
  const l = flat(runCli(home, ["list", "--target", "hermes"]));
  assert.match(l, /H\s+2 models\s+http:\/\/127\.0\.0\.1:\d+\/v1\s+key \(borrowed from p1\)/,
  "api_key: dummy is a placeholder, so the key is borrowed from the opencode entry");
  const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(report, /hermes .*: 1 custom provider\(s\) in providers:/);
  assert.match(report, /~ ctx m1: 1 -> 4096/);
  assert.match(report, /- stale \(no longer on server\)/);
  assert.match(report, /2 change\(s\) pending/);
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]));
  assert.match(out, /APPLIED 2 change\(s\)/);
  const cfg = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(cfg, /# must survive/, "unrelated lines survive");
  assert.match(cfg, /      m1:\n        context_length: 4096\n/);
  assert.doesNotMatch(cfg, /stale/);
  assert.match(flat(await runCliAsyncP(home, ["sync", "--target", "hermes"])), /in sync/);
});

test("add updates a mapping entry in place, matched by base url", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": HERMES_DICT().replace("stale:\n        context_length: 4096\n", ""),
  });
  const out = flat(await runCliAsyncP(home, ["add", "mm", url, "--key", "SECRET"]));
  assert.match(out, /providers "H" updated \(1 models/, "the report names the section actually edited");
  const cfg = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(cfg, /api_key: SECRET/);
  assert.equal((cfg.match(/^ {2}h1:$/gm) || []).length, 1, "no duplicate entry");
  assert.doesNotMatch(cfg, /^- name: mm$/, "the mapping keeps its own key");
});

test("add creates an entry in an existing mapping, keeping the rest byte for byte", async () => {
  const second = http.createServer((q, s) => {
    if (q.url === "/v1/models") { s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ data: [{ id: "m2", context_length: 2048 }] })); }
    else { s.statusCode = 404; s.end("{}"); }
  });
  await new Promise((r) => second.listen(0, "127.0.0.1", r));
  const otherUrl = `http://127.0.0.1:${second.address().port}/v1`;
  try {
    const home = homeWith({ ".hermes/config.yaml": HERMES_DICT().replace("stale:\n        context_length: 4096\n", "") });
    const before = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
    const out = flat(await runCliAsyncP(home, ["add", "other", otherUrl, "--key", "K1", "--target", "hermes"]));
    assert.match(out, /providers "other" created \(1 models/);
    const cfg = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
    assert.match(cfg, /^ {2}h1:$/m, "the existing entry is untouched");
    assert.equal(cfg.split("# must survive").length, before.split("# must survive").length);
    assert.match(cfg, /^ {2}other:\n {4}name: other\n {4}api: http:\/\/127\.0\.0\.1:\d+\/v1\n {4}api_key: K1\n/m);
    assert.match(cfg, / {6}m2:\n {8}context_length: 2048\n/);
    assert.match(cfg, / {4}models_discovered: true/);
    // the new entry is a working provider for hermes afterwards
    assert.match(flat(await runCliAsyncP(home, ["sync", "--target", "hermes"])), /other \(\w+, http:\/\/127\.0\.0\.1:\d+\/v1\): 1 on server, 1 in config/);
  } finally { second.close(); }
});

test("a mapping entry provider-sync cannot rewrite is refused, not mangled", async () => {
  const commented = `providers:
  h1:
    base_url: ${url}
    # a note the user wrote
    api_key: dummy
`;
  const home = homeWith({ ".hermes/config.yaml": commented });
  await assert.rejects(() => runCliAsyncP(home, ["add", "mm", url, "--key", "SECRET", "--target", "hermes"]), (err) => {
    assert.equal(err.code, 1);
    assert.match(flat(err.stdout), /hermes .* skipped — providers: line 4: a comment inside the "h1" entry/);
    return true;
  });
  assert.equal(readFileSync(inHome(home, ".hermes/config.yaml"), "utf8"), commented);
  assert.match(flat(runCli(home, ["list", "--target", "hermes"])), /note: providers: line 4: a comment/);
});

test("a file carrying both surfaces lists and manages both", async () => {
  const home = homeWith({ ".hermes/config.yaml": HERMES_DICT() + "\ncustom_providers:\n  - name: Old\n    base_url: http://127.0.0.1:7/v1\n" });
  const l = flat(runCli(home, ["list", "--target", "hermes"]));
  assert.match(l, /hermes \S*config\.yaml \(providers, custom_providers\)/, "the header names both surfaces");
  assert.match(l, /note: both surfaces are managed/);
  assert.match(l, /H\s+2 models/);
  assert.match(l, /Old\s+0 models/);
});

test("a disabled provider is listed as disabled", async () => {
  const home = homeWith({ ".hermes/config.yaml": `providers:
  off:
    api: http://10.0.0.9:1/v1
    enabled: false
    models: []
` });
  const l = flat(runCli(home, ["list", "--target", "hermes"]));
  assert.match(l, /off\s+0 models\s+http:\/\/10\.0\.0\.9:1\/v1\s+disabled/);
});

test("sync borrows the key stored in the opencode config entry", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": HERMES(),
  });
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(out, /H .*: 1 on server, 1 in config/);
  assert.match(out, /in sync/);
  assert.doesNotMatch(out, /AUTH 401/);
});

test("sync still borrows from auth.json when the config entry has no key", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", null),
    ".local/share/opencode/auth.json": JSON.stringify({ p1: { type: "api", key: "SECRET" } }),
    ".hermes/config.yaml": HERMES(),
  });
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(out, /in sync/);
  assert.doesNotMatch(out, /AUTH 401/);
});

test("an unset {env:VAR} in the config is explained, not probed as garbage", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "{env:PS_TEST_MISSING_KEY}"),
    ".hermes/config.yaml": HERMES(),
  });
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(out, /AUTH 401 — its key is \{env:PS_TEST_MISSING_KEY\} \(from p1\), which is not set in this environment/);
});

test("add --key-env stores the reference in opencode and key_env in hermes", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": '{\n  "provider": {}\n}\n',
    ".hermes/config.yaml": "custom_providers:\n",
    ".hermes/.env": "PS_TEST_P1_KEY=SECRET\n",
  });
  // the variable is set here, so the probe can authenticate without --key
  const out = flat(await runCliAsyncP(home, ["add", "mm", url, "--key-env", "PS_TEST_P1_KEY"], { PS_TEST_P1_KEY: "SECRET" }));
  assert.match(out, /provider "mm"/);
  assert.match(out, /custom_providers "mm" created/);
  const cfg = JSON.parse(readFileSync(inHome(home, ".config/opencode/opencode.jsonc"), "utf8"));
  assert.equal(cfg.provider.mm.options.apiKey, "{env:PS_TEST_P1_KEY}", "opencode keeps the reference");
  const yaml = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(yaml, /key_env: PS_TEST_P1_KEY/);
  assert.match(yaml, /api_key: dummy/);
  assert.doesNotMatch(yaml, /\{env:/, "hermes must get its own syntax, not opencode's");
  // and the result is a working provider: sync authenticates via the reference
  const again = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"], { PS_TEST_P1_KEY: "SECRET" }));
  assert.match(again, /in sync/);
  assert.doesNotMatch(again, /AUTH 401/);
});

test("--key-env replaces an existing literal key instead of ignoring the flag", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("mm", "SECRET"),
    ".hermes/config.yaml": HERMES().replace("api_key: dummy", "api_key: SECRET"),
  });
  const out = flat(await runCliAsyncP(home, ["add", "mm", url, "--key-env", "PS_REPLACE_KEY"], { PS_REPLACE_KEY: "SECRET" }));
  assert.match(out, /provider "mm"/);
  const cfg = JSON.parse(readFileSync(inHome(home, ".config/opencode/opencode.jsonc"), "utf8"));
  assert.equal(cfg.provider.mm.options.apiKey, "{env:PS_REPLACE_KEY}");
  assert.doesNotMatch(JSON.stringify(cfg), /SECRET/, "the literal secret is gone");
  const yaml = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(yaml, /key_env: PS_REPLACE_KEY/);
  assert.match(yaml, /api_key: dummy/);
  assert.doesNotMatch(yaml, /SECRET/);
});

test("--key-env with a value that is not a variable name is refused", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": '{\n  "provider": {}\n}\n' });
  await assert.rejects(
    () => runCliAsyncP(home, ["add", "mm", url, "--key-env", "not a name"]),
    /--key-env needs an environment variable name/,
  );
});

test("sync --apply --dry-run reports the plan and writes nothing, anywhere", async () => {
  // regression: --dry-run was ignored when --apply was also on the line
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"), // models {}: m1 is new
    ".hermes/config.yaml": HERMES().replace("context_length: 4096", "context_length: 1"),
  });
  const ocFile = inHome(home, ".config/opencode/opencode.jsonc");
  const hFile = inHome(home, ".hermes/config.yaml");
  const before = [readFileSync(ocFile, "utf8"), readFileSync(hFile, "utf8")];
  const out = flat(await runCliAsyncP(home, ["sync", "--apply", "--dry-run"]));
  assert.match(out, /change\(s\) pending/);
  assert.doesNotMatch(out, /APPLIED/);
  assert.equal(readFileSync(ocFile, "utf8"), before[0], "opencode config untouched");
  assert.equal(readFileSync(hFile, "utf8"), before[1], "hermes config untouched");
  assert.equal(readdirSync(path.join(home, ".hermes")).some((f) => f.includes("bak-provider-sync")), false,
    "no backup was made for a write that never happened");
});

test("sync --key stands in for a stored key that cannot be read, and is not stored", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", null), // no key anywhere
    ".hermes/config.yaml": HERMES(),
  });
  const miss = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(miss, /AUTH 401 — key missing or invalid/);
  const wrong = flat(await runCliAsyncP(home, ["sync", "--target", "hermes", "--key", "WRONG"]));
  assert.match(wrong, /AUTH 401 — the key passed with --key was rejected/);
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes", "--key", "SECRET"]));
  assert.match(out, /in sync/);
  assert.doesNotMatch(out, /AUTH 401/);
  assert.doesNotMatch(readFileSync(inHome(home, ".hermes/config.yaml"), "utf8"), /SECRET/, "--key must never be stored");
});

test("sync manages providers: and custom_providers: in one run", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": `providers:
  map:
    api: ${url}
    default_model: m1
    models:
      - m1
custom_providers:
  - name: List
    base_url: ${url}
    model: m1
    models:
      m1: {}
`,
  });
  const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(report, /2 custom provider\(s\) in providers:, custom_providers:/);
  assert.match(report, /2 change\(s\) pending/);
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]));
  assert.match(out, /APPLIED 2 change\(s\)/);
  const cfg = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(cfg, / {6}- id: m1\n {8}context_length: 4096\n/, "the canonical list gets its ctx");
  assert.match(cfg, / {6}m1:\n {8}context_length: 4096\n/, "the legacy mapping keeps its shape");
  assert.match(flat(await runCliAsyncP(home, ["sync", "--target", "hermes"])), /in sync/);
});

test("a disabled provider is reported and never synced", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": `providers:
  off:
    api: ${url}
    enabled: false
    default_model: m1
    models:
      - stale
`,
  });
  const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(report, /off: disabled — skipped/);
  assert.doesNotMatch(report, /stale \(no longer on server\)/);
  assert.doesNotMatch(report, /change\(s\) pending/);
});

test("an unknown field in one entry does not skip the rest", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": `providers:
  p:
    api: ${url}
    default_model: m1
    future_option:
      nested: true
    models:
      - m1
`,
  });
  const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.doesNotMatch(report, /skipped/);
  assert.match(report, /~ ctx m1:/);
});

test("add updates a legacy-surface entry even when providers: exists", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": `providers:
  other:
    api: http://127.0.0.1:9/v1
    default_model: x
    models:
      - x
custom_providers:
  - name: Legacy
    base_url: ${url}
    api_key: dummy
    model: old
    models:
      m1: {}
`,
  });
  const out = flat(await runCliAsyncP(home, ["add", "mm", url, "--key", "SECRET"]));
  assert.match(out, /providers "Legacy" updated/);
  const cfg = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(cfg, /api_key: SECRET/);
  assert.equal((cfg.match(/custom_providers:/g) || []).length, 1);
  assert.doesNotMatch(cfg, /^ {2}mm:$/m, "no duplicate entry in providers:");
});

test("add creates in providers: when both surfaces exist and nothing matches", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": `providers:
  other:
    api: http://127.0.0.1:9/v1
    default_model: x
    models:
      - x
custom_providers:
  - name: Legacy
    base_url: http://127.0.0.1:9/v2
    models: {}
`,
  });
  const out = flat(await runCliAsyncP(home, ["add", "mm", url, "--key", "SECRET"]));
  assert.match(out, /providers "mm" created/);
  const cfg = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(cfg, /^ {2}mm:\n {4}name: mm\n {4}api: /m);
  assert.doesNotMatch(cfg, /^- name: mm$/m, "the legacy list is not grown");
});

// a provider whose server dropped the model named by default_model: the
// catalog sync alone would leave the entry pointing at a model Hermes can no
// longer serve, and `sync` would keep reporting "in sync"
test("sync repoints a mapping default_model that is no longer on the server", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": `providers:
  h1:
    name: H
    api: ${url}
    api_key: SECRET
    default_model: gone
    models:
      - id: m1
        context_length: 4096
`,
  });
  const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(report, /~ default_model gone -> m1 \(no longer on server\)/);
  assert.match(report, /1 change\(s\) pending/);
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]));
  assert.match(out, /APPLIED 1 change\(s\)/);
  const cfg = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(cfg, / {4}default_model: m1\n/);
  assert.doesNotMatch(cfg, /gone/);
  assert.match(flat(await runCliAsyncP(home, ["sync", "--target", "hermes"])), /in sync/);
});

test("sync repoints a legacy custom_providers model: that is no longer on the server", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": `custom_providers:
  - name: H
    base_url: ${url}
    api_key: SECRET
    model: gone
    models:
      m1:
        context_length: 4096
`,
  });
  const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(report, /~ model gone -> m1 \(no longer on server\)/);
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]));
  assert.match(out, /APPLIED 1 change\(s\)/);
  const cfg = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(cfg, / {4}model: m1\n/);
  assert.doesNotMatch(cfg, /gone/);
});

// `remove` tombstones a model that is still on the server: the default may keep
// naming it — the server has not dropped it, only the user did
test("sync does not repoint a default_model that remove only hid", async () => {
  const second = http.createServer((q, s) => {
    if (q.url === "/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [{ id: "m1", context_length: 4096 }, { id: "m2", context_length: 8192 }] }));
    } else { s.statusCode = 404; s.end("{}"); }
  });
  await new Promise((r) => second.listen(0, "127.0.0.1", r));
  const otherUrl = `http://127.0.0.1:${second.address().port}/v1`;
  try {
    const home = homeWith({ ".hermes/config.yaml": `providers:
  h1:
    name: H
    api: ${otherUrl}
    api_key: dummy
    default_model: m2
    models:
      - id: m1
        context_length: 4096
      - id: m2
        context_length: 8192
` });
    flat(runCli(home, ["remove", "h1", "--model", "m2", "--apply", "--force", "--target", "hermes"]));
    const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
    assert.match(report, /1 model\(s\) hidden by provider-sync remove/);
    assert.doesNotMatch(report, /default_model m2 ->/);
    assert.match(report, /in sync/);
    assert.match(readFileSync(inHome(home, ".hermes/config.yaml"), "utf8"), / {4}default_model: m2\n/);
  } finally { second.close(); }
});

// a default naming more than one model is not ours to guess: report and leave
test("sync reports a default_model naming several models and leaves it", async () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": OC_CFG("p1", "SECRET"),
    ".hermes/config.yaml": `providers:
  h1:
    name: H
    api: ${url}
    api_key: SECRET
    default_model: m1,m2
    models:
      - m1
`,
  });
  const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(report, /note: default_model "m1,m2" is not one model — left as written/);
  assert.doesNotMatch(report, /default_model m1,m2 ->/);
  assert.match(readFileSync(inHome(home, ".hermes/config.yaml"), "utf8"), / {4}default_model: m1,m2\n/);
});

test("sync keeps a default_model the server still lists, even when it is not first", async () => {
  const second = http.createServer((q, s) => {
    if (q.url === "/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [{ id: "m1", context_length: 4096 }, { id: "m2", context_length: 8192 }] }));
    } else { s.statusCode = 404; s.end("{}"); }
  });
  await new Promise((r) => second.listen(0, "127.0.0.1", r));
  const otherUrl = `http://127.0.0.1:${second.address().port}/v1`;
  try {
    const home = homeWith({
      ".hermes/config.yaml": `providers:
  h1:
    name: H
    api: ${otherUrl}
    api_key: dummy
    default_model: m2
    models:
      - id: m1
        context_length: 4096
      - id: m2
        context_length: 8192
`,
    });
    const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
    assert.match(report, /in sync/);
    assert.doesNotMatch(report, /default_model/);
    const cfg = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
    assert.match(cfg, / {4}default_model: m2\n/);
  } finally { second.close(); }
});

test("default-only sync changes just the provider default, preserving cached context, extra fields and order", async () => {
  const endpoint = url.replace("/v1", "/no-context/v1");
  const doc = `model:
  default: untouched
providers:
  server:
    api: ${endpoint}
    default_model: gone
    models:
      "@cf/model": {context_length: 8192, label: local}
      fresh: {}
    models_discovered: false
`;
  const home = homeWith({ ".hermes/config.yaml": doc });
  const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes"]));
  assert.match(report, /1 change\(s\) pending/);
  assert.doesNotMatch(report, /will be dropped/);
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]));
  assert.match(out, /APPLIED 1 change\(s\)/);
  assert.equal(readFileSync(inHome(home, ".hermes/config.yaml"), "utf8"), doc.replace("default_model: gone", "default_model: fresh"));
});

test("catalog drift preserves a surviving model's cached context when the endpoint omits it", async () => {
  const endpoint = url.replace("/v1", "/no-context/v1");
  const home = homeWith({ ".hermes/config.yaml": `providers:
  server:
    api: ${endpoint}
    models:
      "@cf/model":
        context_length: 8192
      stale: {}
` });
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]));
  assert.match(out, /APPLIED 2 change\(s\)/);
  const yaml = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(yaml, /      "@cf\/model":\n        context_length: 8192\n/);
  assert.match(yaml, /      fresh: \{\}/);
  assert.doesNotMatch(yaml, /stale/);
});

test("mesh cannot move or shadow an incomplete Hermes route by reusing its id", async () => {
  const doc = "providers:\n  server:\n    name: My unfinished route\n    models:\n      cached: {}\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": OC_CFG("server", "SECRET"), ".hermes/config.yaml": doc });
  await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]);
  const yaml = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.equal((yaml.match(/^  server:/gm) || []).length, 1);
  assert.ok(yaml.startsWith(doc), "mesh must not change the existing route");
});

test("a header-aligned comment cannot hide enabled: false on either provider surface", async () => {
  const endpoint = url.replace("/v1", "/no-context/v1");
  const doc = `providers:\n  server:\n    api: ${endpoint}\n  # maintenance\n    enabled: false\n    models: {}\n`
    + `custom_providers:\n- name: legacy\n  api: ${endpoint}\n# maintenance\n  enabled: false\n  models: {}\n`;
  const home = homeWith({ ".hermes/config.yaml": doc });
  const report = flat(await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]));
  assert.equal((report.match(/disabled — skipped/g) || []).length, 2);
  assert.equal(readFileSync(inHome(home, ".hermes/config.yaml"), "utf8"), doc);
});

test("repeated add with --name moves only the legacy route identified by the explicit id", async () => {
  const personal = "- name: Personal\n  api: http://127.0.0.1:7/personal\n  api_key: personal-key\n  models: {}\n";
  const doc = "custom_providers:\n" + personal + "- name: src\n  api: http://127.0.0.1:7/src\n  models: {}\n";
  const home = homeWith({ ".hermes/config.yaml": doc });
  const add = ["add", "src", url, "--name", "Personal", "--key", "SECRET", "--target", "hermes"];
  await runCliAsyncP(home, [...add, "--dry-run"]);
  const file = inHome(home, ".hermes/config.yaml");
  assert.equal(readFileSync(file, "utf8"), doc);
  await runCliAsyncP(home, add);
  const moved = readFileSync(file, "utf8");
  assert.ok(moved.startsWith("custom_providers:\n" + personal + `- name: src\n  api: ${url}\n`));
  assert.equal((moved.match(/^- name:/gm) || []).length, 2);
  await runCliAsyncP(home, add);
  assert.equal(readFileSync(file, "utf8"), moved);
});

test("CLI remove preserves a surviving model and its context when its flow label contains a plain apostrophe", () => {
  const doc = `providers:
  server:
    api: ${url}
    models:
      keep: {context_length: 8192, label: Bob's model}
      drop: {}
`;
  const home = homeWith({ ".hermes/config.yaml": doc });
  runCli(home, ["remove", "server", "--model", "drop", "--target", "hermes", "--apply"]);
  const out = readFileSync(inHome(home, ".hermes/config.yaml"), "utf8");
  assert.match(out, /      keep:\n        context_length: 8192\n/);
  assert.doesNotMatch(out, /drop:/);
});

test("default-only sync refuses a multiline scalar rather than leaving its continuation on the new id", async () => {
  const doc = `providers:\n  server:\n    api: ${url}\n    api_key: SECRET\n    default_model: gone\n`
    + "      from cache\n    models:\n      m1: {context_length: 4096}\n"
    + "custom_providers:\n- model: old\n    folded default\n"
    + `  name: legacy\n  api: ${url}\n  api_key: SECRET\n  models:\n    m1: {context_length: 4096}\n`;
  const home = homeWith({ ".hermes/config.yaml": doc });
  const preview = await runCliAsyncP(home, ["sync", "--target", "hermes"]);
  const applied = await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]);
  assert.equal(readFileSync(inHome(home, ".hermes/config.yaml"), "utf8"), doc);
  for (const report of [preview, applied]) {
    assert.match(report, /default_model.*multiline/);
    assert.match(report, /"model:".*multiline/);
  }
});

test("remove refuses a catalog when a surviving row cannot be read in full", async () => {
  for (const rows of [
    "    - keep\n    -\n      id: cached\n      context_length: 8192\n    - drop\n",
    "      keep: {context_length: 8192,\n        label: wrapped}\n      drop: {}\n",
  ]) {
    const doc = `providers:\n  server:\n    api: ${url}\n    models:\n` + rows;
    const home = homeWith({ ".hermes/config.yaml": doc });
    await assert.rejects(runCliAsyncP(home, ["remove", "server", "--model", "drop", "--target", "hermes", "--apply"]),
      (error) => error.code === 1 && /skipped.*models:/.test(error.stdout));
    assert.equal(readFileSync(inHome(home, ".hermes/config.yaml"), "utf8"), doc);
  }
});
