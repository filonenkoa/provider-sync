// OpenCode 2.x config shape: a native entry lives in `providers.<id>` (package /
// settings.baseURL / settings.apiKey / models). When both sections name one id,
// 2.x lets the native entry REPLACE the legacy one wholesale — so a partial
// native entry (e.g. only an apiKey) shadows and breaks a complete legacy
// provider. provider-sync must update the shape an entry already uses and never
// write a second entry for the same id.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { runCli, runCliAsync, runCliAsyncP, hermeticEnv, flat, CLI } from "./helpers.js";

let server, url;
const homes = [];

before(async () => {
  server = http.createServer((q, s) => {
    if (q.url === "/bad/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [{ id: "invalid", architecture: { input_modalities: ["text", 7] } }] }));
    } else if (q.url === "/private/v1/models") {
      s.writeHead(401);
      s.end("{}");
    } else if (q.url === "/unknown/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [{ id: "mm-1" }] }));
    } else if (q.url === "/v1/models") {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ data: [
        { id: "mm-1", context_length: 4096 },
        { id: "mm-2", context_length: 8192 },
      ] }));
    } else { s.statusCode = 404; s.end("{}"); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => { server.close(); for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const homeWith = (files) => {
  const home = mkdtempSync(path.join(tmpdir(), "ps-2x-"));
  homes.push(home);
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(home, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, content);
  }
  return home;
};
const readCfg = (home, rel = ".config/opencode/opencode.jsonc") =>
  JSON.parse(readFileSync(path.join(home, rel), "utf8"));
const addEnv = async (home, args = [], extraEnv = {}) =>
  flat(await runCliAsyncP(home, ["add", "mm", url, ...args], extraEnv));
const add = (home, args = []) => addEnv(home, args);

const NATIVE_PKG = "@opencode/ai/providers/openai-compatible";

test("a new provider in a mixed config stays legacy — no partial native entry", async () => {
  // OpenCode 2.x would let providers.mm (holding only a key) shadow the whole
  // legacy provider.mm and fail with "Model unavailable"
  const mixed = JSON.stringify({
    provider: { old: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://old/v1" }, models: {} } },
    providers: { native: { name: "Native", package: NATIVE_PKG, settings: { baseURL: "http://native/v1" }, models: { x: {} } } },
  }, null, 2) + "\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": mixed });
  const out = await add(home, ["--key", "K1"]);
  assert.match(out, /provider "mm" \(2 models/);
  const cfg = readCfg(home);
  assert.equal(cfg.providers.mm, undefined, "no partial native entry for a legacy provider");
  assert.equal(cfg.provider.mm.options.apiKey, "K1");
  assert.equal(cfg.provider.mm.options.baseURL, url);
  assert.equal(cfg.provider.mm.models["mm-1"].limit.context, 4096);
});

test("add updates a 2.x providers entry in place", async () => {
  const cfg0 = JSON.stringify({
    providers: {
      mm: {
        name: "MM",
        package: NATIVE_PKG,
        settings: { baseURL: url, apiKey: "OLD", timeout: 5000 },
        models: { stale: { name: "stale" } },
      },
    },
  }, null, 2) + "\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": cfg0 });
  const out = await add(home, ["--key", "NEW"]);
  assert.match(out, /api key for "mm" in \S*opencode\.jsonc \S*providers\.mm\.settings\.apiKey/);
  const cfg = readCfg(home);
  assert.equal(cfg.provider, undefined, "no legacy section invented");
  const p = cfg.providers.mm;
  assert.equal(p.package, NATIVE_PKG, "the runtime package is kept");
  assert.equal(p.settings.apiKey, "NEW");
  assert.equal(p.settings.timeout, 5000, "unrelated settings are kept");
  assert.equal(p.settings.baseURL, url);
  assert.equal(p.models.stale, undefined, "stale model removed");
  assert.equal(p.models["mm-1"].limit.context, 4096);
  assert.equal(p.models["mm-2"].limit.context, 8192);
});

