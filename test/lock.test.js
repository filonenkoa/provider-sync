// the run lock: one writer at a time, stale locks taken over
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { CLI, hermeticEnv, pinHomeForImport, runCli } from "./helpers.js";

const home = mkdtempSync(path.join(tmpdir(), "ps-lock-"));
pinHomeForImport(home); // XDG_CONFIG_HOME must be pinned too: it outranks HOME
const { acquireLock, releaseLock, lockHeld } = await import("../bin/provider-sync.js");

const configDirLock = (dir) => path.join(os.tmpdir(), `provider-sync-${createHash("sha1").update(dir).digest("hex").slice(0, 10)}.lock`);
const lockFile = configDirLock(path.join(home, ".config/opencode"));
const posix = process.platform !== "win32"; // process.kill(pid, 0) is POSIX-only

// a process that is definitely alive, and not us
let child = null;
const livePid = () => {
  if (!posix) return null;
  if (!child) child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
  return child.pid;
};
// find a pid that is definitely not running instead of guessing a number
const findDeadPid = () => {
  for (let p = 4194303; p > 100000; p -= 7) {
    try { process.kill(p, 0); } catch (e) { if (e.code === "ESRCH") return p; }
  }
  throw new Error("no unused pid found");
};
const deadPid = findDeadPid();

before(() => { acquireLock(); releaseLock(); }); // the lock dir is the temp dir, nothing to create
after(() => {
  if (child) child.kill();
  rmSync(home, { recursive: true, force: true });
});

const withStubbedExit = (fn) => {
  const errs = [];
  const origErr = console.error, origExit = process.exit;
  console.error = (m) => errs.push(String(m));
  process.exit = (code) => { throw new Error("exit " + code); };
  try { fn(); } catch (e) { if (!/^exit /.test(e.message)) throw e; }
  finally { console.error = origErr; process.exit = origExit; }
  return errs;
};

test("the lock can be taken and released", () => {
  acquireLock();
  assert.equal(existsSync(lockFile), true);
  assert.equal(readFileSync(lockFile, "utf8").trim(), String(process.pid));
  releaseLock();
  assert.equal(existsSync(lockFile), false);
});

test("a lock held by a live process blocks a second run", { skip: !posix }, () => {
  writeFileSync(lockFile, String(livePid()));
  assert.equal(lockHeld(), livePid());
  const errs = withStubbedExit(() => acquireLock());
  assert.equal(errs.length, 1, "expected a diagnostic");
  assert.match(errs.join("\n"), /another provider-sync run is in progress/);
  assert.equal(readFileSync(lockFile, "utf8").trim(), String(livePid()), "the other run's lock is untouched");
  rmSync(lockFile);
});

test("a stale lock from a dead process is taken over", () => {
  writeFileSync(lockFile, String(deadPid));
  assert.equal(lockHeld(), 0);
  acquireLock(); // must take the stale lock over, not throw
  assert.equal(readFileSync(lockFile, "utf8").trim(), String(process.pid));
  releaseLock();
});

test("restore participates in the writer lock; its dry run remains read-only", () => {
  acquireLock();
  try {
    assert.throws(() => runCli(home, ["restore", "route"]), /another provider-sync run/);
    assert.match(runCli(home, ["restore", "route", "--dry-run"]), /nothing written/);
  } finally { releaseLock(); }
});

test("a refused writing command releases its lock before exiting", () => {
  assert.throws(() => runCli(home, ["sync", "--apply", "--provider=unconfigured"]), /add a provider first/);
  assert.equal(existsSync(lockFile), false);
});

test("a garbage lock file is treated as stale", () => {
  writeFileSync(lockFile, "not a pid");
  assert.equal(lockHeld(), 0);
  acquireLock();
  assert.equal(readFileSync(lockFile, "utf8"), String(process.pid));
  releaseLock();
});

test("our own lock is not reported as a conflict", () => {
  acquireLock();
  try { assert.equal(lockHeld(), 0); }
  finally { releaseLock(); }
});

test("the lock lives in the temp dir, not inside the config tree", () => {
  // a hermes-only machine must not grow a ~/.config/opencode just to take a lock
  assert.equal(path.dirname(lockFile), os.tmpdir());
  assert.ok(!path.dirname(lockFile).includes(home));
});

const cliModule = JSON.stringify(new URL("../bin/provider-sync.js", import.meta.url).href);
const restore = (env, args = []) => spawnSync(process.execPath, [CLI, "restore", "route", ...args], { env, encoding: "utf8" });

