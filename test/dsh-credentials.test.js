// The dsh credential store is shared even when the profile patches are not.
// Exercise the real writer without probing a server, and the remove CLI with
// both its projected (dry-run) and persisted provider maps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLI, hermeticEnv, pinHomeForImport } from "./helpers.js";
import { parseDshPatch, parseDshStore } from "../lib/dsh-yaml.js";

const WEB = ".dsh/profiles/web/cordis.patch.yml";
const OTHER = ".dsh/profiles/other/cordis.patch.yml";
const STORE = ".dsh/.credentials.yaml";
const patch = (routes) => `- id: llm-pi-ai\n  config:\n    providers:\n${routes}`;
const route = (id, ref) => `      ${id}:\n        baseURL: http://${id}.example/v1\n${ref ? `        apiKeyEnv: ${ref}\n` : ""}`;
const store = (refs, records = "") => `version: 1\n${refs ? `refs:\n${refs}` : "refs: {}\n"}${records ? `records:\n${records}` : ""}`;

async function fixture(t, files) {
  const home = mkdtempSync(path.join(tmpdir(), "ps-dsh-credentials-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = (rel) => path.join(home, rel);
  const read = (rel) => readFileSync(file(rel), "utf8");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(file(rel)), { recursive: true });
    writeFileSync(file(rel), text);
  }
  pinHomeForImport(home);
  const { dshUpsert, dshPurgeArgs, dshStorePurge } = await import(`../bin/provider-sync.js?home=${encodeURIComponent(home)}`);
  return {
    file, read,
    add(id, opts = {}) {
      return dshUpsert({ id, name: id, base: `http://${id}.example/v1`, models: [{ id: "m" }], create: true, ...opts });
    },
    purgeRoutes(entries, survivors, dryRun) {
      const args = dshPurgeArgs({ entries, dPlan: { file: file(WEB), providers: survivors } });
      return dshStorePurge({ ...args, dryRun });
    },
    purge(flag) {
      const r = spawnSync(process.execPath, [CLI, "remove", "lab", "--target", "dsh", "--purge-credentials", flag], {
        env: hermeticEnv(home), encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout + r.stderr;
    },
  };
}

test("generated refs do not collide with another route, even in one writer process", async (t) => {
  const f = await fixture(t, { [WEB]: "[]\n" });
  const first = f.add("lab-one", { keyFlag: "first" });
  assert.equal(first.status, "created");
  const before = f.read(STORE);
  const preview = f.add("lab.one", { keyFlag: "second", dryRun: true });
  assert.equal(f.read(STORE), before);
  const second = f.add("lab.one", { keyFlag: "second" });
  assert.equal(second.ref, preview.ref);
  assert.notEqual(second.ref, first.ref, "the two servers must not use the same credential");
  assert.equal(parseDshPatch(f.read(WEB)).providers["lab.one"].apiKeyEnv, second.ref);
  const refs = parseDshStore(f.read(STORE)).refs;
  assert.equal(refs.get(first.ref).value, "first");
  assert.equal(refs.get(second.ref).value, "second");
  const written = f.read(STORE);
  assert.equal(f.add("lab.one", { keyFlag: "second" }).ref, second.ref);
  assert.equal(f.read(STORE), written);
});

for (const source of ["another profile", "launch environment", "home .env", "stored value", "record dependency"]) {
  test(`a new keyless route never adopts a ref reserved by ${source}`, async (t) => {
    const ref = "PS_DSH_RESERVED_API_KEY";
    const files = { [WEB]: "[]\n" };
    if (source === "another profile") files[OTHER] = patch(route("other", ref));
    if (source === "launch environment") {
      const old = process.env[ref];
      process.env[ref] = "launch-value";
      t.after(() => { if (old === undefined) delete process.env[ref]; else process.env[ref] = old; });
    }
    if (source === "home .env") files[".dsh/.env"] = `export ${ref}=home-value\n`;
    if (source === "stored value") files[STORE] = store(`  ${ref}: other-value\n`);
    if (source === "record dependency") files[STORE] = store("", `  other-scope/other:\n    kind: api-key\n    env:\n      ${ref}: bound\n`);
    const f = await fixture(t, files);
    const result = f.add("ps-dsh-reserved");
    assert.equal(result.status, "created", result.why);
    assert.notEqual(result.ref, ref);
    assert.equal(parseDshStore(f.read(STORE)).refs.get(result.ref).value, "dummy");
  });
}

test("an intentional shared ref stays shared until a different key is requested", async (t) => {
  const f = await fixture(t, {
    [WEB]: patch(route("lab", "TEAM_KEY")),
    [OTHER]: patch(route("lab", "TEAM_KEY")),
    [STORE]: store("  TEAM_KEY: original\n"),
  });
  assert.equal(f.add("lab").ref, "TEAM_KEY");
  assert.equal(f.add("lab", { keyFlag: "original" }).ref, "TEAM_KEY");
  const next = f.add("lab", { keyFlag: "new-value" });
  assert.equal(next.status, "updated", next.why);
  assert.notEqual(next.ref, "TEAM_KEY");
  const refs = parseDshStore(f.read(STORE)).refs;
  assert.equal(refs.get("TEAM_KEY").value, "original");
  assert.equal(refs.get(next.ref).value, "new-value");
  assert.equal(parseDshPatch(f.read(OTHER)).providers.lab.apiKeyEnv, "TEAM_KEY");
});

test("a borrowed key does not rotate an existing shared reference", async (t) => {
  const before = store("  TEAM_KEY: original\n");
  const f = await fixture(t, { [WEB]: patch(route("lab", "TEAM_KEY") + route("other", "TEAM_KEY")), [STORE]: before });
  const updated = f.add("lab", { keyRaw: "borrowed" });
  assert.equal(updated.status, "updated", updated.why);
  assert.equal(updated.ref, "TEAM_KEY");
  assert.equal(f.read(STORE), before);
});

test("a new route does not inherit another profile's sign-in by id", async (t) => {
  const before = store("", "  llm-pi-ai/lab:\n    kind: grant\n");
  const f = await fixture(t, { [WEB]: "[]\n", [OTHER]: patch(route("lab")), [STORE]: before });
  const result = f.add("lab");
  assert.ok(result.ref);
  assert.equal(parseDshStore(f.read(STORE)).refs.get(result.ref).value, "dummy");
  assert.match(f.read(STORE), /llm-pi-ai\/lab:\n    kind: grant/);
});

test("declaring an otherwise unclaimed signed-in route preserves its sign-in", async (t) => {
  const before = store("", "  llm-pi-ai/lab:\n    kind: grant\n");
  const f = await fixture(t, { [WEB]: "[]\n", [STORE]: before });
  const result = f.add("lab");
  assert.equal(result.status, "created", result.why);
  assert.equal(result.ref, null);
  assert.equal(f.read(STORE), before);
});

const record = "  llm-pi-ai/lab:\n    kind: api-key\n    env:\n      TEAM_KEY: bound\n";
for (const ref of [null, "OTHER_KEY"]) {
  test(`purge keeps the sign-in and its dependency when another lab route uses ${ref || "record auth"}`, async (t) => {
    const before = store("  TEAM_KEY: shared\n", record);
    const f = await fixture(t, { [WEB]: patch(route("lab", "TEAM_KEY")), [OTHER]: patch(route("lab", ref)), [STORE]: before });
    const preview = f.purge("--dry-run");
    assert.doesNotMatch(preview, /would remove .*?(llm-pi-ai\/lab|TEAM_KEY)/);
    assert.match(preview, /llm-pi-ai\/lab.*kept/);
    assert.equal(f.read(STORE), before);
    const applied = f.purge("--apply");
    assert.match(applied, /TEAM_KEY.*kept/);
    assert.equal(f.read(STORE), before);
    assert.equal(parseDshPatch(f.read(WEB)).providers.lab, undefined, "only the route in web was removed");
  });
}

test("a surviving record owner does not keep an unrelated private route ref", async (t) => {
  const f = await fixture(t, {
    [WEB]: patch(route("lab", "PRIVATE_KEY")), [OTHER]: patch(route("lab")),
    [STORE]: store("  PRIVATE_KEY: removed\n  TEAM_KEY: retained\n", record),
  });
  const preview = f.purge("--dry-run");
  assert.match(preview, /would remove PRIVATE_KEY from/);
  assert.match(preview, /llm-pi-ai\/lab.*kept/);
  f.purge("--apply");
  assert.equal(f.read(STORE), store("  TEAM_KEY: retained\n", record));
});

test("purge removes the last owner's record and private dependencies, keeping shared ones", async (t) => {
  const sibling = "  other-scope/neighbor:\n    kind: api-key\n    env:\n      TEAM_KEY: bound\n";
  const before = store("  TEAM_KEY: shared\n  PRIVATE_KEY: owned\n", record + "      PRIVATE_KEY: bound\n" + sibling);
  const f = await fixture(t, { [WEB]: patch(route("lab")), [STORE]: before });
  const preview = f.purge("--dry-run");
  assert.match(preview, /would remove [^\n]*PRIVATE_KEY/);
  assert.match(preview, /would remove [^\n]*llm-pi-ai\/lab/);
  assert.equal(f.read(STORE), before);
  f.purge("--apply");
  assert.equal(f.read(STORE), store("  TEAM_KEY: shared\n", sibling));
});

test("purge of a records-only store has the same result as its preview", async (t) => {
  const before = "version: 1\nrecords:\n  llm-pi-ai/lab:\n    kind: grant\n    payload:\n      token: signed-in\n";
  const f = await fixture(t, { [WEB]: patch(route("lab")), [STORE]: before });
  assert.match(f.purge("--dry-run"), /would remove llm-pi-ai\/lab/);
  f.purge("--apply");
  assert.doesNotMatch(f.read(STORE), /llm-pi-ai\/lab/);
  assert.equal(parseDshPatch(f.read(WEB)).providers.lab, undefined);
});

test("one purge plan handles multiple actual route ids sharing refs and records", async (t) => {
  const records = record + "  llm-pi-ai/alias:\n    kind: grant\n";
  const f = await fixture(t, {
    [WEB]: patch(route("lab", "TEAM_KEY") + route("alias", "ALIAS_KEY") + route("keep", "ALIAS_KEY")),
    [OTHER]: patch(route("lab")), [STORE]: store("  TEAM_KEY: shared\n  ALIAS_KEY: shared\n", records),
  });
  const { lab, alias, ...survivors } = parseDshPatch(f.read(WEB)).providers;
  const entries = [["lab", lab], ["alias", alias]];
  const before = f.read(STORE);
  const preview = f.purgeRoutes(entries, survivors, true);
  assert.deepEqual(preview.removed, ["llm-pi-ai/alias"]);
  assert.deepEqual(preview.kept.sort(), ["ALIAS_KEY", "TEAM_KEY", "llm-pi-ai/lab"]);
  assert.equal(f.read(STORE), before);
  assert.deepEqual(f.purgeRoutes(entries, survivors, false).removed, preview.removed);
  assert.equal(f.read(STORE), store("  TEAM_KEY: shared\n  ALIAS_KEY: shared\n", record));
});

for (const [why, otherFiles] of [
  ["unreadable profile", { [OTHER]: "- id: llm-pi-ai\n  config: !!js configured\n" }],
  ["uninspectable record dependencies", { [STORE]: store("  TEAM_KEY: shared\n", record + "  other-scope/other:\n    kind: api-key\n    env: {TEAM_KEY: bound}\n") }],
  ["duplicate refs sections", { [STORE]: store("  TEAM_KEY: shared\n", record) + "refs:\n  EXTRA: value\n" }],
  ["an aliased store value", { [STORE]: store("  TEAM_KEY: &account private-value\n  ANOTHER_KEY: *account\n", record) }],
  ["a credential dependency hidden in a grant payload", { [STORE]: store("  TEAM_KEY: &account private-value\n", record + "  other-scope/other:\n    kind: grant\n    payload:\n      session: *account\n") }],
  ["a non-scalar credential", { [STORE]: store("  TEAM_KEY: shared\n  UNKNOWN:\n    binding: TEAM_KEY\n", record) }],
  ["an unknown kind of credential record", { [STORE]: store("  TEAM_KEY: shared\n", record + "  other-scope/other:\n    kind: future-type\n    secretRef: TEAM_KEY\n") }],
  ["an uninspectable removed route", { [WEB]: patch("      lab:\n        apiKeyEnv: [ambiguous]\n") }],
]) {
  test(`purge preserves the entire store on ${why}`, async (t) => {
    const files = { [WEB]: patch(route("lab", "TEAM_KEY")), [STORE]: store("  TEAM_KEY: shared\n", record), ...otherFiles };
    const f = await fixture(t, files);
    const preview = f.purge("--dry-run");
    assert.doesNotMatch(preview, /would remove .*?(TEAM_KEY|llm-pi-ai\/lab)/);
    assert.match(preview, /cannot (?:read|inspect).*keep/is);
    f.purge("--apply");
    assert.equal(f.read(STORE), files[STORE]);
    assert.equal(parseDshPatch(f.read(WEB)).providers.lab, undefined);
  });
}

test("a symlinked profile counts as a sign-in owner", { skip: process.platform === "win32" }, async (t) => {
  const before = store("", record);
  const f = await fixture(t, { [WEB]: patch(route("lab")), "linked/cordis.patch.yml": patch(route("lab")), [STORE]: before });
  symlinkSync(f.file("linked"), f.file(".dsh/profiles/linked"), "dir");
  assert.doesNotMatch(f.purge("--dry-run"), /would remove/);
  f.purge("--apply");
  assert.equal(f.read(STORE), before);
});

test("an unreadable credential store is kept while the route is removed as previewed", async (t) => {
  const original = patch(route("lab", "TEAM_KEY"));
  const f = await fixture(t, { [WEB]: original });
  mkdirSync(f.file(STORE));
  assert.match(f.purge("--dry-run"), /TEAM_KEY.*kept/);
  assert.equal(f.read(WEB), original);
  assert.match(f.purge("--apply"), /TEAM_KEY.*kept/);
  assert.equal(parseDshPatch(f.read(WEB)).providers.lab, undefined);
  assert.ok(statSync(f.file(STORE)).isDirectory());
});

test("add refuses the same uninspectable store during preview and apply", async (t) => {
  const before = "version: 1\nrefs: {LAB_API_KEY: existing}\n";
  const f = await fixture(t, { [WEB]: "[]\n", [STORE]: before });
  for (const dryRun of [true, false]) {
    const result = f.add("lab", { keyFlag: "new-value", dryRun });
    assert.match(result.status, /^(refused|error)$/);
    assert.doesNotMatch(result.why, /existing|new-value/);
    assert.equal(f.read(STORE), before);
    assert.equal(f.read(WEB), "[]\n");
  }
});

test("a home override with a commented id protects the profile and credentials from removal", async (t) => {
  const before = store("  TEAM_KEY: retained\n", record);
  const f = await fixture(t, {
    [WEB]: patch(route("lab", "TEAM_KEY")), [STORE]: before,
    ".dsh/cordis.patch.yml": "- id: llm-pi-ai # home override\n  config:\n    providers: {}\n",
  });
  assert.doesNotMatch(f.purge("--dry-run"), /would remove/);
  f.purge("--apply");
  assert.equal(f.read(WEB), patch(route("lab", "TEAM_KEY")));
  assert.equal(f.read(STORE), before);
});

test("a failed config write restores store permissions as well as bytes", { skip: process.platform === "win32" }, async (t) => {
  const before = store("  TEAM_KEY: original\n");
  const f = await fixture(t, { [WEB]: patch(route("lab", "TEAM_KEY")), [STORE]: before });
  chmodSync(f.file(STORE), 0o400);
  mkdirSync(f.file(WEB + ".tmp-provider-sync"));
  const result = f.add("lab", { keyFlag: "new-value" });
  assert.equal(result.status, "error");
  assert.equal(f.read(STORE), before);
  assert.equal(statSync(f.file(STORE)).mode & 0o777, 0o400);
});

test("a failed first write through a store symlink restores the missing target", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t, { [WEB]: "[]\n" });
  symlinkSync("private-store", f.file(STORE));
  mkdirSync(f.file(WEB + ".tmp-provider-sync"));
  assert.equal(f.add("lab", { keyFlag: "first" }).status, "error");
  assert.ok(readdirSync(f.file(".dsh")).includes(".credentials.yaml"), "the user's link survived");
  assert.equal(existsSync(f.file(".dsh/private-store")), false, "the new key was removed");
});

test("the dsh writer preserves private profile permissions", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t, { [WEB]: "[]\n" });
  chmodSync(f.file(WEB), 0o600);
  assert.equal(f.add("lab", { keyEnvFlag: "CUSTOM_KEY" }).status, "created");
  assert.equal(statSync(f.file(WEB)).mode & 0o777, 0o600);
});