test("a providers-only config gets a new provider in 2.x shape", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": '{ "providers": {} }\n' });
  const out = await add(home, ["--key", "K1"]);
  assert.match(out, /provider "mm" \(2 models/);
  const cfg = readCfg(home);
  assert.equal(cfg.provider, undefined, "a 2.x file must not grow a 1.x section");
  const p = cfg.providers.mm;
  assert.equal(p.name, "mm");
  assert.equal(p.package, NATIVE_PKG);
  assert.ok(!p.npm, "2.x entries use package, not npm");
  assert.ok(!p.options, "2.x entries keep endpoints in settings");
  assert.equal(p.settings.baseURL, url);
  assert.equal(p.settings.apiKey, "K1");
  assert.deepEqual(p.models["mm-1"].capabilities.input, ["text"]);
  assert.deepEqual(p.models["mm-1"].capabilities.output, ["text"]);
  assert.equal(p.models["mm-1"].capabilities.tools, true);
  assert.equal(p.models["mm-1"].limit.context, 4096);
});

test("when both shapes name one id, add updates the native one OpenCode uses", async () => {
  const cfg0 = JSON.stringify({
    provider: { mm: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://legacy/v1" }, models: { leg: {} } } },
    providers: { mm: { package: NATIVE_PKG, settings: { baseURL: url }, models: {} } },
  }, null, 2) + "\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": cfg0 });
  const out = await add(home, ["--key", "K1"]);
  assert.match(out, /note: mm exists in both "provider" and "providers"/);
  const cfg = readCfg(home);
  assert.equal(cfg.providers.mm.settings.apiKey, "K1");
  assert.equal(cfg.provider.mm.options.apiKey, undefined, "the shadowed legacy entry is left alone");
  assert.deepEqual(Object.keys(cfg.provider.mm.models), ["leg"], "legacy models are not touched");
  assert.ok(cfg.providers.mm.models["mm-1"], "models are reconciled into the native entry");
});

test("sync --apply updates the 2.x entry in place and reads its settings.baseURL", async () => {
  const cfg0 = JSON.stringify({
    providers: {
      mm: {
        package: NATIVE_PKG,
        settings: { baseURL: url },
        models: { "mm-1": { name: "mm-1", limit: { context: 999, output: 4096 } }, gone: { name: "gone" } },
      },
    },
  }, null, 2) + "\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": cfg0 });
  const out = flat(await runCliAsyncP(home, ["sync", "--apply"]));
  assert.match(out, /mm \(\S+, \S*\): 2 on server, 2 in config/);
  assert.match(out, /~ ctx mm-1: 999 -> 4096/);
  assert.match(out, /APPLIED/);
  const cfg = readCfg(home);
  assert.equal(cfg.provider, undefined, "no legacy section invented");
  const p = cfg.providers.mm;
  assert.equal(p.models.gone, undefined);
  assert.equal(p.models["mm-1"].limit.context, 4096);
  assert.equal(p.models["mm-1"].limit.output, 4096, "the configured output limit survives");
  assert.equal(p.models["mm-2"].limit.context, 8192);
});

const modelShapes = [["providers", "modelID", "settings"], ["provider", "id", "options"]];
for (const [section, field, settings] of modelShapes) {
  test(`${section}: add and sync preserve every local alias and its overrides without adding the wire ID`, async () => {
    const cfg = {
      model: "mm/coding",
      [section]: { mm: { [settings]: { baseURL: url }, models: {
        coding: { [field]: "mm-1", name: "Coding", headers: { "X-Tier": "fast" } },
        review: { [field]: "mm-1", name: "Review", limit: { context: 2048, output: 64 } },
      } } },
    };
    const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify(cfg) });
    await runCliAsyncP(home, ["sync", "--apply", "--target", "opencode"]);
    for (const command of [null, ["add", "mm", url, "--target", "opencode"]]) {
      if (command) await runCliAsyncP(home, command);
      const after = readCfg(home);
      const models = after[section].mm.models;
      assert.deepEqual(Object.keys(models).sort(), ["coding", "mm-2", "review"]);
      assert.equal(after.model, "mm/coding");
      assert.equal(models.coding[field], "mm-1");
      assert.deepEqual(models.coding.headers, { "X-Tier": "fast" });
      assert.equal(models.review.name, "Review");
      assert.equal(models.review[field], "mm-1");
      assert.equal(models.review.limit.context, 4096);
      assert.equal(models.review.limit.output, 64);
    }
  });
}