test("the public lock already contains its owner at the instant it appears", () => {
  // Observe the actual directory entry immediately after the publishing syscall,
  // before the writer gets another instruction. No production timing hooks.
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const observations = [];
    for (const [method, target] of [["openSync", 0], ["linkSync", 1], ["renameSync", 1]]) {
      const original = fs[method];
      fs[method] = (...args) => {
        const result = original(...args);
        if (args[target] === process.env.WATCH_LOCK && (method !== "openSync" || args[1] === "wx"))
          observations.push(fs.readFileSync(process.env.WATCH_LOCK, "utf8"));
        return result;
      };
    }
    syncBuiltinESMExports();
    const { acquireLock, releaseLock } = await import(${cliModule});
    acquireLock();
    releaseLock();
    console.log(JSON.stringify({ pid: process.pid, observations }));
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: hermeticEnv(home, { WATCH_LOCK: lockFile }), encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const { pid, observations } = JSON.parse(result.stdout);
  assert.deepEqual(observations, [String(pid)]);
});

test("two restore commands contend on shared state across config and temp directories", { timeout: 15000 }, async (t) => {
  const firstHome = path.join(home, "restore-home");
  const appData = path.join(home, "local-appdata");
  mkdirSync(appData);
  const state = path.join(firstHome, ".config/provider-sync/state.json");
  mkdirSync(path.dirname(state), { recursive: true });
  const before = JSON.stringify({ version: 1, excluded: [{ target: "opencode", provider: "route", models: ["first", "second"] }] });
  writeFileSync(state, before);
  // Hold a real restore at its state read, inside its normal critical section.
  const preload = path.join(home, "hold-state-read.cjs");
  writeFileSync(preload, `
    const fs = require("node:fs");
    const read = fs.readFileSync;
    fs.readFileSync = (...args) => {
      if (args[0] === process.env.PS_STATE) {
        fs.readFileSync = read;
        require("node:module").syncBuiltinESMExports();
        process.send("reading");
        read(0);
      }
      return read(...args);
    };
  `);
  const first = fixtureChild(t, ["--require", preload, CLI, "restore", "route", "--model=first"],
    hermeticEnv(firstHome, { PS_STATE: state, LOCALAPPDATA: appData }));
  assert.equal(await nextOutcome(first), "reading");
  const other = path.join(home, "other-home");
  const temp = path.join(other, "temp");
  mkdirSync(temp, { recursive: true });
  const env = hermeticEnv(other, {
    OPENCODE_CONFIG_DIR: path.join(other, "oc"), PS_STATE: state, LOCALAPPDATA: appData, TMPDIR: temp, TEMP: temp, TMP: temp,
  });
  const blocked = restore(env, ["--model=second"]);
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stderr, /another provider-sync run/);
  assert.equal(readFileSync(state, "utf8"), before);
  assert.equal(restore(env, ["--dry-run"]).status, 0);
  assert.equal(restore(hermeticEnv(other)).status, 0, "disjoint homes can write concurrently");
  assert.equal(existsSync(path.join(other, "oc")), false, "locking does not install a harness");
  const closed = once(first, "exit");
  first.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).excluded[0].models, ["second"]);
  assert.equal(restore(env, ["--model=second"]).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).excluded, []);
});

test("explicit OpenCode and dsh paths each arbitrate writers with different homes", () => {
  const other = path.join(home, "other-home");
  acquireLock();
  try {
    for (const shared of [
      { PS_CONFIG: path.join(home, ".config/opencode/opencode.jsonc") },
      { DSH_HOME: path.join(home, ".dsh") },
    ]) {
      const result = restore(hermeticEnv(other, shared));
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /another provider-sync run/);
    }
  } finally { releaseLock(); }
});

test("locking an unrelated missing config cannot prevent a state-only restore", () => {
  const other = path.join(home, "state-only");
  mkdirSync(other);
  const notADirectory = path.join(other, "file");
  writeFileSync(notADirectory, "");
  const state = path.join(other, "state.json");
  writeFileSync(state, JSON.stringify({ excluded: [{ target: "hermes", provider: "route", models: ["m"] }] }));
  const result = restore(hermeticEnv(other, { PS_CONFIG: path.join(notADirectory, "oc.json"), PS_STATE: state }), ["--target=hermes"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).excluded, []);
});

test("different Hermes homes contend on the target of a symlinked config", { skip: !posix }, () => {
  const other = path.join(home, "linked-home");
  const shared = path.join(home, "not-created-yet", "hermes.yaml");
  for (const dir of [home, other]) {
    mkdirSync(path.join(dir, ".hermes"), { recursive: true });
    symlinkSync(shared, path.join(dir, ".hermes/config.yaml"));
  }
  acquireLock();
  try {
    const result = restore(hermeticEnv(other));
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /another provider-sync run/);
    assert.equal(existsSync(path.dirname(shared)), false);
  } finally { releaseLock(); }
});

test("release leaves a replacement lock alone even when it names the same PID", () => {
  acquireLock();
  rmSync(lockFile);
  writeFileSync(lockFile, String(process.pid));
  releaseLock();
  try { assert.equal(existsSync(lockFile), true); }
  finally { rmSync(lockFile, { force: true }); }
});

