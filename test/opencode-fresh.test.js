// A fresh OpenCode 2.x install runs on the models built into the binary and
// creates no opencode.jsonc. Reporting that as "not found — skipped" reads as
// "OpenCode is not installed", which sends the user looking for an install
// problem that does not exist. A missing config next to an OpenCode data
// directory means "nothing to sync yet", and `add` is how a config appears.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCliAsyncP, flat } from "./helpers.js";

const made = [];
const homeWith = (files) => {
  const home = mkdtempSync(path.join(tmpdir(), "ps-oc-fresh-"));
  made.push(home);
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(home, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, content);
  }
  return home;
};
after(() => { for (const h of made) rmSync(h, { recursive: true, force: true }); });

// OpenCode 2.x creates its data directory (and database) on first run, whether
// or not the user ever writes a config.
const freshInstall = () => homeWith({ ".local/share/opencode/opencode.db": "" });
const dataEnv = (home) => ({ XDG_DATA_HOME: path.join(home, ".local/share") });

test("list explains a missing config on a fresh OpenCode install", async () => {
  const home = freshInstall();
  const out = flat(await runCliAsyncP(home, ["list"], dataEnv(home)));

  assert.match(out, /opencode \S*opencode\.jsonc: no config file/);
  assert.match(out, /built-in models/);
  assert.match(out, /provider-sync add/);
  assert.doesNotMatch(out, /opencode .*not found/);
});

test("sync reports nothing to sync on a fresh OpenCode install and writes nothing", async () => {
  const home = freshInstall();
  const out = flat(await runCliAsyncP(home, ["sync"], dataEnv(home)));

  assert.match(out, /opencode .*no config file/);
  assert.match(out, /provider-sync add/);
  assert.doesNotMatch(out, /opencode .*not found/);
  assert.equal(existsSync(path.join(home, ".config/opencode/opencode.jsonc")), false,
    "a read-only run must not create the config");
});

test("a machine with no OpenCode traces keeps the not-found line", async () => {
  const home = homeWith({ ".keep": "" });
  const out = flat(await runCliAsyncP(home, ["sync"], dataEnv(home)));

  assert.match(out, /opencode .*not found — skipped/);
});

test("a fresh install with --target opencode is not an error, and nothing to mesh writes no config", async () => {
  const home = freshInstall();
  const out = flat(await runCliAsyncP(home, ["sync", "--target", "opencode"], dataEnv(home)));
  assert.match(out, /no config file/);
  assert.match(out, /mesh: in sync/);
  assert.equal(existsSync(path.join(home, ".config/opencode/opencode.jsonc")), false,
    "with no source to mesh from there is nothing to create");
});

test("an explicit OpenCode target can import another harness even before OpenCode is installed", async () => {
  const home = homeWith({ ".hermes/config.yaml": "providers:\n  local:\n    api: http://127.0.0.1:1/v1\n    models:\n      cached: {}\n" });
  const cfg = path.join(home, ".config/opencode/opencode.jsonc");
  await runCliAsyncP(home, ["sync", "--target=opencode"], dataEnv(home));
  assert.equal(existsSync(cfg), false);
  const applied = await runCliAsyncP(home, ["sync", "--target=opencode", "--apply"], dataEnv(home));
  assert.doesNotMatch(applied, /^opencode .*not found — skipped/m);
  const created = JSON.parse(readFileSync(cfg, "utf8"));
  assert.ok((created.provider ?? created.providers).local.models.cached);
});

test("a URL-free catalog override is skipped in a sweep but cannot be explicitly synced", async () => {
  const home = homeWith({ ".config/opencode/opencode.jsonc": JSON.stringify({ providers: { anthropic: { settings: { timeout: 1000 } } } }) });
  const out = await runCliAsyncP(home, ["sync", "--target=opencode"], dataEnv(home));
  assert.match(out, /anthropic: .*no baseURL.*skipped/);
  await assert.rejects(runCliAsyncP(home, ["sync", "--provider=anthropic"], dataEnv(home)), /anthropic.*no baseURL/);
});

test("sync --provider neither contacts nor rewrites unrelated harnesses", async () => {
  let requests = 0;
  const other = http.createServer((req, res) => {
    requests++;
    res.setHeader("Content-Type", "application/json");
    if (req.url !== "/v1/models") res.statusCode = 404;
    res.end(JSON.stringify({ data: [{ id: "live" }] }));
  });
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${other.address().port}/v1`;
    const files = {
      ".config/opencode/opencode.jsonc": JSON.stringify({ provider: { alpha: { options: { baseURL: "http://127.0.0.1:1/v1" } } } }),
      ".hermes/config.yaml": `providers:\n  other:\n    api: ${url}\n    default_model: previous\n    models:\n      previous: {}\n`,
      ".dsh/settings.yaml": `llm-pi-ai:\n  providers:\n    other:\n      api: openai-completions\n      baseURL: ${url}\n      models:\n        - id: previous\n`,
    };
    const home = homeWith(files);
    for (const extra of [[], ["--target=all", "--apply"]]) {
      const report = await runCliAsyncP(home, ["sync", "--provider=alpha", ...extra], dataEnv(home));
      assert.match(report, /mesh: skipped — --provider/);
      assert.equal(requests, 0);
      for (const [file, text] of Object.entries(files))
        assert.equal(readFileSync(path.join(home, file), "utf8"), text);
    }
  } finally { other.close(); }
});