test("a local alias retains its own backend even if its key is also a listed server model", async () => {
  const cfg = { providers: { mm: { settings: { baseURL: url }, models: {
    "mm-1": { modelID: "mm-2", name: "Deployment", limit: { output: 128 } },
  } } } };
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify(cfg) });
  await runCliAsyncP(home, ["sync", "--apply", "--target", "opencode"]);
  const models = readCfg(home).providers.mm.models;
  assert.deepEqual(Object.keys(models), ["mm-1"]);
  assert.equal(models["mm-1"].limit.context, 8192);
  assert.equal(models["mm-1"].modelID, "mm-2");
});

test("a known alias with an unreported context is not treated as a brand-new model", async () => {
  const base = url.replace("/v1", "/unknown/v1");
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify({ providers: {
    mm: { settings: { baseURL: base }, models: { coding: { modelID: "mm-1", limit: { context: 1234 } } } },
  } }) });
  const log = await runCliAsyncP(home, ["sync", "--provider", "mm"]);
  assert.doesNotMatch(log, /ctx .*guess|will prompt/);
});

for (const [section, field, settings] of modelShapes) {
  test(`${section}: interactive set-ctx updates the alias for its wire model and keeps the remaining limits`, async () => {
    const base = url.replace("/v1", "/unknown/v1");
    const cfg = { [section]: { mm: { [settings]: { baseURL: base }, models: {
      coding: { [field]: "mm-1", limit: { context: 1234, input: 800, output: 64 } },
    } } } };
    // Give the child the TTY flag that enables the prompt; send its answer over stdin.
    const home = homeWith({
      ".config/opencode/opencode.jsonc": JSON.stringify(cfg),
      "tty.cjs": 'Object.defineProperty(process.stdin, "isTTY", { value: true });',
    });
    const result = runCliAsync(process.execPath, ["-r", path.join(home, "tty.cjs"), CLI, "set-ctx", "mm"], { env: hermeticEnv(home) });
    result.child.stdin.end("8192\n");
    const { stdout } = await result;
    assert.match(stdout, /updated 1 ctx/);
    assert.deepEqual(readCfg(home)[section].mm.models.coding.limit, { context: 8192, input: 800, output: 64 });
  });
}

for (const [source, expected] of [["no endpoint", /mm.*no baseURL/i], ["rejected credential", /rejected.*key.*401/i]]) {
  test(`set-ctx reports ${source} without changing the OpenCode route`, async () => {
    const settings = source === "no endpoint" ? {} : { baseURL: url.replace("/v1", "/private/v1"), apiKey: "fixture" };
    const cfg = { providers: { mm: { settings, models: { m: {} } } } };
    const home = homeWith({
      ".config/opencode/opencode.jsonc": JSON.stringify(cfg),
      "tty.cjs": 'Object.defineProperty(process.stdin, "isTTY", { value: true });',
    });
    const result = runCliAsync(process.execPath, ["-r", path.join(home, "tty.cjs"), CLI, "set-ctx", "mm"], { env: hermeticEnv(home) });
    result.child.stdin.end();
    await assert.rejects(result, (error) => error.code === 1 && expected.test(error.stderr));
    assert.deepEqual(readCfg(home), cfg);
  });
}

test("an offline OpenCode source shares wire IDs with harnesses that cannot represent its aliases", async () => {
  const base = "http://127.0.0.1:1/v1";
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify({ providers: {
    mm: { package: NATIVE_PKG, settings: { baseURL: base }, models: {
      quick: { modelID: "server-id" }, coding: { modelID: "server-id" },
    } },
  } }), ".hermes/config.yaml": "providers:\n" });
  await runCliAsyncP(home, ["sync", "--apply", "--target", "hermes"]);
  const text = readFileSync(path.join(home, ".hermes/config.yaml"), "utf8");
  assert.match(text, /server-id/);
  assert.doesNotMatch(text, /quick|coding/);
});

