// Where OpenCode keeps provider credentials.
//
// OpenCode 1.x: auth.json in the OpenCode data directory. Its SQLite database
// stores sessions, not credentials. We only read the JSON file.
//
// OpenCode 2.x: SQLite. Per its documentation, saved API keys and OAuth tokens
// live in the server's database, the path of which depends on the release
// channel, XDG_DATA_HOME and OPENCODE_DB — the supported way to learn it is
// `opencode debug paths db`. The legacy auth.json is imported once during the
// database migration and is never written back, so writing it on a 2.x machine
// would silently do nothing, and reading it would report stale or missing keys.
//
// Two consequences shape this module:
//   * this module never accesses credential tables: callers manage credentials
//     through `/connect` and the `auth` commands;
//   * that makes it read-only and report-only: provider-sync can see that a key
//     exists for a provider, never its value. A key provider-sync stores itself
//     goes into the provider's config entry, which OpenCode reads as well.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const RUN = { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] };

const homeOf = (env) => env.HOME || env.USERPROFILE || os.homedir();
export const opencodeDataDir = (env = process.env) =>
  path.join(env.XDG_DATA_HOME || path.join(homeOf(env), ".local/share"), "opencode");

export function defaultDbPath(env = process.env) {
  if (env.OPENCODE_DB) return path.resolve(env.OPENCODE_DB);
  return path.join(opencodeDataDir(env), "opencode.db");
}

// Both versions use opencode.db and OPENCODE_DB, and V2 can leave an imported
// auth.json behind. Look for V2's CLI settings or shared-service files instead.
// Without a V2-specific signal the V1 config dialect works on either version.
// Do not launch OpenCode for discovery: it may initialize a home or service.
export function detectBackend({ env = process.env } = {}) {
  const home = homeOf(env);
  const config = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode");
  const state = path.join(env.XDG_STATE_HOME || path.join(home, ".local/state"), "opencode");
  const marker = [path.join(config, "cli.json"), path.join(config, "service.json"), path.join(state, "service.json")].find(existsSync);
  if (!marker) return { mode: "json", dbPath: null, via: "no OpenCode 2.x CLI or service files" };
  const via = `OpenCode 2.x ${path.basename(marker)}`;
  const dbPath = defaultDbPath(env);
  if (env.OPENCODE_DB || existsSync(dbPath)) return { mode: "db", dbPath, via };
  // An installed release channel can have its own OpenCode database.
  const dir = path.dirname(dbPath);
  try {
    const dbs = readdirSync(dir).filter((f) => /^opencode-[\w.-]+\.db$/.test(f));
    if (dbs.length) {
      const newest = dbs.map((f) => path.join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
      return { mode: "db", dbPath: newest, via };
    }
  } catch {}
  return { mode: "db", dbPath, via };
}

// accepts what `opencode auth list --format json` may return: a bare array, a
// map keyed by provider id, or either of those wrapped in an object
export function parseCredentialList(text) {
  const out = {};
  const put = (id, type) => { if (id) out[String(id)] = String(type || "unknown"); };
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  const rows = Array.isArray(data) ? data
    : Array.isArray(data?.credentials) ? data.credentials
    : Array.isArray(data?.providers) ? data.providers
    : null;
  if (rows) {
    for (const r of rows) if (r && typeof r === "object")
      put(r.id ?? r.provider ?? r.providerID ?? r.name, r.type ?? r.kind ?? r.method);
    return out;
  }
  if (data && typeof data === "object") {
    for (const [id, v] of Object.entries(data))
      put(id, v && typeof v === "object" ? v.type ?? v.kind ?? v.method : v);
  }
  return out;
}

// which providers have credentials, per OpenCode itself. Values are secrets and
// are never exposed by this call — presence is all we can (and should) learn.
export function listCredentials({ env = process.env, run = spawnSync } = {}) {
  const res = run("opencode", ["auth", "list", "--format", "json"], RUN);
  if (!res || res.status !== 0) return null; // the command failed: we cannot tell
  const parsed = parseCredentialList(String(res.stdout || ""));
  // null means "not the documented JSON" — an older opencode without --format
  // prints its help instead. That is not the same as "no credentials", and the
  // caller must not turn it into one.
  return parsed;
}