test("process.exit also leaves a replacement generation alone", async (t) => {
  const holder = contender(t, hermeticEnv(home));
  assert.equal(await nextOutcome(holder), "held");
  rmSync(lockFile);
  writeFileSync(lockFile, String(holder.pid));
  try {
    const closed = once(holder, "exit");
    holder.send("exit");
    assert.deepEqual(await closed, [0, null]);
    assert.equal(readFileSync(lockFile, "utf8"), String(holder.pid));
  } finally { rmSync(lockFile, { force: true }); }
});

function fixtureChild(t, args, env) {
  const child = spawn(process.execPath, args, { env, stdio: ["pipe", "ignore", "ignore", "ipc"] });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, "exit");
    child.kill();
    await closed;
  });
  return child;
}

// Hold the winner until the parent releases it. Either acquisition or refusal
// is observable without relying on process startup timing.
function contender(t, env, setup = "") {
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    ${setup}
    const { acquireLock } = await import(${cliModule});
    acquireLock();
    process.send("held");
    process.once("message", () => process.exit(0));
  `;
  return fixtureChild(t, ["--input-type=module", "-e", script], env);
}
function nextOutcome(child) {
  return new Promise((resolve, reject) => {
    const message = (value) => finish(resolve, value);
    const exit = (code) => finish(resolve, code);
    const error = (err) => finish(reject, err);
    function finish(done, value) {
      child.off("message", message).off("exit", exit).off("error", error);
      done(value);
    }
    child.once("message", message).once("exit", exit).once("error", error);
  });
}

test("a delayed stale-lock takeover cannot unlink a simultaneous winner", { timeout: 15000 }, async (t) => {
  const alternate = path.join(home, "contender");
  const sharedDir = path.join(home, ".config/opencode");
  writeFileSync(lockFile, String(deadPid));
  const first = contender(t, hermeticEnv(home, { WATCH_LOCK: lockFile }), `
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (file) => {
      if (file === process.env.WATCH_LOCK) {
        process.send("reaping");
        fs.readFileSync(0); // the parent closes stdin after the competitor has tried
      }
      return unlink(file);
    };
    syncBuiltinESMExports();
  `);
  assert.equal(await nextOutcome(first), "reaping");
  // Only the config-directory lock is shared; unrelated resources cannot
  // accidentally serialize the two contenders and conceal an unsafe takeover.
  const second = contender(t, hermeticEnv(alternate, { OPENCODE_CONFIG_DIR: sharedDir, PS_CONFIG: path.join(alternate, "oc.json") }));
  const secondOutcome = await nextOutcome(second);
  const firstOutcome = nextOutcome(first);
  first.stdin.end();
  assert.deepEqual([await firstOutcome, secondOutcome].sort(), [1, "held"]);
  const winner = secondOutcome === "held" ? second : first;
  assert.equal(readFileSync(lockFile, "utf8"), String(winner.pid));
  const closed = once(winner, "exit");
  winner.send("exit");
  assert.deepEqual(await closed, [0, null]);
  assert.equal(existsSync(lockFile), false, "process.exit released ownership");
});

test("simultaneous cold starts sharing only state elect one writer and release every partial lock", { timeout: 15000 }, async (t) => {
  const state = path.join(home, "shared-state.json");
  const envs = Array.from({ length: 4 }, (_, n) => hermeticEnv(path.join(home, `writer-${n}`), { PS_STATE: state }));
  const children = envs.map((env) => contender(t, env));
  const results = await Promise.all(children.map(nextOutcome));
  assert.deepEqual(results.slice().sort(), [1, 1, 1, "held"]);
  for (const [i, env] of envs.entries()) {
    const file = configDirLock(path.join(env.XDG_CONFIG_HOME, "opencode"));
    assert.equal(existsSync(file), results[i] === "held", "a refused writer has already released its first lock");
  }
  const winner = children[results.indexOf("held")];
  const closed = once(winner, "exit");
  winner.send("exit");
  await closed;
  for (const env of envs) assert.equal(restore(env).status, 0);
});

test("a missing shared file keeps its lock identity after creation on a case-insensitive volume", async (t) => {
  const dir = path.join(home, "case-fixture");
  mkdirSync(dir);
  if (!existsSync(path.join(home, "CASE-FIXTURE"))) return t.skip("case-sensitive volume");
  const file = path.join(dir, "Mixed-State.json");
  const holder = contender(t, hermeticEnv(home, { PS_STATE: file }));
  assert.equal(await nextOutcome(holder), "held");
  const alias = path.join(dir, "MIXED-state.JSON");
  const env = hermeticEnv(path.join(home, "second-home"), { PS_STATE: alias });
  assert.match(restore(env).stderr, /another provider-sync run/);
  writeFileSync(alias, JSON.stringify({ excluded: [] }));
  assert.match(restore(env).stderr, /another provider-sync run/);
  const closed = once(holder, "exit");
  holder.send("exit");
  await closed;
});