for (const cmd of ["add", "sync"]) {
  test(`${cmd} rejects invalid generated capabilities before touching the OpenCode file`, async () => {
    const base = url.replace("/v1", "/bad/v1");
    const text = JSON.stringify({ providers: { mm: { settings: { baseURL: base }, models: {} } } });
    const home = homeWith({ ".config/opencode/opencode.jsonc": text });
    const args = cmd === "sync" ? ["sync", "--apply", "--provider", "mm"] : ["add", "mm", base, "--target", "opencode"];
    await assert.rejects(runCliAsyncP(home, args), { code: 1 });
    const dir = path.join(home, ".config/opencode");
    assert.equal(readFileSync(path.join(dir, "opencode.jsonc"), "utf8"), text);
    assert.deepEqual(readdirSync(dir), ["opencode.jsonc"]);
  });
}

test("an unrelated pre-existing validation error does not block a valid update", async () => {
  const broken = { models: { m: { modalities: { input: 12 } } } };
  const cfg = { provider: { unrelated: broken }, providers: { mm: { settings: { baseURL: url }, models: {} } } };
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify(cfg) });
  await runCliAsyncP(home, ["sync", "--apply", "--provider", "mm"]);
  const after = readCfg(home);
  assert.deepEqual(after.provider.unrelated, broken);
  assert.ok(after.providers.mm.models["mm-1"]);
});

test("changing an already-invalid capability to a different invalid value is refused", async () => {
  const base = url.replace("/v1", "/bad/v1");
  const text = JSON.stringify({ providers: { mm: { settings: { baseURL: base }, models: {
    invalid: { capabilities: { input: ["text", false] } },
  } } } });
  const home = homeWith({ ".config/opencode/opencode.jsonc": text });
  await assert.rejects(runCliAsyncP(home, ["sync", "--apply", "--provider", "mm"]), { code: 1 });
  assert.equal(readFileSync(path.join(home, ".config/opencode/opencode.jsonc"), "utf8"), text);
});

test("sync --apply backfills release dates when dates are the only drift", async () => {
  const cfg0 = JSON.stringify({
    providers: {
      mm: {
        package: NATIVE_PKG,
        settings: { baseURL: url },
        models: {
          "mm-1": { name: "mm-1", limit: { context: 4096, output: 65536 } },
          "mm-2": { name: "mm-2", limit: { context: 8192, output: 65536 } },
        },
      },
    },
  }, null, 2) + "\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": cfg0 });
  const report = flat(await runCliAsyncP(home, ["sync"]));
  assert.match(report, /~ release date mm-1: missing -> \d{4}-\d{2}-\d{2}/);
  assert.match(report, /~ release date mm-2: missing -> \d{4}-\d{2}-\d{2}/);
  assert.match(report, /2 change\(s\) pending/);
  const out = flat(await runCliAsyncP(home, ["sync", "--apply"]));
  assert.match(out, /APPLIED 2 change\(s\)/);
  const cfg = readCfg(home);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(cfg.providers.mm.models["mm-1"].releaseDate, today);
  assert.equal(cfg.providers.mm.models["mm-2"].releaseDate, today);
});

test("list marks 2.x entries and reads their settings", async () => {
  const cfg0 = JSON.stringify({
    provider: { old: { options: { baseURL: "http://o/v1" }, models: {} } },
    providers: { mm: { settings: { baseURL: url, apiKey: "K9" }, models: { a: {}, b: {} } } },
  }, null, 2) + "\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": cfg0 });
  const out = flat(await runCliAsyncP(home, ["list"]));
  assert.match(out, /mm \(2\.x\) 2 models http:\/\/127\.0\.0\.1:\d+\/v1 key \(config\)/);
  assert.match(out, /old 0 models http:\/\/o\/v1 no-key/);
});

test("OPENCODE_CONFIG names the explicit file provider-sync reads and writes", async () => {
  const GLOBAL = '{ "provider": { "glob": { "options": { "baseURL": "http://g/v1" }, "models": {} } } }\n';
  const home = homeWith({
    ".config/opencode/opencode.jsonc": GLOBAL,
    "custom.jsonc": '{ "providers": {} }\n',
  });
  const explicit = path.join(home, "custom.jsonc");
  const out = await addEnv(home, ["--key", "K1"], { OPENCODE_CONFIG: explicit });
  assert.match(out, /provider "mm"/);
  assert.equal(readFileSync(path.join(home, ".config/opencode/opencode.jsonc"), "utf8"), GLOBAL,
    "the global file is not touched when OPENCODE_CONFIG points elsewhere");
  const cfg = readCfg(home, "custom.jsonc");
  assert.equal(cfg.providers.mm.settings.apiKey, "K1");
  assert.equal(cfg.providers.mm.settings.baseURL, url);
  const listed = flat(await runCliAsyncP(home, ["list"], { OPENCODE_CONFIG: explicit }));
  assert.match(listed, /custom\.jsonc/);
  assert.match(listed, /mm \(2\.x\) 2 models/);
});

test("a confirmed V2 install leaves a V1-only config.json alone and creates an active config on add", async () => {
  const CONFIG_JSON = '{ "provider": { "p": { "options": { "baseURL": "http://p/v1" }, "models": {} } } }\n';
  const run = (home, extraEnv) => runCliAsync(process.execPath, [CLI, "list"], { env: hermeticEnv(home, extraEnv) });
  if (process.platform === "win32") return; // spawn/env plumbing below is POSIX-only in CI
  const withDb = homeWith({
    ".config/opencode/config.json": CONFIG_JSON,
    ".config/opencode/cli.json": "{}",
    ".local/share/opencode/opencode.db": "x",
    ".local/share/opencode/auth.json": "{}",
  });
  const r1 = await run(withDb, { XDG_DATA_HOME: path.join(withDb, ".local/share") });
  assert.match(r1.stdout, /opencode\.jsonc: no config file/);
  assert.doesNotMatch(flat(r1.stdout), /p 0 models http:\/\/p\/v1/);
  await add(withDb, ["--target", "opencode"]);
  assert.ok(readCfg(withDb).providers.mm);
  assert.equal(readFileSync(path.join(withDb, ".config/opencode/config.json"), "utf8"), CONFIG_JSON);
  const v1 = homeWith({
    ".config/opencode/config.json": CONFIG_JSON,
    ".local/share/opencode/opencode.db": "x",
    ".local/share/opencode/auth.json": "{}",
  });
  const r2 = await run(v1, { XDG_DATA_HOME: path.join(v1, ".local/share") });
  assert.doesNotMatch(r2.stderr, /1\.x config name/);
  assert.match(flat(r2.stdout), /p 0 models http:\/\/p\/v1/);
});

test("a flag that means nothing for the command is refused with a hint", () => {
  // these used to be accepted and silently ignored: sync --no-hermes synced
  // both harnesses, list --key K dropped the key, add --apply added anyway
  const home = homeWith({ ".config/opencode/opencode.jsonc": '{ "provider": {} }\n' });
  assert.throws(() => runCli(home, ["sync", "--no-hermes"]), /--no-hermes is for add/);
  assert.throws(() => runCli(home, ["list", "--key", "K"]), /--key is not used by list/);
  assert.throws(() => runCli(home, ["add", "x", "http://h/v1", "--apply"]), /--apply is for sync/);
  assert.throws(() => runCli(home, ["set-ctx", "x", "--target", "hermes"]), /--target is not used by set-ctx/);
});

test("positional arguments are checked per command", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": '{ "provider": {} }\n' });
  assert.throws(() => runCli(home, ["list", "extra"]), /unexpected argument "extra"/);
  assert.throws(() => runCli(home, ["add", "only-id"]), /usage: provider-sync add <id> <baseURL>/);
  assert.throws(() => runCli(home, ["sync", "oops"]), /unexpected argument "oops"/);
  assert.throws(() => runCli(home, ["set-ctx"]), /usage: provider-sync set-ctx <provider>/);
});

test("sync --provider refuses unknown, disabled and hermes-targeted requests", () => {
  const home = homeWith({
    ".config/opencode/opencode.jsonc": JSON.stringify({
      provider: { mm: { options: { baseURL: "http://127.0.0.1:9/v1" }, models: {} }, off: { options: { baseURL: "http://127.0.0.1:9/v1" }, models: {} } },
      disabled_providers: ["off"],
    }) + "\n",
  });
  assert.throws(() => runCli(home, ["sync", "--provider", "nope", "--target", "opencode"]), /unknown provider "nope"/);
  assert.throws(() => runCli(home, ["sync", "--provider", "mm", "--target", "hermes"]), /--provider is only for the opencode target/);
  assert.throws(() => runCli(home, ["sync", "--provider", "off", "--target", "opencode"]), /is disabled \(disabled_providers/);
});

test("--help works on any command and wins over argument trouble", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": '{ "provider": {} }\n' });
  const out = runCli(home, ["add", "--help"]);
  assert.match(out, /add <id> <baseURL>/);
  const out2 = runCli(home, ["list", "-h"]);
  assert.match(out2, /provider-sync/);
  const ver = runCli(home, ["list", "--version"]).trim();
  assert.match(ver, /^\d+\.\d+\.\d+$/);
});

// ---------- migrate: legacy provider.<id> -> native providers.<id> ----------
const LEGACY_MM = () => JSON.stringify({
  provider: {
    mm: {
      name: "MM",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "http://old/v1", apiKey: "K1", timeout: 5000 },
      env: ["MM_API_KEY"],
      models: {
        "mm-1": {
          name: "MM 1",
          modalities: { input: ["text", "image"], output: ["text"] },
          tool_call: true,
          reasoning: true,
          release_date: "2025-01-01",
          limit: { context: 4096, output: 1024 },
          cost: { input: 1, output: 2 },
          family: "qwen",
        },
        "mm-2": { attachment: true, limit: { context: 8192, output: 2048 } },
      },
    },
    keep: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://keep/v1" }, models: {} },
  },
}, null, 2) + "\n";
const migrate = (home, args = []) => flat(runCli(home, ["migrate", "--target", "opencode", ...args]));
const migrateAsync = async (home, args = []) => flat(await runCliAsyncP(home, ["migrate", "--target", "opencode", ...args]));

test("migrate converts a legacy provider into the native 2.x shape", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": LEGACY_MM() });
  const out = migrate(home, ["--apply"]);
  assert.match(out, /mm: migrated|migrated.*mm/);
  const cfg = readCfg(home);
  assert.equal(cfg.provider, undefined, "the legacy section is gone");
  assert.ok(cfg.providers.keep, "every legacy provider becomes native, even an empty one");
  const p = cfg.providers.mm;
  assert.equal(p.name, "MM");
  assert.equal(p.package, "aisdk:@ai-sdk/openai-compatible");
  assert.equal(p.npm, undefined);
  assert.equal(p.options, undefined);
  assert.equal(p.settings.baseURL, "http://old/v1");
  assert.equal(p.settings.apiKey, "K1");
  assert.equal(p.settings.timeout, 5000);
  assert.deepEqual(p.env, ["MM_API_KEY"], "provider-level fields survive");
  const m1 = p.models["mm-1"];
  assert.deepEqual(m1.capabilities.input, ["text", "image"]);
  assert.deepEqual(m1.capabilities.output, ["text"]);
  assert.equal(m1.capabilities.tools, true);
  assert.deepEqual(m1.capabilities.reasoning, { supported: true });
  assert.equal(m1.releaseDate, "2025-01-01");
  assert.deepEqual(m1.limit, { context: 4096, output: 1024 });
  assert.deepEqual(m1.cost, { input: 1, output: 2 }, "unknown-but-valid fields survive");
  assert.equal(m1.family, "qwen");
  assert.equal(m1.modalities, undefined);
  assert.equal(m1.release_date, undefined);
  const m2 = p.models["mm-2"];
  assert.ok(m2.capabilities.input.includes("image"), "attachment implies image input");
});

test("migrate without --apply reports and writes nothing", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": LEGACY_MM() });
  const before = readFileSync(path.join(home, ".config/opencode/opencode.jsonc"), "utf8");
  const out = migrate(home);
  assert.match(out, /would be migrated|would migrate/);
  assert.equal(readFileSync(path.join(home, ".config/opencode/opencode.jsonc"), "utf8"), before);
});

test("migrate preserves an inherited Anthropic runtime and model capabilities with a V1 endpoint override", () => {
  const cfg = { model: "anthropic/claude", provider: {
    anthropic: { api: url, models: { claude: { id: "claude-sonnet" } } },
  } };
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify(cfg) });
  migrate(home, ["--apply"]);
  const after = readCfg(home);
  assert.equal(after.provider, undefined);
  assert.equal(after.model, "anthropic/claude");
  const anthropic = after.providers.anthropic;
  assert.equal(anthropic.package, undefined, "the catalog selects Anthropic's runtime");
  assert.equal(anthropic.settings.baseURL, url);
  assert.equal(anthropic.api, undefined);
  assert.deepEqual(anthropic.models.claude, { modelID: "claude-sonnet" });
});

test("migrate preserves the effective endpoint and translates V1 request overlays and variants", () => {
  const cfg = { provider: { mm: {
    npm: "@ai-sdk/openai-compatible", api: "https://fallback.invalid/v1",
    options: { baseURL: url, apiKey: "{env:MM_KEY}", headers: { "X-Gateway": "mm" },
      body: { metadata: { gateway: true } }, setCacheKey: true },
    models: { user: { id: "mm-1", headers: { "X-Model": "user" }, options: { reasoningEffort: "medium", top_k: 4 },
      status: "deprecated", cost: { input: 1, output: 2, cache_read: 0.1 }, variants: {
      low: { reasoningEffort: "low" }, high: { reasoningEffort: "high", top_k: 8 },
    } } },
  } } };
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify(cfg) });
  migrate(home, ["--apply"]);
  const after = readCfg(home);
  assert.equal(after.provider, undefined);
  const mm = after.providers.mm;
  assert.deepEqual(mm.settings, { baseURL: url, apiKey: "{env:MM_KEY}" });
  assert.deepEqual(mm.headers, { "X-Gateway": "mm" });
  assert.deepEqual(mm.body, { metadata: { gateway: true } });
  assert.deepEqual(mm.compatibility, { supportsPromptCacheKey: true });
  assert.deepEqual(mm.models.user.headers, { "X-Model": "user" });
  assert.deepEqual(mm.models.user.settings, { reasoningEffort: "medium" });
  assert.deepEqual(mm.models.user.body, { top_k: 4 });
  assert.equal(mm.models.user.disabled, true);
  assert.deepEqual(mm.models.user.cost, { input: 1, output: 2, cache: { read: 0.1 } });
  assert.deepEqual(mm.models.user.variants, [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "high", settings: { reasoningEffort: "high" }, body: { top_k: 8 } },
  ]);
});

test("migrate leaves untranslatable providers intact while converting a valid sibling", () => {
  const bad = {
    headers: { options: { headers: { "X-Invalid": ["a"] } } },
    variants: { models: { broken: { variants: { high: "wrong shape" } } } },
    filtered: { whitelist: ["custom"] },
    conflictingInput: { models: { m: { attachment: false, modalities: { input: ["text", "image"] } } } },
    timeout: { options: { timeout: "no-timeout" } },
    transport: { options: { transport: "sse" } },
    encoding: { models: { m: { variants: { fast: { encoding: {} } } } } },
    badDate: { models: { m: { release_date: "soon" } } },
    "google-vertex-anthropic": { models: { m: {} } },
  };
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify({
    provider: { ...bad, good: { name: "keep me" } },
  }) });
  const log = migrate(home, ["--apply"]);
  const cfg = readCfg(home);
  assert.deepEqual(cfg.provider, bad);
  assert.deepEqual(Object.keys(cfg.providers), ["good"]);
  for (const id of Object.keys(bad)) assert.match(log, new RegExp(`${id}: skipped`));
});

test("migrate skips an entry it cannot convert without losing a field", () => {
  const cfg0 = JSON.stringify({
    provider: { bad: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://bad/v1" },
      models: { m: { interleaved: true } } } },
  }, null, 2) + "\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": cfg0 });
  const out = migrate(home, ["--apply"]);
  assert.match(out, /bad: skipped — .*interleaved/);
  const cfg = readCfg(home);
  assert.ok(cfg.provider.bad, "the legacy entry stays");
  assert.equal(cfg.providers, undefined);
});

test("migrate drops a model field neither shape defines and says so", () => {
  // A field outside both schemas is already dead config: OpenCode's own v1
  // decoder ignores excess properties, and its migration drops them. Refusing
  // to migrate would leave the whole provider legacy (and its models hidden in
  // the desktop picker) to protect a value that was never read.
  const cfg0 = JSON.stringify({
    provider: { mm: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://old/v1" },
      models: { "mm-1": { name: "MM 1", think: "high" } } } },
  }, null, 2) + "\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": cfg0 });
  const out = migrate(home, ["--apply"]);
  assert.match(out, /mm: dropped unknown field "think" on model "mm-1"/);
  assert.match(out, /mm: migrated/);
  const cfg = readCfg(home);
  assert.equal(cfg.provider, undefined, "the conversion still happens");
  assert.equal(cfg.providers.mm.models["mm-1"].think, undefined, "the dead field is gone");
  assert.equal(cfg.providers.mm.models["mm-1"].name, "MM 1");
});

test("migrate never shadows an existing native provider", () => {
  const cfg0 = JSON.stringify({
    provider: { mm: { options: { baseURL: "http://legacy/v1" }, models: {} } },
    providers: { mm: { name: "Native", package: NATIVE_PKG, settings: { baseURL: url }, models: {} } },
  }, null, 2) + "\n";
  const home = homeWith({ ".config/opencode/opencode.jsonc": cfg0 });
  const out = migrate(home, ["--apply"]);
  assert.match(out, /mm: skipped — providers\.mm already exists/);
  const cfg = readCfg(home);
  assert.equal(cfg.providers.mm.name, "Native", "the entry OpenCode uses is untouched");
  assert.ok(cfg.provider.mm, "the shadowed legacy entry stays");
});

test("migrate is idempotent and keeps the file valid", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": LEGACY_MM() });
  migrate(home, ["--apply"]);
  const again = migrate(home, ["--apply"]);
  assert.match(again, /nothing to migrate/);
  const cfg = readCfg(home);
  assert.deepEqual(Object.keys(cfg.providers), ["mm", "keep"]);
  // the migrated entry still syncs and lists like a native one
  const listed = flat(await runCliAsyncP(home, ["list"]));
  assert.match(listed, /mm \(2\.x\)/);
  const sync = await migrateAsync(home, ["--apply"]);
  assert.match(sync, /nothing to migrate/);
});

test("migrate refuses a target other than opencode", () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": LEGACY_MM() });
  try { runCli(home, ["migrate", "--target", "hermes"]); assert.fail("expected a refusal"); }
  catch (e) { assert.match(String(e.stderr), /migrate.*opencode/); }
});

test("migrate without an OpenCode config is an error", () => {
  const home = homeWith({ ".keep": "" });
  try { runCli(home, ["migrate", "--target", "opencode"]); assert.fail("expected an error"); }
  catch (e) { assert.match(String(e.stderr), /no .*opencode/i); }
});
