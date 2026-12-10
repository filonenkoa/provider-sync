#!/usr/bin/env node
// provider-sync — manage local model providers for OpenCode and Hermes Agent.
// Zero dependencies, Node >= 18. Run `provider-sync help` for full documentation.

import { readFileSync, writeFileSync, existsSync, renameSync, copyFileSync, mkdirSync, readdirSync, unlinkSync, linkSync, openSync, closeSync, fsyncSync, realpathSync, fchmodSync, fstatSync, statSync, lstatSync, readlinkSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { detectBackend, listCredentials, opencodeDataDir } from "../lib/opencode-auth.js";
import { emptyState, normalizeState, excludeModels, restoreModels, dropProvider, filterServerModels, hiddenCount } from "../lib/state.js";
import { groupSources, chooseProtocol, chooseProviderId, planTarget } from "../lib/mesh.js";
import { updateRepo, formatVersion } from "../lib/update.js";
import { createHash, randomUUID } from "node:crypto";

// Manage one file: an explicit override, or the highest-priority global file.
// OpenCode merges more layers at runtime; config.json is only a V1 global name.
const CFG_DIR = process.env.OPENCODE_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");
const authBackend = detectBackend();
const authInDb = authBackend.mode === "db";
const CFG_CANDIDATES = authInDb ? ["opencode.jsonc", "opencode.json"] : ["opencode.jsonc", "opencode.json", "config.json"];
function detectCfg() {
  const hit = CFG_CANDIDATES.find((f) => existsSync(path.join(CFG_DIR, f)));
  return path.join(CFG_DIR, hit || CFG_CANDIDATES[0]);
}
const CFG_ENV = process.env.PS_CONFIG || process.env.OCP_CONFIG || process.env.OPENCODE_CONFIG || null;
export const CFG = CFG_ENV || detectCfg();
const AUTH = path.join(opencodeDataDir(), "auth.json");
// A fresh OpenCode 2.x install runs on the models built into the binary and
// writes no config file, so a missing config is not a missing OpenCode. The
// data directory (or the 1.x auth.json) is created on first run; use it to
// tell "nothing to sync yet" apart from "not installed".
function opencodeInstalled() {
  if (authInDb || existsSync(AUTH)) return true;
  return existsSync(opencodeDataDir()) || existsSync(CFG_DIR);
}
function opencodeAbsent(prefix, parens = false) {
  const shown = parens ? `(${disp(CFG)})` : disp(CFG);
  if (!opencodeInstalled()) {
    console.log(`${prefix}${shown}: not found — skipped`);
    return;
  }
  if (CFG_ENV) {
    console.log(`${prefix}${shown}: no such file — the config path is set, but the file does not exist; "provider-sync add <id> <baseURL>" creates it`);
    return;
  }
  console.log(`${prefix}${shown}: no config file — OpenCode runs on its built-in models; "provider-sync add <id> <baseURL>" creates one`);
}
export const HERMES_CFG = path.join(os.homedir(), ".hermes/config.yaml");
const HERMES_ENV = path.join(os.homedir(), ".hermes/.env");
// DeepSeek Harness: the home mirrors what dsh itself resolves — a non-blank
// $DSH_HOME (bare or ~/ tilde expanded) else ~/.dsh. Provider state lives in
// the active profile's cordis.patch.yml; a settings.yaml is the pre-0.2
// document dsh imports into that profile at its next boot.
const DSH_HOME = (() => {
  let p = (process.env.DSH_HOME || "").trim();
  if (!p) p = path.join(os.homedir(), ".dsh");
  else if (p === "~") p = os.homedir();
  else if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
})();
const DSH_SETTINGS = path.join(DSH_HOME, "settings.yaml");
const DSH_IMPORTED = path.join(DSH_HOME, "settings.yaml.imported");
const DSH_STORE = path.join(DSH_HOME, ".credentials.yaml");
const DSH_HOME_PATCH = path.join(DSH_HOME, "cordis.patch.yml");
const DSH_PROFILES = path.join(DSH_HOME, "profiles");
// provider-sync's own memory, not a harness config: tombstoned models live here
// so a server-authoritative sync does not resurrect what the user removed.
export const STATE_FILE = (() => {
  const raw = process.env.PS_STATE;
  if (!raw) return path.join(os.homedir(), ".config/provider-sync/state.json");
  return path.resolve(raw.replace(/^~(?=$|\/)/, os.homedir()));
})();

// ---------- cli ----------
const die = (m) => { console.error("error: " + m); process.exit(1); };
// parses ["--k","v"] and ["--k=v"]; boolean flags are the known no-value ones
const BOOL_FLAGS = new Set(["apply", "dry-run", "no-hermes", "help", "h", "version", "force", "purge-credentials", "keep-exclusions"]);
// a typo must not be swallowed: `--targe=hermes` used to be ignored and the
// default taken, which can write to a harness the user did not name
const VALUE_FLAGS = new Set(["name", "key", "key-env", "username", "password", "model", "target", "profile", "ctx", "output", "provider"]);
export function parseArgs(argv) {
  const flags = {};
  const pos = [];
  const put = (k, v) => {
    if (["model", "provider", "target", "profile"].includes(k) && !v.trim())
      die(`--${k} needs a non-empty value`);
    // --model is repeatable for remove/restore; add accepts the same flag once
    if (k === "model" && flags.model !== undefined)
      flags.model = Array.isArray(flags.model) ? [...flags.model, v] : [flags.model, v];
    else flags[k] = v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const eq = a.indexOf("=");
    const k = eq > 2 ? a.slice(2, eq) : a.slice(2);
    if (BOOL_FLAGS.has(k)) {
      // `--apply=false` used to read as "apply": any non-empty string is truthy
      if (eq > 2) die(`--${k} takes no value — drop the "=..."`);
      flags[k] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(k)) die(`unknown flag "--${k}" — see provider-sync help`);
    if (eq > 2) { put(k, a.slice(eq + 1)); continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) die(`--${k} needs a value`);
    put(k, argv[++i]);
  }
  return { flags, pos };
}
const { flags, pos } = parseArgs(process.argv.slice(2));
const cmd = pos[0];

// JSONC: strip // and /* */ comments plus trailing commas, both only outside
// string literals — one string-aware pass so a model id like "a, }" survives
export function parseJsonc(raw) {
  const out = [];
  let i = 0, comma = -1, hadComments = false;
  while (i < raw.length) {
    const c = raw[i];
    if (c === "/" && raw[i + 1] === "/") {
      hadComments = true;
      out.push(" ");
      while (i < raw.length && raw[i] !== "\n" && raw[i] !== "\r") i++;
      continue;
    }
    if (c === "/" && raw[i + 1] === "*") {
      hadComments = true;
      out.push(" ");
      const end = raw.indexOf("*/", i + 2);
      i = end === -1 ? raw.length : end + 2;
      continue;
    }
    // Whitespace and comments can both separate a trailing comma from its closer.
    if (comma !== -1 && (c === "}" || c === "]")) out[comma] = "";
    if (!/\s/.test(c)) comma = c === "," ? out.length : -1;
    if (c === '"') {
      const start = i++;
      while (i < raw.length && raw[i] !== '"') i += raw[i] === "\\" ? 2 : 1;
      if (i < raw.length) i++;
      out.push(raw.slice(start, i));
    } else {
      out.push(c);
      i++;
    }
  }
  return { text: out.join(""), hadComments };
}

// ---------- store ----------
// Everything the tool remembers between load() and save() lives on this object,
// so the coupling is visible instead of hidden in loose module variables.
const cfgStore = {
  hadComments: false, // the loaded file had comments, which a rewrite would drop
  warnedMulti: false, // the "several config files" note was already printed
  warnedComments: false,
  load() {
    if (!existsSync(CFG)) die(`no ${CFG}\nadd a provider first: provider-sync add <id> <baseURL>`);
    if (!this.warnedMulti && !CFG_ENV) {
      this.warnedMulti = true;
      const present = CFG_CANDIDATES.filter((f) => existsSync(path.join(CFG_DIR, f)));
      if (present.length > 1) console.error(`note: multiple config files in ${CFG_DIR} (${present.join(", ")}); OpenCode deep-merges them — provider-sync edits ${path.basename(CFG)}`);
    }
    const { text, hadComments } = parseJsonc(readFileSync(CFG, "utf8"));
    this.hadComments = hadComments;
    try {
      const p = JSON.parse(text);
      if (!p || typeof p !== "object" || Array.isArray(p)) die(`${CFG} must contain a JSON object`);
      return p;
    }
    catch (e) { die(`cannot parse ${CFG}: ${e.message}`); }
  },
};
export const loadCfg = () => cfgStore.load();
// ---------- provider shapes (1.x vs 2.x) ----------
// OpenCode 1.x wrote provider.<id> entries (`npm`, `options.baseURL/apiKey`,
// `models`). OpenCode 2.x reads that legacy shape by migrating it at load, but
// writes its own native shape providers.<id> (`package`, `settings.baseURL` /
// `settings.apiKey`, `models`). When both sections name the same id, 2.x lets
// the native entry REPLACE the legacy one wholesale — so a native entry that
// holds only a key would shadow (and break) a complete legacy definition.
// provider-sync therefore keeps each provider in a single shape: the one its
// entry already uses. A brand-new provider follows the file's dialect — native
// only in a config that has `providers` and no `provider` (a 2.x file), legacy
// everywhere else (1.x, and mixed files, where legacy also works on 2.x).
export function providerShape(cfg, id) {
  const native = cfg?.providers?.[id];
  if (native && typeof native === "object") return { shape: "native", entry: native };
  const legacy = cfg?.provider?.[id];
  if (legacy && typeof legacy === "object") return { shape: "legacy", entry: legacy };
  return { shape: cfg?.providers && !cfg?.provider ? "native" : "legacy", entry: null };
}
export const entryBaseURL = (shape, entry) => (shape === "native" ? entry?.settings?.baseURL : entry?.options?.baseURL || entry?.api);
export const entryApiKey = (shape, entry) => (shape === "native" ? entry?.settings?.apiKey : entry?.options?.apiKey);
// every provider id, legacy section first; a shadowed legacy id appears once
// and resolves to the native entry (which is what OpenCode 2.x will use)
export function providerIds(cfg) {
  const seen = new Set();
  const ids = [];
  for (const id of [...Object.keys(cfg?.provider || {}), ...Object.keys(cfg?.providers || {})])
    if (!seen.has(id)) { seen.add(id); ids.push(id); }
  return ids;
}
// What we know about a provider's credential, without pretending to more.
//   value    — readable, usable for probing
//   stored   — present, but in OpenCode's database: we can see that it exists
//              and nothing else, which is all the documentation allows
//   absent   — no credential anywhere we know of
// The key OpenCode itself will use for this provider: the entry's own shape
// wins, exactly like OpenCode's own load order. Verified against the real
// binary: a key in the provider entry arrives as the bearer token (1.x:
// provider.<id>.options.apiKey; 2.x: providers.<id>.settings.apiKey). This is
// also the only store that works without an interactive login, which is why
// `add --key` writes here rather than into auth.json or the database.
export function configApiKey(cfg, id) {
  const { shape, entry } = providerShape(cfg, id);
  const v = entry ? entryApiKey(shape, entry) : null;
  return typeof v === "string" && v ? v : null;
}
export function configApiKeyPaths(cfg, id) {
  return [providerShape(cfg, id).shape === "native" ? `providers.${id}.settings.apiKey` : `provider.${id}.options.apiKey`];
}
// Call with the provider entry itself already present (cmdAdd writes the full
// entry first): for a native provider this must not be the only thing written,
// because a native entry without `package`/`models` shadows the legacy one.
export function storeConfigApiKey(cfg, id, key) {
  const { shape } = providerShape(cfg, id);
  if (shape === "native") {
    cfg.providers = cfg.providers || {};
    cfg.providers[id] = cfg.providers[id] || {};
    cfg.providers[id].settings = { ...(cfg.providers[id].settings || {}), apiKey: key };
  } else {
    cfg.provider = cfg.provider || {};
    cfg.provider[id] = cfg.provider[id] || {};
    cfg.provider[id].options = { ...(cfg.provider[id].options || {}), apiKey: key };
  }
  return configApiKeyPaths(cfg, id);
}
// Create or update an OpenCode provider entry in the shape it already uses (or
// the requested one for a new id). `models` is a finished models object, not a
// list; `key` is a raw value (a literal or an {env:VAR} reference) and null
// means "leave the stored key alone". The entry is assigned before
// storeConfigApiKey runs, because that helper resolves the shape from the entry.
export function upsertOpencodeProvider(cfg, { id, name, base, models, key = null }, { shape } = {}) {
  const { shape: current, entry } = providerShape(cfg, id);
  const oldProv = entry || {};
  const resolved = shape || current;
  const next = resolved === "native"
    ? {
        ...oldProv, // preserve any user-added fields (env, canonical, headers, ...)
        name: name || oldProv.name || id,
        ...(!entry && { package: "@opencode/ai/providers/openai-compatible" }),
        settings: { ...(oldProv.settings || {}), baseURL: base },
        models,
      }
    : {
        ...oldProv, // preserve any user-added provider-level fields
        name: name || oldProv.name || id,
        ...(!entry && { npm: "@ai-sdk/openai-compatible" }),
        options: { ...(oldProv.options || {}), baseURL: base },
        models,
      };
  if (resolved === "native") { cfg.providers = cfg.providers || {}; cfg.providers[id] = next; }
  else { cfg.provider = cfg.provider || {}; cfg.provider[id] = next; }
  if (key !== null) storeConfigApiKey(cfg, id, key);
  return { shape: resolved, entry: next };
}
// `{env:VAR}` in an apiKey is resolved by OpenCode from its own environment at
// startup; provider-sync probes servers directly, so it must resolve the same
// reference itself — sending the literal string would fail with 401.
export const envRef = (k) => {
  const m = typeof k === "string" && /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(k);
  return m ? m[1] : null;
};
// the key to actually send: a {env:VAR} reference becomes its value (null when
// the variable is not set here); any other key passes through unchanged
export const derefKey = (k) => {
  const ref = envRef(k);
  if (ref === null) return k ?? null;
  return process.env[ref] || null;
};
export function credentialFor(id, auth = loadAuth(), cfg = null) {
  const ck = configApiKey(cfg, id);
  if (ck) {
    const usable = derefKey(ck);
    // the config holds an {env:VAR} reference that is unset here: the key
    // exists on paper only, and "no-key" would hide the real cause
    if (!usable) return { state: "unresolved", key: null, where: CFG, from: "config", ref: ck };
    return { state: "value", key: usable, where: CFG, from: "config" };
  }
  // a readable value always wins over a store we cannot read: on a machine with
  // both a 1.x-style file and a 2.x-style database, hiding the usable key would
  // be worse than trusting it — the report says which store it came from.
  if (auth[id]?.key) return { state: "value", key: auth[id].key, where: AUTH, from: "auth.json" };
  if (authInDb) {
    const creds = dbCredentials();
    if (creds === null) return { state: "unknown", key: null, where: authBackend.dbPath };
    return id in creds
      ? { state: "stored", key: null, where: authBackend.dbPath, type: creds[id] }
      : { state: "absent", key: null };
  }
  return { state: "absent", key: null };
}
let _dbCreds;
function dbCredentials() {
  if (_dbCreds === undefined) _dbCreds = authInDb ? listCredentials() : null;
  return _dbCreds;
}
// short label for reports
export function credentialLabel(c) {
  if (c.state === "value" && c.from === "config") return "key (config)";
  if (c.state === "value") return authInDb ? "key (auth.json, may be stale)" : "key";
  if (c.state === "stored") return c.type && c.type !== "unknown" ? `key (${c.type}, in opencode db)` : "key (in opencode db)";
  if (c.state === "unknown") return "unknown (a database is present; the opencode CLI cannot list credentials)";
  if (c.state === "unresolved") return `no-key (${c.ref} is unset in this environment)`;
  return "no-key";
}
export const loadAuth = () => {
  if (!existsSync(AUTH)) return {};
  let a;
  try { a = JSON.parse(readFileSync(AUTH, "utf8")); }
  catch (e) { die(`cannot parse ${AUTH}: ${e.message}\nfix or remove the file, then retry`); }
  if (!a || typeof a !== "object" || Array.isArray(a)) die(`${AUTH} must contain a JSON object of provider keys`);
  return a;
};
// same, but an absent config is a fresh install rather than an error (add bootstraps it)
const loadCfgOrEmpty = () => (existsSync(CFG) ? loadCfg() : authInDb ? { providers: {} } : { provider: {} });

// atomic write: backup (keep last 3), tmp file in the same dir, rename over target
// millisecond precision: two writes in the same second must not overwrite
// each other's backup (the name doubles as the sort key)
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "_").replace(/\.(\d{3})Z$/, "_$1");
// drop all but the newest `keep` backups of `file`; legacy .bak-ocp- files included
function pruneBackups(file, keep = 3) {
  const dir = path.dirname(file);
  const prefixes = [path.basename(file) + ".bak-provider-sync-", path.basename(file) + ".bak-ocp-"];
  const baks = readdirSync(dir).filter((f) => prefixes.some((p) => f.startsWith(p))).sort();
  for (const f of baks.slice(0, -keep)) unlinkSync(path.join(dir, f));
}
// A config kept in a dotfiles repo and symlinked into place must stay a
// symlink: renaming a temp file over the link would replace the link with a
// regular file, leaving the real config stale while every later read through
// the (now regular) path looks correct. Resolve the link chain — relative
// targets are relative to the link's own directory — and write the file it
// points at. A dangling link is followed too, so the first write creates its
// target instead of breaking the user's layout.
function writeTarget(file) {
  let target = file;
  for (let i = 0; i < 40; i++) {
    let st;
    try { st = lstatSync(target); } catch { return target; } // nothing there yet: create it here
    if (!st.isSymbolicLink()) return target;
    target = path.resolve(path.dirname(target), readlinkSync(target));
  }
  const err = new Error(`too many levels of symbolic links: ${file}`);
  err.code = "ELOOP";
  throw err;
}
// write via a temp file in the same directory, flush it to disk, then rename.
// fsync on the file makes the content durable; fsync on the directory makes the
// rename durable. without both, a power cut can leave a truncated config.
export function atomicWrite(file, data, mode = null) {
  const dst = writeTarget(file);
  const dir = path.dirname(dst);
  mkdirSync(dir, { recursive: true });
  const permissions = mode ?? (existsSync(dst) ? lstatSync(dst).mode & 0o777 : 0o600);
  let tmp = dst + ".tmp-provider-sync";
  let fd;
  try {
    fd = openSync(tmp, "wx", 0o600);
  } catch (e) {
    // An interrupted process may have left its temporary file behind.
    if (e.code !== "EEXIST" || !lstatSync(tmp).isFile()) throw e;
    tmp += `-${randomUUID()}`;
    fd = openSync(tmp, "wx", 0o600);
  }
  try {
    try {
      writeFileSync(fd, data);
      fchmodSync(fd, permissions);
      try { fsyncSync(fd); } catch {} // not every fs supports it
    } finally { closeSync(fd); }
    renameSync(tmp, dst);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
  try { // POSIX only: opening a directory fails on Windows, and that is fine
    const dfd = openSync(dir, "r");
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch {}
}
function saveJson(file, obj) {
  if (existsSync(file)) {
    copyFileSync(file, file + ".bak-provider-sync-" + stamp());
    try { pruneBackups(file); } catch {}
  }
  atomicWrite(file, JSON.stringify(obj, null, 2) + "\n");
}

function snapshotFile(file) {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat ? { text: readFileSync(file, "utf8"), mode: stat.mode & 0o777 } : null;
}

function restoreFile(file, before) {
  const current = snapshotFile(file);
  if (current?.text === before?.text && current?.mode === before?.mode) return;
  if (before) atomicWrite(file, before.text, before.mode);
  else unlinkSync(writeTarget(file)); // a previously dangling symlink must survive
  const restored = snapshotFile(file);
  if (restored?.text !== before?.text || restored?.mode !== before?.mode)
    throw new Error(`${disp(file)} did not read back as it was`);
}
// tombstones: read is forgiving (a broken state file must not block syncing)
// but never silent — losing them brings deliberately removed models back
let stateWarned = false;
function readState() {
  if (!existsSync(STATE_FILE)) return emptyState();
  let text;
  try { text = readFileSync(STATE_FILE, "utf8"); }
  catch (e) {
    if (!stateWarned) {
      stateWarned = true;
      console.error(`warning: cannot read ${disp(STATE_FILE)} (${e.message}) — treating it as empty; removed models may come back`);
    }
    return emptyState();
  }
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.excluded))
      throw new Error("expected an object with an excluded array");
    return normalizeState(raw);
  } catch (e) {
    if (!stateWarned) {
      stateWarned = true;
      console.error(`warning: ${disp(STATE_FILE)} is not valid JSON state (${e.message}) — treating it as empty; removed models may come back. Fix or delete the file.`);
    }
    return emptyState();
  }
}
// same safety as a harness config: rotating backup, atomic write, read-back
function writeState(state) {
  const text = JSON.stringify(normalizeState(state), null, 2) + "\n";
  let bak = null;
  if (existsSync(STATE_FILE)) {
    bak = STATE_FILE + ".bak-provider-sync-" + stamp();
    try {
      copyFileSync(STATE_FILE, bak);
      try { pruneBackups(STATE_FILE); } catch {}
    } catch (e) {
      throw new Error(`cannot back up ${disp(STATE_FILE)}: ${e.message}`);
    }
  }
  atomicWrite(STATE_FILE, text);
  let back = null;
  try { back = readFileSync(STATE_FILE, "utf8"); } catch {}
  if (back !== text) {
    if (bak) { try { copyFileSync(bak, STATE_FILE); } catch {} }
    throw new Error(`cannot verify ${disp(STATE_FILE)}: the file did not read back as written${bak ? ` — restored from ${path.basename(bak)}` : ""}`);
  }
}
export const saveCfg = (c) => {
  const issues = validationIssues(c);
  if (issues.size) {
    const before = existsSync(CFG) ? validationIssues(loadCfg()) : new Map();
    const added = [...issues].filter(([key]) => !before.has(key)).map(([, message]) => message);
    if (added.length) throw new Error(`OpenCode config would not validate; nothing written:\n  ${added.join("\n  ")}`);
    console.error(`note: ${issues.size} pre-existing OpenCode validation issue(s) left unchanged`);
  }
  if (cfgStore.hadComments && !cfgStore.warnedComments) {
    cfgStore.warnedComments = true;
    console.error("note: comments in the config file are not preserved by provider-sync writes");
  }
  saveJson(CFG, c);
};

// numeric flag: undefined stays undefined; empty, non-numeric or below min is
// an error instead of silently becoming 0 (which for --ctx means "omit")
const numFlag = (v, min = 0) => {
  if (v === undefined) return undefined;
  if (v === true || v === "") die("numeric flag needs a value");
  const n = +v;
  if (!Number.isFinite(n)) die(`bad number "${v}"`);
  if (n < min) die(`bad number "${v}" (must be >= ${min})`);
  return n;
};

// ---------- help ----------
const HELP = `provider-sync — manage local model providers for OpenCode, Hermes Agent and DeepSeek Harness

Zero dependencies; requires Node >= 18 (built-in fetch).
Run \`provider-sync\`, \`provider-sync help\`, \`-h\` or \`--help\` to see this text again;
\`--version\` prints the version.

Files:
  config   $OPENCODE_CONFIG (an explicit config file) else the first existing
           of opencode.jsonc, opencode.json, config.json in $OPENCODE_CONFIG_DIR
           or ~/.config/opencode — only the selected file is managed
           (override with PS_CONFIG=/path/to/file; 2.x ignores config.json)
  keys     provider.<id>.options.apiKey (1.x entry) or
           providers.<id>.settings.apiKey (2.x entry) — API keys are written
           into the shape the provider entry already uses, and OpenCode sends
           it as the bearer token. OpenCode's own stores (auth.json on 1.x,
           opencode.db on 2.x) are read-only for provider-sync: presence is
           reported, never changed
  hermes   ~/.hermes/config.yaml               providers: mapping, or the legacy
                                               custom_providers: list (if installed)
           ~/.hermes/.env                      key source for Hermes providers
  dsh      ~/.dsh/profiles/<name>/cordis.patch.yml  the live llm-pi-ai providers
                                               (the dsh home honors $DSH_HOME)
           ~/.dsh/settings.yaml                pre-0.2 document — dsh imports it
                                               at the next boot, so provider-sync
                                               writes there while it exists
           ~/.dsh/.credentials.yaml            key store; provider-sync writes
                                               refs but never prints a value
  state    ~/.config/provider-sync/state.json  model tombstones written by
                                               remove (override: PS_STATE)

Commands:
  provider-sync list [--target all|opencode|hermes|dsh] [--profile NAME]
      List configured providers per harness — id/name, model count, base URL
      and key status (for Hermes also where the key comes from: literal,
      ~/.hermes/.env, or borrowed from a matching OpenCode provider; for dsh
      from the environment, ~/.dsh/.credentials.yaml or ~/.dsh/.env). Entries
      living in the 2.x \`providers\` section are marked (2.x). A harness that
      is not installed is reported as "not found — skipped" instead of
      failing, so a Hermes-only or OpenCode-only machine is fine.

  provider-sync add <id> <baseURL> [options]
      Register or update a provider. The server type is auto-detected:
      llama.cpp (preset --ctx-size + per-model architecture), LM Studio
      (/api/v0/models), Unsloth UI (login + persistent API key) or any
      OpenAI-compatible server.
      Upsert semantics: models missing on the server are removed, new ones
      added, server-authoritative ctx/modalities applied; configured values
      are kept when the server omits them. Moving a credentialed route to
      a different URL requires --key or --key-env for the new endpoint.
      An OpenCode entry with a credential env list, custom request headers
      or model/variant API keys needs a new id for a different endpoint.
      On a shared OpenCode or dsh URL the named route's account takes priority.
      Every managed model gets a release date (releaseDate in the 2.x shape,
      release_date in the legacy one) so OpenCode's desktop/web model picker
      does not hide it as a 1970 model; a date older than 90 days is refreshed.
      Use --key K to store a key, or --key-env VAR to store a reference.
      A key resolved from an environment variable or private store is used
      only for probing. For an Unsloth UI with neither flag, pass
      --username U --password P: provider-sync logs in
      and creates (and stores) a persistent API key named after <id>.
      With OpenCode installed, the first provider creates the config file;
      --dry-run writes nothing.
      Reaches every installed harness: the same provider is also created or
      updated under the providers: mapping (or the legacy custom_providers:
      list, when that is what ~/.hermes/config.yaml carries; matched by
      base URL, so re-running updates instead of duplicating) and in the dsh
      llm-pi-ai config (matched by base URL, then by id). A harness that
      is not installed is left alone — no config file is created for it — and
      --target opencode is how you ask for one to be created anyway.
      dsh specifics: the provider is written where dsh reads now — into
      settings.yaml while it still exists (dsh imports it at the next boot),
      else into the active profile's cordis.patch.yml (--profile NAME picks
      one; the default is web). A new route gets api: openai-completions, or
      api: anthropic-messages when the endpoint answers that protocol's
      listing, or api: google-generative-ai when it answers Gemini's listing
      (Anthropic-only and Gemini-only routes are registered only in dsh).
      An explicitly supplied key goes to ~/.dsh/.credentials.yaml
      as a reference (<ID>_API_KEY, like dsh's own UI); without --key the
      existing reference is kept, and a keyless server gets "dummy" so
      requests do not fail with MISSING_CREDENTIAL.
      Entry shapes: a provider whose entry lives in the 2.x \`providers\`
      section is updated in that shape (package/settings/models); a legacy
      provider.<id> entry stays legacy (2.x migrates it at load — use
      \`provider-sync migrate\` to convert it). A config
      with only \`providers\` — a 2.x file — gets new providers in 2.x shape.
      provider-sync never writes a second entry for the same id: OpenCode 2.x
      would let the partial one shadow and break the real entry.
      The summary reports what was written or skipped per target, with the
      reason. A refused --target hermes or --target dsh add exits non-zero.
      Options:
        --name N          display name (default: existing value, else <id>)
        --key K           API key; stored into the provider entry in your
                          config (apiKey), written into the hermes entry as
                          a literal api_key, and stored in
                          ~/.dsh/.credentials.yaml behind the entry's key
                          reference (dummy when the server needs no auth)
        --key-env VAR     store the key as an {env:VAR} reference instead of
                          the literal secret, so a config that lives in version
                          control stays clean; resolved from the environment
                          when provider-sync probes the server (for dsh this
                          becomes the entry's apiKeyEnv, and nothing is stored)
        --username U      Unsloth UI login; both flags must be passed together,
        --password P      and only an Unsloth UI server accepts the login
        --model M         default_model in the Hermes provider entry (legacy
                          model field; default: first visible server model)
        --target T        all|opencode|hermes|dsh (default all); only the
                          chosen harnesses are written
        --profile NAME    dsh profile whose cordis.patch.yml is edited
                          (default: web, else the only profile there is)
        --no-hermes       shortcut for --target opencode
        --ctx N           ctx for models whose server reports none
                          (0 = omit the limit). Without it, provider-sync asks
                          interactively in a terminal; with --dry-run a
                          guess is shown instead.
        --output N        max output tokens written into new limits
                          (default 65536)
        --dry-run         report what would change; writes nothing and
                          creates no API key

  provider-sync sync [--apply] [--target all|opencode|hermes|dsh] [--provider ID]
                      [--profile NAME]
      Check configured providers against their servers: new/removed models,
      ctx changes, modality corrections, and release-date backfills/refreshes
      (so the desktop/web model picker keeps showing local models). Offline
      or auth-failing servers are reported and skipped; disabled_providers in
      the config are ignored.
      Without --apply nothing is written — the safe default for a status
      check (ctx of brand-new models is shown as a guess). With --apply in
      a terminal, provider-sync may ask interactively about ctx it cannot determine.
      Targets:
        opencode  providers in the OpenCode config file (default when --provider set)
        hermes    the providers: mapping in ~/.hermes/config.yaml (or the legacy
                  custom_providers: list) — the offline fallback catalog Hermes
                  shows when a server is down. Only
                  server-reported context lengths are written; guesses never
                  go into Hermes. Model entries keep only context_length —
                  any other fields are dropped (with a warning).
        dsh       llm-pi-ai providers — the live profile patch, or
                  settings.yaml while dsh has not imported it yet. Model
                  lists are server-authoritative (added/removed models and
                  server-reported contextWindow values are written; entries
                  dsh owns — api, displayName, other fields — survive), and a
                  model the server reports as taking images gets
                  input: [text, image] (dsh's schema has exactly those two).
                  A route is interrogated the way its api: field says dsh
                  interrogates it (OpenAI listing + bearer, Anthropic
                  x-api-key, or Gemini x-goog-api-key). dsh's effective
                  context default is 1,000,000, so a server value equal to it
                  is already in sync. Refuses to touch a providers block it
                  cannot rewrite losslessly, and reports why instead.
        all       all three (default)
      Harnesses are independent — a target whose config file is missing is
      reported as "not found — skipped" and the other ones still run, so
      hermes-only, opencode-only and dsh-only machines work. --provider ID
      still needs an existing OpenCode config; --target opencode creates one
      when the mesh phase has a provider to write (like "add" does), even on a
      machine where OpenCode is not installed.
      Options: --provider ID (opencode target only; asks for an unknown or
      disabled provider are refused, not silently empty), --profile NAME
      (dsh target: which profile patch to edit — default web, else the only
      profile there is), --ctx N, --output N,
      --key K (used for this run only — never stored), --dry-run (report
      only; --dry-run always wins over --apply). Providers in the 2.x
      \`providers\` shape are checked and updated in place.

      After the server phase, sync also meshes the harnesses: a provider or
      model known to any of OpenCode, Hermes and dsh is added to the others.
      Without --apply it is only reported. --provider disables mesh; --target
      limits which harnesses are written. Secrets from auth.json, the OpenCode
      database and the dsh credential store are never copied — literal keys
      and {env:VAR}/apiKeyEnv/key_env references are. Mesh only adds and
      enriches; it never removes a provider, a model or a key.

  provider-sync set-ctx <provider>
      Interactively re-ask the context window for every model whose server
      reports no ctx (models absent from the server are skipped). Enter =
      best known value (trained window from server metadata when available,
      else a heuristic on the model id), number = use it, k = keep current,
      0 = omit the limit. Use this to fix guessed or stale values. Needs a
      terminal. Options: --output N, --key K (this run only), --dry-run.

  provider-sync remove <id> [options]
      Remove a provider, or single models of it, from the harnesses that have
      it — OpenCode (both entry shapes), both Hermes surfaces and dsh. Without
      --apply nothing is written: the command prints what it would remove.
      Different names in different harnesses can identify one endpoint.
      An ambiguous match requires --target or --force. A removed *model*
      is recorded as a tombstone in
      ~/.config/provider-sync/state.json, because every harness is
      server-authoritative — without it the next sync would add the model
      right back. A removed *provider* drops its tombstones instead.
      References in OpenCode model / small_model (including aliases), Hermes
      model.provider / model.default, fallback_providers and per-provider
      defaults are checked before a write. --force leaves a dangling
      reference as written and reports it.
      Options:
        --model M         remove one model (repeatable); without it the whole
                          provider entry is removed
        --apply           write the changes (default: report only)
        --force           remove even though a reference would dangle, or when
                          an endpoint match is ambiguous
        --keep-exclusions keep the tombstones of a removed provider
        --purge-credentials  also drop the provider's keys from
                          ~/.dsh/.credentials.yaml (never from OpenCode's own
                          stores, which are read-only for provider-sync)
        --target T        all|opencode|hermes|dsh (default all)
        --profile NAME    dsh profile (default: web, else the only one)
        --dry-run         report only; wins over --apply

  provider-sync restore <id> [--model M]... [--target T] [--profile NAME] [--dry-run]
      Lift tombstones written by remove, so the next \`sync --apply\` re-adds
      the models the server still reports. Without --model every tombstone of
      that provider is lifted. An ID or URL can identify the route across
      the selected harnesses. Writes only the state file, if it changed.

  provider-sync migrate --target opencode [--apply] [--dry-run]
      Convert legacy OpenCode 1.x \`provider.<id>\` entries into the native
      2.x \`providers.<id>\` shape: npm -> package, options -> settings,
      modalities -> capabilities, tool_call -> capabilities.tools,
      reasoning -> capabilities.reasoning, release_date -> releaseDate.
      OpenCode 2.x drops the legacy release_date when it migrates an entry at
      load, and the desktop/web picker hides models without a native
      releaseDate — this is what makes local models visible there.
      The whole entry is skipped (with the reason) when a legacy field has no
      native equivalent, so nothing is lost and the working legacy entry stays.
      A field neither shape defines (e.g. "think") is dropped with a note: the
      v1 decoder ignores it and OpenCode's own migration drops it.
      Without --apply nothing is written; the write is atomic, backed up,
      validated and read back.

  provider-sync update [--dry-run]
      Update this checkout of provider-sync itself: find where it was
      installed from, fetch, and fast-forward the current branch. The current
      and new version are printed with their release dates (from CHANGELOG.md,
      else the version tag, else the commit); "+N commits" marks a checkout
      that is ahead of its version tag, so a release date is not mistaken for
      the date of the installed code.
      Refuses to move the branch when the copy is not a git checkout, the
      tree has uncommitted changes, HEAD is detached, the branch has no
      upstream, or local and upstream history have diverged.
      --dry-run fetches and reports the plan without moving the branch.

  provider-sync help
      Show this text (bare \`provider-sync\` prints it too and exits non-zero).

Context resolution, first match wins:
  1. server-reported: llama.cpp preset --ctx-size (else allocated n_ctx),
     LM Studio loaded/max context, Unsloth loaded context
  2. --ctx N flag (0 = omit the limit)
  3. interactive prompt in a terminal while writing (a guess is shown;
     Enter accepts it, 0 omits the limit)
  4. omitted with a warning (non-interactive write, no --ctx); in report
     mode a guess is displayed instead so you can see what apply would do
  An existing context is retained when the server omits it. Use
  \`provider-sync set-ctx <provider>\` to change it explicitly.

Modality resolution:
  - llama.cpp architecture.input_modalities is ground truth and corrects
    over/under-declared models (e.g. video stripped from text-only builds)
  - otherwise heuristics on the model id: qwen3.8 -> text+image+video,
    qwen/gemma -> text+image, else text; LM Studio VLMs -> text+image
  - embedding models are skipped entirely

New-model defaults (OpenCode only): attachment when input has more than
text; tool_call disabled for *base* model ids; reasoning enabled for
thinking-style ids (qwen3.5+, qwen4, muse-glimmer, *thinking*).

Hermes key resolution, first match wins:
  1. literal api_key in the entry (unless it is a placeholder like "dummy")
  2. \${ENV_VAR} in api_key or a key_env field — read from ~/.hermes/.env
  3. borrowed from an opencode provider whose config entry has the same
     server URL (localhost and 127.0.0.1 count as the same host); a
     {env:VAR} reference there is resolved from the environment, and
     --key-env stores it as a hermes key_env instead of the literal key

DeepSeek Harness key resolution, first match wins:
  1. the launch environment (a provider's apiKeyEnv variable)
  2. the stored reference in ~/.dsh/.credentials.yaml (values are never
     printed; a multi-line value is reported as unreadable, not guessed)
  3. ~/.dsh/.env
  A route that names no apiKeyEnv authenticates from its own record in the
  store (llm-pi-ai/<route>), which is what a dsh sign-in writes: the record's
  key is used to probe, a grant is reported as signed-in but unreadable, and
  provider-sync never adds an apiKeyEnv over such a route (that would override
  the credential dsh resolves itself).
  --key K is stored in that file under the entry's reference. A new
  reference starts at <ID>_API_KEY, then _2, _3, etc. if reserved; --key-env VAR sets
  apiKeyEnv: VAR and stores nothing. A keyless OpenAI-compatible server
  gets the placeholder "dummy" so its requests do not fail with
  MISSING_CREDENTIAL.

Safety:
  - each file is written atomically (tmp file + fsync + rename); before
    replacing an existing file the last 3 .bak-provider-sync-* backups are kept
  - OpenCode provider models are checked locally before writing (both
    legacy and native entry shapes); the Hermes config is
    re-read and rolled back from its backup if it no longer parses, and the
    dsh configs are re-read and compared provider-by-provider, with the
    same rollback on a mismatch
  - dsh writes touch only the llm-pi-ai providers block: everything else in
    settings.yaml / cordis.patch.yml survives byte for byte, and a block
    with comments, anchors, tags or flow mappings inside is refused (with
    the reason) rather than rewritten
  - ~/.dsh/.credentials.yaml is written owner-only (mode 600) — dsh refuses
    to load a store others can read — and a stored secret is never printed
  - writing commands (add, sync --apply, set-ctx, remove --apply, restore,
    migrate --apply) lock the config directory and the resolved harness and
    state paths. A shared file blocks a concurrent writer even across different
    homes; read-only commands take no lock
  - remove rolls back earlier writes on a reported error; a process or machine
    crash between files can leave a partial removal
  - --dry-run never writes, in add, sync and set-ctx alike (with --apply on
    the same line it still wins); an unknown flag or a value on a boolean flag
    (--apply=false) is refused instead of guessed, and so is a known flag that
    means nothing for the command it sits on (sync --no-hermes, list --key)
  - each provider is kept in exactly one entry shape — the one it already
    uses — because a second, partial entry for the same id would shadow and
    break the real one on OpenCode 2.x
  - on errors nothing is reported as written and provider-sync exits non-zero

Examples:
  provider-sync add 3090-lan http://192.168.9.50:64980/v1 --key 4117...
  provider-sync add helen http://100.64.0.6:8888/v1 --username unsloth --password ***
  provider-sync add local http://127.0.0.1:8080/v1 --dry-run
  provider-sync sync                      # status check, opencode + hermes + dsh, nothing written
  provider-sync sync --apply              # apply all pending changes
  provider-sync sync --apply --provider 3090
  provider-sync sync --target hermes      # only the Hermes fallback catalogs
  provider-sync sync --target dsh         # only the dsh llm-pi-ai providers
  provider-sync add new http://10.0.0.5:64980/v1 --key ... --ctx 32768
  provider-sync set-ctx 3090
  provider-sync remove dropme --model m2 --apply   # hide one model for good
  provider-sync remove dropme --apply              # remove the whole provider
  provider-sync restore dropme --model m2          # and let sync bring it back
  provider-sync migrate --target opencode          # show what a 2.x migration would change
  provider-sync migrate --target opencode --apply  # convert legacy entries to native 2.x
`;

// ---------- http ----------
// `cap` stops reading after N bytes (used for the huge Unsloth openapi.json,
// where only info.title matters) — the rest of the body is never downloaded
async function readCapped(r, cap) {
  if (!cap || !r.body) return r.text();
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let out = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += dec.decode(value, { stream: true });
      if (out.length >= cap) break;
    }
  } finally { try { await reader.cancel(); } catch {} }
  return out;
}

export async function req(url, { method = "GET", key, body, timeout = 6000, cap = 0, headers: extra } = {}) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeout);
  try {
    const r = await fetch(url, {
      method, signal: c.signal,
      headers: {
        Accept: "application/json",
        ...(key ? { Authorization: "Bearer " + key } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...extra,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await readCapped(r, cap);
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  } catch (e) {
    return { status: 0, error: e.name === "AbortError" ? "timeout" : e.cause?.code || e.message };
  } finally { clearTimeout(t); }
}
const rootOf = (b) => b.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
const v1Of = (b) => { b = b.replace(/\/+$/, ""); return /\/v1$/.test(b) ? b : b + "/v1"; };
// Gemini's base URL names its API version (/v1beta usually) and its listing is
// `{base}/models`; an OpenAI-style `/v1` base is the same host, one version to
// the left. The first candidate is what the user typed.
function geminiCandidates(url) {
  const b = String(url).replace(/\/+$/, "").replace(/\/models$/, "");
  const out = [b];
  if (/\/v1$/.test(b)) out.push(b.replace(/\/v1$/, "/v1beta"));
  else if (!/\/(?:v1(?:beta|alpha)\d*)$/.test(b)) out.push(b + "/v1beta");
  return [...new Set(out)];
}
const nz = (v) => (typeof v === "number" && v > 0 ? v : null);

// null means there was no trustworthy listing; [] means the server explicitly
// listed zero models. Dropping even one unreadable id could delete that model
// from a working catalog during reconciliation.
const nonblank = (v) => typeof v === "string" && v.trim().length > 0;
const lastPage = (json) => (json?.has_more === undefined || json.has_more === false) &&
  (json?.nextPageToken == null || json.nextPageToken === "");
function idRows(json, allowModelMap = false) {
  if (json?.error) return null;
  let rows = Array.isArray(json) ? json : json?.data;
  if (allowModelMap && rows === undefined && isPlainObject(json?.models)) {
    rows = [];
    for (const [id, model] of Object.entries(json.models)) {
      if (!nonblank(id) || !isPlainObject(model)) return null;
      rows.push({ id, ...model });
    }
  }
  return Array.isArray(rows) && rows.every((m) => nonblank(m?.id)) ? rows : null;
}
const completeIdRows = (json) => lastPage(json) ? idRows(json) : null;

// ---------- detection ----------
// one probe per server per run: the opencode and hermes sections often point at
// the same URL, and re-probing it would triple the request count for no new data
const _probes = new Map();
export function probeCached(base, key) {
  const k = JSON.stringify([base.replace(/\/+$/, ""), key || null]);
  if (!_probes.has(k)) _probes.set(k, probe(base, key));
  return _probes.get(k);
}
// the cache is per-run state; tests need to start from a clean slate
export const clearProbeCache = () => _probes.clear();

export async function probe(base, key) {
  const root = rootOf(base);
  // only info.title is read from the Unsloth spec, so cap the download; a capped
  // body is truncated, hence the regex fallback instead of relying on r.json
  let r = await req(root + "/openapi.json", { cap: 8192 });
  const title = r.json?.info?.title ?? ((r.text || "").match(/"title"\s*:\s*"([^"]{0,200})"/) || [])[1] ?? "";
  if (r.status === 200 && /unsloth/i.test(title)) return { kind: "unsloth", root };
  r = await req(root + "/api/v0/models", { key });
  const lm = r.status === 200 ? completeIdRows(r.json) : null;
  if (lm) return { kind: "lmstudio", root, models: lm };
  // OpenAI-compatible servers usually use /v1. dsh also accepts an exact
  // base with /models directly beneath it. Return the base that worked so
  // add, server sync and mesh all discover the same catalog.
  let failure;
  for (const listBase of new Set([v1Of(base), base.replace(/\/+$/, "")])) {
    r = await req(listBase + "/models", { key });
    if (r.status === 200) {
      if (!lastPage(r.json)) return { kind: "offline", root, error: "incomplete /models listing" };
      const data = idRows(r.json, true);
      if (data) {
        const first = data[0] || {};
        const kind = first.status?.args || first.preset || first.architecture ? "llamacpp" : "openai";
        return { kind, root, base: listBase, models: data };
      }
      failure ??= { kind: "offline", root, status: 200, error: "invalid /models listing" };
    } else if (r.status === 401 || r.status === 403) failure = { kind: "auth", root, status: r.status };
    else failure ??= { kind: "offline", root, status: r.status, error: r.error || `HTTP ${r.status} (not a known model server?)` };
  }
  return failure;
}

// ---------- model specs ----------
export async function fetchModels(pr, base, key) {
  // a dsh probe already read the listing the way dsh reads it
  if (pr.specs) return pr.specs;
  if (pr.kind === "anthropic") return pr.models.map((m) => ({ id: m.id, ctx: m.ctx, input: null }));
  if (pr.kind === "llamacpp" || pr.kind === "openai") return pr.models.map(specAny);
  if (pr.kind === "lmstudio") {
    // probe() already fetched /api/v0/models and handed the payload over
    const data = pr.models || await req(rootOf(base) + "/api/v0/models", { key }).then((r) => {
      if (r.status !== 200) throw new Error("/api/v0/models HTTP " + r.status);
      const rows = completeIdRows(r.json);
      if (!rows) throw new Error("invalid or incomplete /api/v0/models listing");
      return rows;
    });
    return data.map((m) => ({
      id: m.id,
      ctx: nz(m.loaded_context_length || m.max_context_length),
      input: m.type === "vlm" ? ["text", "image"] : null,
      skip: m.type === "embeddings",
    }));
  }
  if (pr.kind === "unsloth") {
    const r = await req(v1Of(base) + "/models", { key });
    if (r.status === 401) throw new Error("401: the server rejected the API key (provider-sync add <id> <url> --key K, or --username U --password P to create one)");
    if (r.status !== 200) throw new Error("/v1/models HTTP " + r.status);
    const rows = completeIdRows(r.json);
    if (!rows) throw new Error("invalid or incomplete /v1/models listing");
    return rows.map((m) => ({ id: m.id, ctx: nz(m.context_length), input: null }));
  }
  throw new Error("no verified model listing");
}
function specAny(m) {
  if (m.status?.args || m.architecture || m.meta) {
    const args = m.status?.args || [];
    const i = args.indexOf("--ctx-size");
    // meta is only present for currently loaded models: n_ctx = allocated,
    // n_ctx_train = native window from GGUF metadata (great guess source)
    const preset = i >= 0 ? parseInt(args[i + 1]) : NaN;
    return {
      id: m.id,
      ctx: Number.isFinite(preset) ? preset : nz(m.meta?.n_ctx),
      native: nz(m.meta?.n_ctx_train),
      input: m.architecture?.input_modalities || null,
    };
  }
  return { id: m.id, ctx: listedContext(m), input: null };
}

// ---------- dsh wire protocols ----------
// dsh names the protocol of a route in its `api:` field and interrogates each
// one its own way (llm-pi-ai/discovery): the OpenAI protocols list at
// `{baseURL}/models` with a bearer token, Anthropic Messages at `{root}/v1/
// models` with `x-api-key` and a version header. Probing an anthropic-messages
// route as if it were OpenAI reports a working server as offline.
const DSH_PROTOCOLS = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);
const ANTHROPIC_VERSION = "2023-06-01";
// Gemini's listing is its own shape: `models: [{ name: "models/gemini-x",
// inputTokenLimit }]`, where the id carries a `models/` prefix and the context
// field is inputTokenLimit. Embedding-only entries are not chat models.
function dshReadGeminiListing(json) {
  const listed = json?.models ?? json?.data;
  if (json?.error || !Array.isArray(listed)) return null;
  const specs = [];
  for (const m of listed) {
    const raw = m?.name ?? m?.id;
    const id = typeof raw === "string" && raw.replace(/^models\//, "");
    const methods = m?.supportedGenerationMethods;
    if (!nonblank(id) || (methods != null && (!Array.isArray(methods) || !methods.every(nonblank)))) return null;
    const embedOnly = methods?.length && !methods.some((x) => /generateContent/i.test(x));
    specs.push({ id, ctx: nz(m.inputTokenLimit), input: null, ...(embedOnly ? { skip: true } : {}) });
  }
  return specs;
}

// the model ids (and context) of a listing reply, in dsh's reading of it
function listedContext(m) {
  return [m.contextWindow, m.context_window, m.context_length, m.max_input_tokens, m.limit?.context]
    .find((v) => Number.isInteger(v) && v > 0) ?? null;
}

// Keep page data private to this operation until the server confirms the end.
// Both protocols use opaque cursors, never a URL supplied by the server.
async function probePaged(base, api, key) {
  const gemini = api === "google-generative-ai";
  const url = (gemini ? base : v1Of(base)) + "/models";
  const params = new URLSearchParams(gemini ? {} : { limit: "1000" });
  let headers = gemini ? (key ? { "x-goog-api-key": key } : {})
    : { "anthropic-version": ANTHROPIC_VERSION, ...(key ? { "x-api-key": key } : {}) };
  const info = { api, root: rootOf(base), base };
  const seen = new Set(), models = new Map();
  for (;;) {
    const query = params.toString();
    const r = await req(query ? `${url}?${query}` : url, { headers });
    if (r.status === 401 || r.status === 403) {
      if (gemini && key && !params.has("key")) {
        params.set("key", key); // retain query auth on all subsequent pages
        headers = {};
        continue;
      }
      return { ...info, kind: "auth", incomplete: seen.size > 0 };
    }
    if (r.status !== 200)
      return { ...info, kind: "offline", incomplete: seen.size > 0, status: r.status, error: r.error || `HTTP ${r.status}` };
    const specs = gemini ? dshReadGeminiListing(r.json)
      : idRows(r.json, true)?.map((m) => ({ id: m.id, ctx: listedContext(m) }));
    if (!specs)
      return { ...info, kind: "offline", incomplete: seen.size > 0 || !lastPage(r.json), error: "HTTP 200 but no valid model listing in the answer" };
    for (const spec of specs) if (!models.has(spec.id)) models.set(spec.id, spec);
    // Compatible single-page Anthropic servers sometimes omit has_more. Once
    // pagination has started, require its explicit end marker.
    if (lastPage(r.json) && (gemini || !seen.size || r.json.has_more === false))
      return { ...info, kind: gemini ? "gemini" : "anthropic", specs: [...models.values()] };
    const token = gemini ? r.json.nextPageToken : r.json.last_id;
    const valid = gemini ? r.json.has_more === undefined || r.json.has_more === false
      : r.json.has_more === true && !r.json.nextPageToken;
    if (!valid || !nonblank(token) || seen.has(token) || seen.size >= 1000)
      return { ...info, kind: "offline", incomplete: true, error: "model listing pagination did not complete (invalid, repeated or excessive cursor)" };
    seen.add(token);
    params.set(gemini ? "pageToken" : "after_id", token);
  }
}
const _dshProbes = new Map();
export function probeDshCached(base, api, key) {
  const k = JSON.stringify([base.replace(/\/+$/, ""), api, key || null]);
  if (!_dshProbes.has(k)) _dshProbes.set(k, probeDsh(base, api, key));
  return _dshProbes.get(k);
}
export const clearDshProbeCache = () => _dshProbes.clear();
export async function probeDsh(base, api, key) {
  if (!DSH_PROTOCOLS.has(api)) return { kind: "unsupported", api };
  const b = String(base).replace(/\/+$/, "");
  if (api === "google-generative-ai" || api === "anthropic-messages") return probePaged(b, api, key);
  // dsh appends /models to its configured OpenAI base. A sibling /v1 can
  // expose a different catalog or a different account.
  if (b !== v1Of(b)) {
    const r = await req(b + "/models", { key });
    const info = { api, root: rootOf(b), base: b };
    if (r.status === 401 || r.status === 403) return { ...info, kind: "auth" };
    if (r.status === 200) {
      const rows = lastPage(r.json) && idRows(r.json, true);
      if (!rows) return { ...info, kind: "offline", error: "invalid or incomplete /models listing" };
      return { ...info, kind: "openai", models: rows };
    }
    if (r.status !== 404 && r.status !== 405)
      return { ...info, kind: "offline", error: r.error || `HTTP ${r.status}` };
  }
  return { ...await probeCached(b, key), api };
}

// ---------- heuristics (used only for NEW models) ----------
const MOD_BY_ID = (id) => /qwen3\.8/i.test(id) ? ["text", "image", "video"]
  : /qwen|gemma/i.test(id) ? ["text", "image"] : ["text"];
const TOOL_BY_ID = (id) => !/(^|[-/])base[-_]/i.test(id);
const REASON_BY_ID = (id) => /qwen3\.[5-9]|qwen4|muse.?glimmer|thinking/i.test(id);

// context windows are powers of two in practice, so snap a parsed "262K" (268288)
// down to 262144 rather than trusting the digits in the name
const pow2 = (n) => { let p = 4096; while (p * 2 <= n) p *= 2; return p; };
// guess a context window from the model id (only used as prompt hint / report)
export function guessCtx(id) {
  const k = id.match(/(^|[^A-Za-z0-9])(\d+)K/i);
  if (k) return pow2(parseInt(k[2]) * 1024);
  if (/1M/i.test(id)) return 1048576;
  if (/qwen3\.[5-9]/i.test(id)) return 262144;
  return 131072;
}
// one readline interface for the whole run, created on first use
const asker = (() => {
  let rl = null;
  return async (q) => {
    if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try { return await rl.question(q); }
    catch { try { rl.close(); } catch {} rl = null; throw new Error("input ended"); }
  };
})();
const ask = asker;

// The map key is OpenCode's local name; an explicit ID is what the provider receives.
export const serverModelID = (shape, key, model) => {
  const override = shape === "native" ? model?.modelID : model?.id;
  return typeof override === "string" && override ? override : key;
};
// for every model the server reports no ctx for: --ctx flag, interactive
// prompt (mode "write" in a terminal), or guess (mode "report")
async function resolveCtxs(server, { ctxFlag, mode, notes, existing, shape }) {
  const have = new Set(Object.keys(existing));
  for (const [key, model] of Object.entries(existing)) have.add(serverModelID(shape, key, model));
  const map = {};
  for (const m of server) {
    if (m.ctx != null || m.skip) continue;
    if (have.has(m.id)) { map[m.id] = null; continue; } // already configured, keep its value
    if (ctxFlag !== undefined) { map[m.id] = ctxFlag === 0 ? null : ctxFlag; continue; }
    if (mode === "write" && process.stdin.isTTY) {
      const guess = m.native || guessCtx(m.id);
      let ans;
      try { ans = (await ask(`  ctx for ${m.id} — server reports none, guess ${guess} [Enter=guess / number / 0=omit limit]: `)).trim(); }
      catch { die("aborted (no more input) — nothing written"); }
      map[m.id] = ans === "" ? guess : ans === "0" ? null : /^\d+$/.test(ans) ? parseInt(ans) : guess;
    } else if (mode === "write") {
      map[m.id] = null;
      notes.push(`${m.id}: limit omitted — no server ctx and non-interactive (pass --ctx N or run in a terminal)`);
    } else {
      const g = m.native || guessCtx(m.id);
      map[m.id] = g;
      notes.push(`${m.id}: ctx ${g} is a ${m.native ? "trained-window estimate" : "guess"} (will prompt on apply)`);
    }
  }
  return map;
}

// A config-declared model with no release date reaches OpenCode 2.x clients as
// time.released: 0, which the desktop/web model picker normalizes to
// 1970-01-01 and hides by default (its visibility window is about six months).
// Local servers do not publish release dates, so every managed model gets the
// date it was last seen, refreshed well before that window closes. The field
// depends on the entry shape: native 2.x models use releaseDate, legacy 1.x
// models use release_date (2.x drops that one while migrating, but 1.x reads it).
const RELEASE_FIELD = { native: "releaseDate", legacy: "release_date" };
const RELEASE_REFRESH_MS = 90 * 24 * 60 * 60 * 1000;
const todayIso = (now = new Date()) => now.toISOString().slice(0, 10);
const releaseField = (shape) => RELEASE_FIELD[shape] || RELEASE_FIELD.legacy;
// a date inside the refresh window still passes the client's visibility filter
const releaseFresh = (value, today) => {
  if (typeof value !== "string") return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > Date.parse(today) - RELEASE_REFRESH_MS;
};

// Model fields differ per shape: legacy entries use modalities / attachment /
// tool_call / reasoning; native 2.x entries use capabilities (input / output /
// tools / reasoning). The information maps 1:1, only the field names change.
function freshEntry(id, m, { out, ctxMap, shape = "legacy", today = todayIso() }) {
  const inp = m.input || MOD_BY_ID(id);
  const raw = m.ctx ?? ctxMap?.[id] ?? null;
  const c = typeof raw === "number" && raw > 0 ? raw : null; // ctx 0 means "omit the limit"
  const e = { name: id };
  if (shape === "native") {
    e.capabilities = { tools: TOOL_BY_ID(id), input: inp, output: ["text"] };
    if (REASON_BY_ID(id)) e.capabilities.reasoning = { supported: true };
  } else {
    // `attachment` is implied by the input modalities in the 2.x shape
    if (inp.length > 1) e.attachment = true;
    e.modalities = { input: inp, output: ["text"] };
    e.tool_call = TOOL_BY_ID(id);
    if (REASON_BY_ID(id)) e.reasoning = true;
  }
  if (c != null) e.limit = { context: c, output: out };
  e[releaseField(shape)] = today;
  return e;
}
const withContext = (limit, context, out) => ({ ...limit, context, output: limit?.output ?? out });
export function upsertEntry(old, m, opts) {
  const shape = opts.shape || "legacy";
  const today = opts.today || todayIso();
  if (!old) return freshEntry(m.id, m, { ...opts, today });
  const e = structuredClone(old);
  if (m.input) {
    if (shape === "native")
      e.capabilities = { ...(e.capabilities || {}), input: m.input, output: e.capabilities?.output || ["text"] };
    else e.modalities = { input: m.input, output: e.modalities?.output || ["text"] };
  }
  if (m.ctx != null) e.limit = withContext(e.limit, m.ctx, opts.out);
  const field = releaseField(shape);
  if (!releaseFresh(e[field], today)) e[field] = today;
  return e;
}
// the input modalities an entry declares, whichever shape it is written in
export const entryInputMods = (shape, m) => ((shape === "native" ? m?.capabilities?.input : m?.modalities?.input) || []);

// existing models object + server specs -> merged + diff
export function reconcile(models, server, { out, ctxMap, shape = "legacy", today = todayIso() }) {
  const res = { added: [], removed: [], ctx: [], mods: [], dates: [] };
  const next = new Map();
  const byID = new Map(server.map((m) => [m.id, m]));
  const matched = new Set();
  const dateKey = releaseField(shape);
  const opts = { out, ctxMap, shape, today };
  // OpenCode references the map key; the server only knows the wire ID.
  // Each alias can carry a different variant, output limit or request overlay.
  for (const [key, old] of Object.entries(models)) {
    const m = byID.get(serverModelID(shape, key, old));
    if (!m) { res.removed.push(key); continue; }
    matched.add(m.id);
    if (m.skip) { next.set(key, old); continue; }
    const updated = upsertEntry(old, m, opts);
    next.set(key, updated);
    if (m.ctx != null && old?.limit?.context !== m.ctx) res.ctx.push([key, old?.limit?.context, m.ctx]);
    if (m.input && JSON.stringify(entryInputMods(shape, old)) !== JSON.stringify(m.input))
      res.mods.push([key, entryInputMods(shape, old), m.input]);
    const before = old?.[dateKey] ?? null;
    if (before !== updated[dateKey]) res.dates.push([key, before, updated[dateKey]]);
  }
  for (const [id, m] of byID) {
    if (m.skip || matched.has(id) || Object.hasOwn(models, id)) continue;
    next.set(id, upsertEntry(null, m, opts));
    res.added.push(id);
  }
  return { models: Object.fromEntries(next), ...res };
}

import { ind, normUrl, yq, renderModels, hermesSetModels, hermesSetField, hermesRoutingRefs, replaceFieldValue, parseHermesConfig, writeHermesProviders } from "../lib/hermes-yaml.js";

// ---------- hermes (~/.hermes/config.yaml) ----------
// Two surfaces, one file: the legacy `custom_providers:` list and the
// `providers:` mapping Hermes writes since config v12. Hermes reads and merges
// both, so provider-sync manages both: entries are matched by base URL across
// surfaces, and edits are applied bottom-up on the shared line array.
function hermesDocs(text) {
  const parsed = parseHermesConfig(text);
  const docs = parsed.docs;
  return {
    lines: parsed.lines,
    eol: parsed.eol,
    docs,
    entries: parsed.entries,
    sections: docs.map((d) => d.section),
    form: docs.some((d) => d.form === "dict") ? "dict" : docs.some((d) => d.form === "list") ? "list" : "none",
    error: docs.find((d) => d.error)?.error ?? null,
    unparsed: docs.reduce((n, d) => n + (d.unparsed ?? 0), 0),
  };
}
// Surgical line-based YAML edits: no full-file reparse/rewrite, comments and
// formatting of untouched sections are preserved. Only the per-provider
// `models:` block (a fallback catalog for offline use) is rewritten.

// parse ~/.hermes/.env once per run; the cache lives in this closure
const once = (fn) => { let v; return () => (v === undefined ? (v = fn()) : v); };
const hermesEnv = once(() => {
  const env = {};
  if (existsSync(HERMES_ENV))
    for (const line of readFileSync(HERMES_ENV, "utf8").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  return env;
});


// short paths in reports: ~/.config/... instead of /Users/x/.config/...
const disp = (p) => (typeof p === "string" && p.startsWith(os.homedir()) ? "~" + p.slice(os.homedir().length) : p);


// key for a hermes custom provider: literal api_key / ${ENV} / key_env from
// ~/.hermes/.env, else borrow the opencode key of a provider on the same
// server — from the provider's config entry (where `add --key` stores it since
// 1.1.1) or auth.json, with {env:VAR} references resolved. Returns { key } when
// a usable key was found; when none is readable, the best explanation found on
// the way: { key: null, ref, from } for an unset {env:VAR}, or
// { key: null, dbKey: true, from } when it lives in OpenCode's database.
function hermesKey(e, ocCfg, ocAuth) {
  if (e.api_key && e.api_key !== "dummy") {
    if (e.api_key.startsWith("${") && e.api_key.endsWith("}")) return { key: hermesEnv()[e.api_key.slice(2, -1)] || null };
    return { key: e.api_key };
  }
  if (e.key_env) return { key: hermesEnv()[e.key_env] || null };
  let miss = null;
  for (const pid of providerIds(ocCfg)) {
    const { shape, entry } = providerShape(ocCfg, pid);
    if (normUrl(entryBaseURL(shape, entry)) !== normUrl(e.base_url)) continue;
    const c = credentialFor(pid, ocAuth, ocCfg);
    if (c.key) return { key: c.key }; // the first readable key wins
    if (!miss) {
      if (c.state === "unresolved") miss = { key: null, ref: c.ref, from: pid };
      else if (c.state === "stored" || c.state === "unknown") miss = { key: null, dbKey: true, from: pid };
    }
  }
  return miss || { key: null };
}

// where a hermes entry gets its key from; shown by `list` so that "no-key"
// can be told apart from "key that just could not be resolved"
function hermesKeySource(e, ocCfg, ocAuth) {
  if (e.api_key && e.api_key !== "dummy")
    return e.api_key.startsWith("${") && e.api_key.endsWith("}") ? "key (env)" : "key";
  if (e.key_env) return hermesEnv()[e.key_env] ? "key (env)" : `no-key (${e.key_env} is unset in ~/.hermes/.env)`;
  for (const pid of providerIds(ocCfg)) {
    const { shape, entry } = providerShape(ocCfg, pid);
    if (normUrl(entryBaseURL(shape, entry)) !== normUrl(e.base_url)) continue;
    const c = credentialFor(pid, ocAuth, ocCfg);
    if (c.state === "value") return `key (borrowed from ${pid})`;
    if (c.state === "unresolved") return `no-key (${c.ref} from ${pid} is unset)`;
  }
  if (authInDb) {
    for (const pid of providerIds(ocCfg)) {
      const { shape, entry } = providerShape(ocCfg, pid);
      if (normUrl(entryBaseURL(shape, entry)) === normUrl(e.base_url) && credentialFor(pid, ocAuth).state === "stored")
        return "no-key (opencode has a key for this server, stored in its database)";
    }
  }
  return "no-key";
}

// ---------- hermes writes (shared by sync and add) ----------

// the key an entry of the v12+ `providers:` mapping gets: the same id the user
// gave on the command line (the dict key is the provider id Hermes routes by),
// with anything YAML would not take as a plain key quoted away
const hermesProviderKey = (id) => (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) ? id : String(id).replace(/\s+/g, "-"));

// Check the planned document and the file read back from disk. Updates keep
// entry order; verify the edited copy even when a read-only sibling shares its URL.
function verifyHermesWrite(text, expect) {
  const after = hermesDocs(text);
  const allowed = new Set(expect.allowErrors || []);
  for (const d of after.docs)
    if (d.error && !allowed.has(d.section)) return `the written file no longer parses (${d.error})`;
  if (expect.entries != null && after.entries.length !== expect.entries)
    return `entry count changed (${expect.entries} -> ${after.entries.length})`;
  for (const { base, ids, section, index, model } of expect.models || []) {
    const sameRoute = (e) => e.section === section && normUrl(e.base_url) === normUrl(base);
    const e = index == null ? after.entries.find(sameRoute) : after.entries[index];
    if (!e || !sameRoute(e)) return `entry for ${base} disappeared`;
    if (JSON.stringify(e.models.map((m) => m.id)) !== JSON.stringify(ids))
      return `models of ${base} did not land as written`;
    if (model && e.model !== model) return `default model of ${base} did not land as written`;
  }
  return null;
}
// atomic write with a rotating backup; returns the backup path
function writeHermesCfg(lines, eol = "\n", expect = {}) {
  const bak = HERMES_CFG + ".bak-provider-sync-" + stamp();
  try {
    copyFileSync(HERMES_CFG, bak);
    try { pruneBackups(HERMES_CFG); } catch {}
    atomicWrite(HERMES_CFG, lines.join(eol));
  } catch (e) {
    throw new Error(`cannot write ${disp(HERMES_CFG)}: ${e.message}`);
  }
  const bad = verifyHermesWrite(readFileSync(HERMES_CFG, "utf8"), expect);
  if (bad) {
    copyFileSync(bak, HERMES_CFG); // roll back to the untouched original
    throw new Error(`${bad} — ${disp(HERMES_CFG)} was restored from ${path.basename(bak)}`);
  }
  return path.basename(bak);
}

// create or update provider entries so `add` reaches every installed harness.
// One server can be registered in both Hermes surfaces; matching by base URL
// finds every copy and updates all of them instead of growing a third.
export function hermesUpsert({ name, base, key, keyName = hermesProviderKey(name), replaceKey = !!key, model, models, dryRun }) {
  if (!existsSync(HERMES_CFG)) return { status: "absent", why: `hermes not installed (${disp(HERMES_CFG)} not found)` };
  const text = readFileSync(HERMES_CFG, "utf8");
  const h = hermesDocs(text);
  const n = models.length;
  // `{env:VAR}` is OpenCode's syntax; Hermes reads `key_env` from
  // ~/.hermes/.env, so an env reference is translated instead of copied
  const ref = envRef(key);
  const normalized = normUrl(base);
  let matches = h.entries.filter((e) => e.base_url && normUrl(e.base_url) === normalized);
  if (!matches.length) {
    // The legacy name is its route id. Only fall back to the display name
    // when the explicit id does not already identify a route.
    matches = h.entries.filter((e) => (e.key ?? e.name) === keyName);
    if (!matches.length) {
      const unreadable = h.docs.flatMap((d) => d.unparsedEntries).find((u) => u.key === keyName);
      if (unreadable) return { status: "unparsed", why: unreadable.note };
      matches = h.entries.filter((e) => e.key == null && e.name === name);
    }
    if (matches.length && cmd === "sync")
      return { status: "layout", why: `"${keyName}" already belongs to a Hermes entry — mesh will not change its endpoint` };
    if (new Set(matches.filter((e) => e.base_url).map((e) => normUrl(e.base_url))).size > 1)
      return { status: "layout", why: "matching Hermes entries have different endpoints — cannot choose which one to move" };
    if (!replaceKey && matches.some((e) => !e.flow && e.enabled !== false && e.base_url &&
      (e.key_env || e.key_cmd || (e.api_key && e.api_key !== "dummy"))))
      return { status: "layout", why: `"${keyName}" already has a credential for a different URL — supply --key or --key-env for this server` };
  }
  const writable = matches.filter((e) => !e.flow && e.enabled !== false);
  if (matches.length && !writable.length) {
    const disabled = matches.find((e) => e.enabled === false);
    if (disabled)
      return { status: "disabled", why: `the entry for ${base} is disabled (enabled: false) — provider-sync never writes a disabled entry` };
    return { status: "flow", why: `the entry for ${base} is written in flow style on one line — provider-sync will not rewrite it` };
  }
  const finish = (lines, expect, result) => {
    // Simulate the same edit for a preview, including its layout checks.
    expect.allowErrors = h.docs.filter((d) => d.error).map((d) => d.section);
    const bad = verifyHermesWrite(lines.join(h.eol), expect);
    if (bad) return { status: "layout", why: bad };
    if (!dryRun) writeHermesCfg(lines, h.eol, expect);
    return result;
  };
  if (writable.length) {
    const found = writable[0];
    const form = found.section === "providers" ? "dict" : "list";
    if (!dryRun && writable.length > 1)
      console.error(`note: ${base} is registered in ${writable.length} Hermes entries (${writable.map((e) => e.section).join(", ")}) — updating all of them`);
    const lines = h.lines.slice();
    // bottom-up: a models splice moves every line below it
    for (const e of [...writable].sort((a, b) => b.idx - a.idx)) {
      hermesSetModels(lines, e, models);
      if (normUrl(e.base_url) !== normalized)
        hermesSetField(lines, e, e.baseField || (e.section === "providers" ? "api" : "base_url"), base);
      // `add --model` is the user's explicit default; an existing entry must take it
      const modelField = e.modelField || (e.section === "providers" ? "default_model" : "model");
      if (model && e.model !== model) hermesSetField(lines, e, modelField, model);
      if (ref) {
        if (e.key_env !== ref) hermesSetField(lines, e, e.keyEnvField || "key_env", ref);
        // a live literal key would shadow key_env on Hermes' side
        if (e.api_key && e.api_key !== "dummy") hermesSetField(lines, e, "api_key", "dummy");
      } else if (key && e.api_key !== key) hermesSetField(lines, e, "api_key", key);
    }
    return finish(lines, {
      entries: h.entries.length,
      models: writable.map((e) => ({ base, ids: models.map((m) => m.id), section: e.section, index: h.entries.indexOf(e), model })),
    }, { status: "updated", name: found.name, n, form });
  }
  // nothing matched: create in the v12+ mapping when it exists (that is the
  // surface that survives Hermes' own migration), else in the legacy list,
  // else create the mapping.
  const broken = h.docs.find((d) => d.error);
  if (broken) return { status: "layout", why: broken.error }; // cannot check whether that section already owns the id
  const dictDoc = h.docs.find((d) => d.form === "dict" && !d.unparsed);
  const listDoc = h.docs.find((d) => d.form === "list");
  const target = dictDoc ? "dict" : listDoc ? "list" : h.docs.length ? null : "dict";
  if (!target) {
    const partial = h.docs.find((d) => d.unparsed);
    return { status: partial ? "unparsed" : "layout", why: partial?.unparsedEntries?.[0]?.note || "no usable provider section" };
  }
  const created = target === "list"
    ? hermesUpsertList({ ...listDoc, lines: h.lines, eol: h.eol }, { name, base, key, ref, model, models })
    : hermesUpsertDict(text, { keyName, name, base, key, ref, model, models });
  if (created?.status) return created;
  return finish(created.lines, {
    entries: h.entries.length + 1,
    models: [{ base, ids: models.map((m) => m.id), section: target === "dict" ? "providers" : "custom_providers", model }],
  }, { status: "created", name, n, form: target });
}
// append to the legacy `custom_providers:` list
function hermesUpsertList(h, { name, base, key, ref, model, models }) {
  if (h.unparsed) return { status: "unparsed", why: `${h.unparsed} custom_providers item(s) not understood (unexpected layout) — refusing to append, update them by hand` };
  // yaml requires the fields of a list item exactly two columns right of its dash;
  // anything else means the file is hand-made and we must not guess its style
  if (h.entries.length && h.fldInd !== h.listInd + 2)
    return { status: "layout", why: `existing entries are indented unusually (dash ${h.listInd}, fields ${h.fldInd}) — refusing to append, update by hand` };
  const li = h.listInd, fi = li + 2;
  const lines = h.lines.slice();
  if (h.inlineEmpty) lines[h.start] = replaceFieldValue(lines[h.start], "");
  let at = h.listEnd;
  while (at > 0 && lines[at - 1].trim() === "") at--;
  // separate the new entry from a following top-level key with one blank line
  const blank = at < lines.length && lines[at].trim() !== "" ? [""] : [];
  lines.splice(at, 0,
    `${ind(li)}- name: ${yq(name)}`,
    `${ind(fi)}base_url: ${yq(base)}`,
    `${ind(fi)}api_key: ${!ref && key ? yq(key) : "dummy"}`,
    ...(ref ? [`${ind(fi)}key_env: ${yq(ref)}`] : []),
    ...(model ? [`${ind(fi)}model: ${yq(model)}`] : []),
    `${ind(fi)}models:${models.length ? "" : " {}"}`,
    ...renderModels(models, fi + 2, fi + 4),
    `${ind(fi)}models_discovered: true`,
    ...blank);
  return { lines };
}
// append to (or create) the v12+ `providers:` mapping
function hermesUpsertDict(text, { keyName, name, base, key, ref, model, models }) {
  let out;
  try { out = writeHermesProviders(text, keyName, { name, base, keyValue: key, keyEnv: ref, model, models }); }
  catch (e) { return { status: "layout", why: e.message }; }
  return { lines: out.text.split(/\r?\n/) };
}

async function syncHermes({ apply, ocCfg, ocAuth, meshState }) {
  if (!existsSync(HERMES_CFG)) { console.log(`hermes (${disp(HERMES_CFG)}): not found — skipped`); return { status: "absent", why: "not installed" }; }
  const text = readFileSync(HERMES_CFG, "utf8");
  const h = hermesDocs(text);
  const state = readState();
  if (!h.docs.length) {
    console.log(`hermes (${disp(HERMES_CFG)}): no custom_providers section — skipped`);
    return { status: "no-section", why: "no providers section" };
  }
  // one broken surface must not hide the other: report it and keep going
  const broken = h.docs.filter((d) => d.error);
  for (const d of broken) console.log(`hermes (${disp(HERMES_CFG)}): ${d.error} — skipped`);
  const usable = h.docs.filter((d) => !d.error);
  const entries = usable.flatMap((d) => d.entries);
  for (const d of usable)
    for (const u of d.unparsedEntries) console.log(`  note: ${u.note} — skipped`);
  if (!entries.length) {
    for (const d of usable)
      console.log(`hermes (${disp(HERMES_CFG)}): ${d.section} ${d.unparsed ? `has ${d.unparsed} item(s) in an unexpected layout` : "found but no entries"} — skipped`);
    return { status: broken.length ? "no-section" : "empty", why: broken[0]?.error || "no entries parsed" };
  }
  const multi = h.docs.length > 1;
  const tag = (e) => (multi ? `${e.section}/${e.name}` : e.name);
  console.log(`hermes (${disp(HERMES_CFG)}): ${entries.length} custom provider(s) in ${usable.map((d) => d.section + ":").join(", ")}`);
  for (const d of usable)
    if (d.unparsed) console.log(`  note: ${d.unparsed} ${d.section} item(s) in an unexpected layout — skipped, provider-sync will not touch them`);
  // probe all providers in parallel, then report in config order
  const rs = await Promise.all(entries.map(async (e) => {
    if (e.flow) return { e, skip: "flow-style entry (one line in braces) — listed, never rewritten" };
    if (e.enabled === false) return { e, skip: "disabled" };
    if (!e.base_url) return { e, skip: "no base_url" };
    const { key, ref, from, dbKey } = hermesKey(e, ocCfg, ocAuth);
    // --key stands in for this run when the stored key is unreadable (e.g. it
    // lives in OpenCode's database) and is never stored
    const runKey = key || flags.key || null;
    const pr = await probeCached(e.base_url, runKey);
    if (pr.kind === "offline") return { e, offline: pr.error || "HTTP " + pr.status };
    if (pr.kind === "auth")
      return { e, badauth: true, unsetRef: ref, refFrom: from, dbKey, supplied: !key && !!flags.key };
    try { return { e, kind: pr.kind, server: await fetchModels(pr, e.base_url, runKey) }; }
    catch (err) { return { e, err: err.message }; }
  }));
  const edits = [];
  let changes = 0;
  for (const r of rs) {
    if (r.skip) { console.log(`  ${tag(r.e)}: ${r.skip} — skipped`); continue; }
    if (r.offline) { console.log(`  ${tag(r.e)} (${r.e.base_url}): OFFLINE (${r.offline}) — skipped`); continue; }
    if (r.badauth) {
      console.log(r.supplied
        ? `  ${tag(r.e)} (${r.e.base_url}): AUTH 401 — the key passed with --key was rejected — check it`
        : r.unsetRef
          ? `  ${tag(r.e)} (${r.e.base_url}): AUTH 401 — its key is ${r.unsetRef} (from ${r.refFrom}), which is not set in this environment`
          : r.dbKey
            ? `  ${tag(r.e)} (${r.e.base_url}): AUTH 401 — its key is in OpenCode's database (from ${r.refFrom}) and cannot be read here; pass --key K to check this server`
            : `  ${tag(r.e)} (${r.e.base_url}): AUTH 401 — key missing or invalid`);
      continue;
    }
    if (r.err) { console.log(`  ${tag(r.e)} (${r.e.base_url}): ERROR — ${r.err}`); continue; }
    const e = r.e;
    if (hermesMeshApi(e) === "openai-completions")
      rememberMeshListing(meshState, "hermes", e.key || e.name, e.base_url, r.server);
    const curIds = new Map(e.models.map((m) => [m.id, m]));
    const visible = filterServerModels(
      r.server.filter((m) => !m.skip).map((m) => ({ id: m.id, ctx: m.ctx ?? curIds.get(m.id)?.ctx ?? null })),
      state,
      { target: "hermes", provider: e.key || e.name, baseURL: e.base_url },
    );
    const live = visible.server;
    const liveIds = new Set(live.map((m) => m.id));
    const added = live.filter((m) => !curIds.has(m.id));
    const removed = e.models.filter((m) => !liveIds.has(m.id));
    const ctxCh = live.filter((m) => { const c = curIds.get(m.id); return c && m.ctx != null && c.ctx !== m.ctx; });
    // a default naming a model the server no longer lists leaves Hermes pointing
    // at a model that cannot be served — the catalog alone is not enough. Every
    // id the server reported counts as "still there", so a model merely hidden
    // by `remove` is never repointed behind the user's back.
    const rawIds = new Set(r.server.map((m) => m.id));
    const defField = e.modelField || (e.section === "providers" ? "default_model" : "model");
    let defCh = null, defOdd = null;
    if (e.model && !rawIds.has(e.model)) {
      if (e.model.includes(",")) defOdd = e.model; // several ids: not ours to guess
      else if (live.length) defCh = { field: defField, from: e.model, to: live[0].id };
    }
    console.log(`  ${tag(e)} (${r.kind}, ${e.base_url}): ${live.length} on server, ${e.models.length} in config`);
    if (visible.hidden.length) console.log(`    note: ${visible.hidden.length} model(s) hidden by provider-sync remove`);
    if (defOdd) console.log(`    note: ${defField} "${defOdd}" is not one model — left as written`);
    for (const a of added) console.log(`    + ${a.id}`);
    for (const a of removed) console.log(`    - ${a.id} (no longer on server)`);
    for (const c of ctxCh) console.log(`    ~ ctx ${c.id}: ${curIds.get(c.id).ctx} -> ${c.ctx}`);
    if (defCh) console.log(`    ~ ${defCh.field} ${defCh.from} -> ${defCh.to} (no longer on server)`);
    const catalogChanges = added.length + removed.length + ctxCh.length;
    if (!catalogChanges && !defCh) { console.log("    in sync"); continue; }
    if (catalogChanges)
      for (const m of e.models.filter((m) => m.extra))
        console.log(`    note: ${m.id} has fields other than context_length — they will be dropped on --apply`);
    changes += catalogChanges + (defCh ? 1 : 0);
    edits.push({ e, models: catalogChanges ? live : null, def: defCh });
  }
  if (!edits.length) return { status: "in-sync", n: entries.length };
  // apply bottom-up so earlier line indices stay valid
  const lines = h.lines.slice();
  for (const ed of edits.sort((a, b) => b.e.idx - a.e.idx)) {
    if (ed.models) hermesSetModels(lines, ed.e, ed.models);
    if (ed.def) hermesSetField(lines, ed.e, ed.def.field, ed.def.to);
  }
  if (!apply) {
    meshState.hermesText = lines.join(h.eol);
    console.log(`  ${changes} change(s) pending — re-run with --apply to write`);
    return { status: "pending", changes };
  }
  const bak = writeHermesCfg(lines, h.eol, {
    entries: entries.length,
    allowErrors: broken.map((d) => d.section),
    models: edits.map(({ e, models, def }) => ({
      base: e.base_url, ids: (models ?? e.models).map((m) => m.id), section: e.section, index: h.entries.indexOf(e), model: def?.to,
    })),
  });
  console.log(`  APPLIED ${changes} change(s) — backup at ${bak}`);
  return { status: "applied", changes, providers: edits.length };
}

// ---------- deepseek harness (dsh) ----------
// dsh keeps provider state in the active profile's cordis.patch.yml (the
// `- id: llm-pi-ai` loader patch item). Before the first 0.2 boot it still
// lives in settings.yaml, which dsh imports into the profile once and renames
// to settings.yaml.imported. provider-sync edits whichever document is live:
// settings.yaml while it exists, the profile patch after dsh consumed it.

import { parseDshSettings, writeDshSettings, parseDshPatch, writeDshPatch, parseDshStore, setDshStoreRef, deleteDshStoreRef, deleteDshStoreRecord, dshRefName, PATCH_HEADER } from "../lib/dsh-yaml.js";

function dshProfiles(errors = []) {
  try {
    return readdirSync(DSH_PROFILES, { withFileTypes: true }).filter((d) => {
      if (!d.isSymbolicLink()) return d.isDirectory();
      const file = path.join(DSH_PROFILES, d.name);
      try { return statSync(file).isDirectory(); }
      catch { errors.push(disp(file)); return false; }
    }).map((d) => d.name).sort();
  } catch (e) {
    if (e.code !== "ENOENT" || lstatSync(DSH_PROFILES, { throwIfNoEntry: false })) errors.push(disp(DSH_PROFILES));
    return [];
  }
}
// the profile whose patch provider-sync edits: --profile wins; else web (the
// shipped appliance); else the only profile there is. several profiles and no
// settings.yaml (which would be profile-agnostic) is refused for writes.
function dshProfile() {
  const names = dshProfiles();
  if (flags.profile !== undefined) {
    if (!names.includes(flags.profile))
      die(`no dsh profile "${flags.profile}" under ${disp(DSH_PROFILES)}${names.length ? ` (found: ${names.join(", ")})` : " (no profiles yet)"}`);
    return { name: flags.profile, note: null, names };
  }
  if (names.includes("web")) return { name: "web", note: null, names };
  if (names.length === 1) return { name: names[0], note: `dsh profile "${names[0]}" is the only one — using it`, names };
  return { name: null, note: names.length ? `several dsh profiles (${names.join(", ")}) — name one with --profile` : null, names };
}
const dshPatchPath = (name) => path.join(DSH_PROFILES, name, "cordis.patch.yml");

// which document is live; `create` is for add --target dsh on a home that has
// no profile yet — then settings.yaml is the right surface regardless of
// profile, because dsh imports it into whichever profile boots next
function dshSurface({ create = false } = {}) {
  const prof = dshProfile();
  if (existsSync(DSH_SETTINGS))
    return { kind: "legacy", file: DSH_SETTINGS, profile: prof.name, note: "settings.yaml is the pre-0.2 document — dsh imports it into its profile at the next boot" };
  if (prof.name) {
    const file = dshPatchPath(prof.name);
    return { kind: "patch", file, profile: prof.name, note: prof.note, fresh: !existsSync(file) };
  }
  if (prof.names.length > 1 && !create)
    return { kind: "empty", note: prof.note };
  return { kind: "legacy", file: DSH_SETTINGS, profile: null, fresh: true, note: "no dsh profile yet — writing settings.yaml, which dsh imports on its first boot" };
}

function dshState({ create = false } = {}) {
  const s = dshSurface({ create });
  if (s.kind === "empty") return { kind: "empty", note: s.note };
  const text = existsSync(s.file) ? readFileSync(s.file, "utf8") : "";
  const parsed = s.kind === "legacy" ? parseDshSettings(text) : parseDshPatch(text);
  return { ...s, text, parsed, error: parsed.error, providers: parsed.providers };
}

// a home-level cordis.patch.yml applies after every profile patch and would
// shadow what provider-sync edits; never fight it, report it
function dshHomeOverride() {
  let text;
  try { text = optionalDshText(DSH_HOME_PATCH); }
  catch { return { file: DSH_HOME_PATCH, why: `cannot read ${disp(DSH_HOME_PATCH)}` }; }
  if (text === null) return null;
  const p = parseDshPatch(text);
  if (p.error) return { file: DSH_HOME_PATCH, why: `cannot read ${disp(DSH_HOME_PATCH)} (${p.error})` };
  if (p.present) return { file: DSH_HOME_PATCH, parsed: p, why: `${disp(DSH_HOME_PATCH)} targets llm-pi-ai too, and a home-level patch wins over the profile's` };
  return null;
}

function optionalDshText(file) {
  try { return readFileSync(file, "utf8"); }
  catch (e) {
    if (e.code === "ENOENT" && !lstatSync(file, { throwIfNoEntry: false })) return null;
    throw e;
  }
}

const DSH_RECORD_PREFIX = "llm-pi-ai/";
const dshRecordKey = (id) => typeof id === "string" && /^[a-z][a-z0-9-]*$/.test(id) ? DSH_RECORD_PREFIX + id : null;

function dshRouteRef(route) {
  if (!route || typeof route !== "object" || Array.isArray(route)) throw new Error("cannot inspect this route");
  const ref = route.apiKeyEnv;
  if (ref == null || ref === "") return null;
  if (typeof ref !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref))
    throw new Error("cannot inspect this route's credential reference");
  return ref;
}

// Evaluate the edited file with its planned routes, even in a dry run. The
// other profiles share both the explicit ref namespace and the sign-in record
// for each route id (even a route currently using an explicit ref owns it).
function dshCredentialUsers(file, providers, omitId) {
  const refs = new Set(), records = new Set();
  const errors = [];
  const collect = (routes, omit) => {
    for (const [id, route] of Object.entries(routes || {})) {
      if (id === omit) continue;
      const ref = dshRouteRef(route);
      if (ref) refs.add(ref);
      const record = dshRecordKey(id);
      if (record) records.add(record);
    }
  };
  try { collect(providers, omitId); } catch { errors.push(disp(file)); }
  const scan = (other, parse) => {
    if (path.resolve(other) === path.resolve(file)) return;
    try {
      const text = optionalDshText(other);
      if (text === null) return;
      if (existsSync(file) && realpathSync(other) === realpathSync(file)) return;
      const parsed = parse(text);
      if (parsed.error) throw new Error("unrecognized provider layout");
      collect(parsed.providers);
    } catch { errors.push(disp(other)); }
  };
  scan(DSH_SETTINGS, parseDshSettings);
  for (const name of dshProfiles(errors)) scan(dshPatchPath(name), parseDshPatch);
  scan(DSH_HOME_PATCH, parseDshPatch);
  return { refs, records, errors };
}

function dshNotes(st) {
  const notes = [];
  if (st.note) notes.push(st.note);
  if (st.fresh) notes.push("cordis.patch.yml does not exist yet — it appears on the first dsh boot, or on the next provider-sync write");
  if (st.parsed?.disabled) notes.push("the llm-pi-ai patch item is disabled: true — configuration has no effect until it is enabled");
  const ov = dshHomeOverride();
  if (ov) notes.push(`${ov.why}${ov.why.startsWith("cannot read") ? "" : " — it is the live config, not this file"}`);
  if (existsSync(DSH_IMPORTED))
    notes.push("settings.yaml.imported exists — the one-time import already ran, and a section left in it was rejected by dsh at boot (it is not live)");
  return notes;
}

// dsh key resolution, in dsh's own order: a route that names apiKeyEnv resolves
// that reference (launch environment, then the stored .credentials.yaml, then
// ~/.dsh/.env); a route that names none authenticates from its own record in
// the store (`llm-pi-ai/<route>`, what a sign-in writes). Values are never
// printed.
const dshStore = once(() => {
  if (!existsSync(DSH_STORE)) return { refs: new Map(), records: new Map(), error: null };
  try { return parseDshStore(readFileSync(DSH_STORE, "utf8")); }
  catch (e) { return { refs: new Map(), records: new Map(), error: e.message }; }
});
const dshHomeEnv = once(() => {
  const env = Object.create(null);
  const text = optionalDshText(path.join(DSH_HOME, ".env"));
  for (const line of (text ?? "").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return env;
});
// one credential reference, resolved exactly as dsh's reference seam resolves it
function dshResolveRef(ref) {
  if (process.env[ref]) return { state: "env", ref, key: process.env[ref] };
  const hit = dshStore().refs.get(ref);
  if (hit?.value) return { state: "stored", ref, key: hit.value };
  if (hit?.opaque) return { state: "opaque", ref };
  const home = dshHomeEnv()[ref];
  if (home) return { state: "envfile", ref, key: home };
  return { state: "unset", ref };
}
// the credential route `pid` would actually send: an apiKeyEnv reference when
// the entry names one (it wins — dsh passes it to pi-ai as an explicit
// override), otherwise the route's own stored record
function dshKeyOf(p, pid) {
  const ref = typeof p?.apiKeyEnv === "string" && p.apiKeyEnv ? p.apiKeyEnv : null;
  if (ref) return dshResolveRef(ref);
  if (!pid) return { state: "none" };
  // a record id is a lowercase hyphenated identifier (dsh's own rule), so a
  // route named any other way cannot address one
  const record = dshRecordKey(pid);
  const rec = record && dshStore().records.get(record);
  if (!rec) return { state: "none" };
  if (rec.kind === "grant" || (rec.kind !== "api-key" && !rec.opaque && !rec.key && !rec.env?.length))
    return { state: "grant", ref: record };
  if (rec.key) return { state: "record", ref: record, key: rec.key };
  if (rec.opaque) return { state: "opaque", ref: record };
  // an api-key record may name the references its value lives under instead
  for (const name of rec.env || []) {
    const hit = dshResolveRef(name);
    if (hit.key) return { state: "record", ref: record, via: name, key: hit.key };
  }
  return { state: "unset", ref: record };
}
function dshKeyLabel(p, pid) {
  const k = dshKeyOf(p, pid);
  if (k.state === "env") return `key (env ${k.ref})`;
  if (k.state === "stored") return "key (stored)";
  if (k.state === "envfile") return "key (.dsh/.env)";
  if (k.state === "record") return k.via ? `key (dsh record, via ${k.via})` : "key (dsh sign-in record)";
  if (k.state === "unset") return `no-key (${k.ref} unset here)`;
  if (k.state === "opaque") return `key (${k.ref} is multi-line — cannot read)`;
  if (k.state === "grant") return "key (signed in by dsh, stored as a grant — not readable here)";
  if (k.state === "none") return "no-key (no apiKeyEnv, no stored record)";
  return "key";
}

// Both documents are verified in memory first, then the exact bytes are read
// back after rename. Only undo a write that actually reached the destination.
function writeDshDocument(file, before, text, mode) {
  let bak = null;
  try {
    if (before) {
      bak = file + ".bak-provider-sync-" + stamp();
      if (existsSync(bak)) bak += "-" + process.hrtime.bigint();
      writeFileSync(bak, before.text, { flag: "wx", mode: file === DSH_STORE ? 0o600 : before.mode });
      try { pruneBackups(file); } catch {}
    }
    atomicWrite(file, text, mode);
  } catch (e) {
    throw new Error(`cannot write ${disp(file)}: ${e.message}`);
  }
  try {
    const written = snapshotFile(file);
    if (written?.text !== text || (process.platform !== "win32" && mode !== null && written.mode !== mode))
      throw new Error(`the write to ${disp(file)} did not verify`);
  } catch (e) {
    restoreFile(file, before);
    throw e;
  }
  return bak && path.basename(bak);
}

function checkDshProviders(text, kind, want) {
  const p = kind === "legacy" ? parseDshSettings(text) : parseDshPatch(text);
  if (p.error || JSON.stringify(p.providers ?? {}) !== JSON.stringify(want))
    throw new Error("the dsh config would not contain the intended provider entries");
}

function writeDshFile(file, text, kind, want) {
  checkDshProviders(text, kind, want);
  const before = snapshotFile(file);
  return writeDshDocument(file, before, text, before?.mode ?? null);
}

// Decide record ownership before considering refs. Every retained record,
// including a sign-in kept for the same id in a second profile, keeps its
// dependent refs whether or not a route explicitly names one today.
export function dshStorePurge({ refs, records, keepRefs, keepRecords, errors, dryRun = false, beforeWrite }) {
  let before, store;
  const problems = [...errors];
  try {
    before = snapshotFile(DSH_STORE);
    if (!before) return { removed: [], kept: [] };
    store = parseDshStore(before.text);
    if (store.error) problems.push(`${disp(DSH_STORE)} (${store.error})`);
  } catch { problems.push(disp(DSH_STORE)); }
  if (problems.length) {
    console.error(`note: cannot inspect ${problems.join("; ")} — keeping all credentials that may be in use`);
    return { removed: [], kept: [...refs, ...records], uninspected: true };
  }
  const candidates = new Set(refs), protectedRefs = new Set(keepRefs);
  const kept = [], dropRecords = [];
  for (const [name, rec] of store.records) {
    const drop = records.has(name) && !keepRecords.has(name);
    if (drop) dropRecords.push(name);
    else if (records.has(name)) kept.push(name);
    for (const ref of rec.env) (drop ? candidates : protectedRefs).add(ref);
  }
  let out = before.text;
  const removed = [];
  for (const ref of candidates) {
    if (!store.refs.has(ref)) continue;
    if (protectedRefs.has(ref)) { kept.push(ref); continue; }
    out = deleteDshStoreRef(out, ref).text;
    removed.push(ref);
  }
  for (const name of dropRecords) {
    out = deleteDshStoreRecord(out, name).text;
    removed.push(name);
  }
  if (removed.length) {
    const back = parseDshStore(out);
    if (back.error || removed.some((n) => back.refs.has(n) || back.records.has(n)))
      throw new Error(`the credential purge would not verify in ${disp(DSH_STORE)}`);
    if (!dryRun) {
      beforeWrite?.(before);
      writeDshDocument(DSH_STORE, before, out, 0o600);
    }
  }
  return { removed, kept };
}
// provider entries as dsh parses them must be mappings; models must be a list
function dshProvidersOf(st) {
  if (st.error) throw new Error(st.error);
  return { __proto__: null, ...st.providers };
}
// dsh serves a route from its installed catalog and lets `modelOverrides` tune
// the entries of it; a `models` list *replaces* that catalog, and dsh refuses
// the combination ("sets modelOverrides ... beside a models list"), which takes
// the whole route out of every picker. Writing the list under such an entry
// would therefore break a working route, so it is reported instead.
const dshOverridesOnly = (p) =>
  !!p && typeof p === "object" && p.modelOverrides && typeof p.modelOverrides === "object" &&
  Object.keys(p.modelOverrides).length > 0 &&
  !(Array.isArray(p.models) && p.models.length > 0);
const DSH_OVERRIDES_WHY = (id) => `the entry "${id}" tunes the installed catalog with modelOverrides and lists no models; dsh refuses a models list beside modelOverrides — declare the fields on its model entries, or drop modelOverrides, by hand`;
// dsh accepts exactly two request modalities — `text` and `image` (llm-pi-ai's
// MODALITIES). Declaring anything else fails the model schema and takes that
// model out of every picker, so a server-reported list is narrowed to the ones
// dsh knows and dropped when nothing is left (an absent `input` means the
// route's default, which is text).
const DSH_INPUT = ["text", "image"];
export function dshInput(modalities) {
  if (!Array.isArray(modalities) || !modalities.length) return null;
  const keep = DSH_INPUT.filter((x) => modalities.includes(x));
  // only image is worth declaring: text alone is what an absent `input` already
  // means, and writing it would add a field that says nothing
  return keep.includes("image") ? keep : null;
}
// one model entry as it is written: a new one takes the server-reported context
// and modalities, an existing one keeps every field dsh owns and only has its
// context corrected
const dshModelFields = (c, m) => {
  const input = dshInput(m.input);
  const base = c ? { ...c } : { id: m.id };
  if (m.ctx != null && base.contextWindow !== m.ctx) base.contextWindow = m.ctx;
  // a server that reports image input gets it declared, on a new entry and on an
  // existing one alike: dsh refuses an image it was never told the model takes
  if (input && JSON.stringify(base.input ?? null) !== JSON.stringify(input)) base.input = input;
  return base;
};
const dshWrite = (st, providers) => {
  const text = st.kind === "patch" && st.fresh ? PATCH_HEADER.join("\n") + "\n" : st.text;
  return st.kind === "legacy" ? writeDshSettings(text, providers) : writeDshPatch(text, providers);
};

function availableDshRef(pid, reserved) {
  const base = dshRefName(pid);
  let ref = base;
  for (let suffix = 2; reserved(ref); suffix++) ref = `${base}_${suffix}`;
  return ref;
}

function dshCredentialPlan(st, providers, pid, { keyFlag, keyRaw, keyEnvFlag }) {
  const old = providers[pid];
  const oldRef = Object.hasOwn(providers, pid) ? dshRouteRef(old) : null;
  if (keyEnvFlag) return { ref: keyEnvFlag };
  if (oldRef && !keyFlag)
    return { ref: oldRef, note: `kept the entry's own reference ${oldRef} — pass --key K to change it` };
  const borrowed = !keyFlag && envRef(keyRaw);
  if (borrowed && !old) return { ref: borrowed };

  // Read the current store for each write: a single mesh run may already have
  // allocated a name that did not exist when its read-only probes ran.
  const before = snapshotFile(DSH_STORE);
  const store = parseDshStore(before?.text ?? "");
  if (store.error) throw new Error(store.error);
  const record = dshRecordKey(pid);
  const users = dshCredentialUsers(st.file, providers, pid);
  if (!keyFlag && store.records.has(record) && (old || (!users.errors.length && !users.records.has(record))))
    return { ref: null, note: `kept the credential dsh stored for "${pid}" (${record}) — pass --key K to replace it` };
  if (borrowed) return { ref: borrowed };

  const value = keyFlag || keyRaw || "dummy";
  const stored = store.refs.get(oldRef);
  const launch = oldRef && process.env[oldRef];
  const shadowed = launch && launch !== value;
  const sameKey = stored?.value === value && !shadowed;
  const ownerOnly = before && !(before.mode & 0o077);
  if (sameKey && ownerOnly) return { ref: oldRef };

  if (users.errors.length) throw new Error(`cannot inspect credential usage in ${users.errors.join("; ")}`);
  for (const rec of store.records.values()) for (const ref of rec.env) users.refs.add(ref);
  const homeEnv = dshHomeEnv();
  // Filling a shared ref can change another route's key even if an overriding
  // launch variable hides the change here. Preserve every working fallback.
  const sharedValue = stored ? stored.value : homeEnv[oldRef] || launch;
  let ref = oldRef;
  if (!ref || shadowed || (users.refs.has(ref) && sharedValue !== value)) {
    const reserved = (name) => users.refs.has(name) || store.refs.has(name) ||
      Object.hasOwn(process.env, name) || Object.hasOwn(homeEnv, name);
    ref = availableDshRef(pid, reserved);
  }
  const text = sameKey ? before.text : setDshStoreRef(before?.text ?? "", ref, value).text;
  const back = parseDshStore(text);
  if (back.error || back.refs.get(ref)?.value !== value)
    throw new Error(`the key for ${ref} would not verify in ${disp(DSH_STORE)}`);
  const note = !keyFlag && !keyRaw ? `no key known for ${ref} — storing "dummy" (an OpenAI-compatible route needs one)` : null;
  return { ref, note, store: value === "dummy" ? "dummy" : "key", before, text };
}

function dshRouteAt(providers, id, base) {
  const endpoint = normUrl(base);
  const matches = (pid) => nonblank(providers[pid]?.baseURL) && normUrl(providers[pid].baseURL) === endpoint;
  return matches(id) ? id : Object.keys(providers).find(matches);
}

// create or update an llm-pi-ai provider so `add` reaches every installed
// harness. Matched by base URL first (re-running updates instead of
// duplicating), then by id (a moved server re-points its entry).
export function dshUpsert({ id, name, base, api: apiFlag, keyRaw, keyFlag, keyEnvFlag, models, dryRun, create, refuseIdClash = false }) {
  if (!existsSync(DSH_HOME) && !create)
    return { status: "absent", why: `dsh not installed (${disp(DSH_HOME)} not found)` };
  const st = dshState({ create: !!create });
  if (st.kind === "empty") return { status: "empty", why: st.note || `nothing configured under ${disp(DSH_HOME)}` };
  if (st.error) return { status: "refused", why: st.error, file: st.file };
  const ov = dshHomeOverride();
  if (ov) return { status: "overridden", why: ov.why };
  const providers = dshProvidersOf(st);
  let pid = dshRouteAt(providers, id, base);
  let note = null;
  if (pid && pid !== id) note = `matched the existing entry "${pid}" by base URL — updating it`;
  else if (!pid) {
    pid = id;
    // mesh picks ids against a per-target taken map, so this is a last guard:
    // no entry matched the base URL, so anything already under this id belongs
    // to another server (or is incomplete) and must not be repointed
    const clash = providers[pid];
    if (refuseIdClash && clash !== undefined) {
      const owner = clash && typeof clash === "object" && clash.baseURL ? ` (${clash.baseURL})` : "";
      return { status: "refused", why: `"${pid}" is already in use${owner} — refusing to repoint it`, file: st.file };
    }
    if (clash && !keyFlag && !keyEnvFlag && dshKeyOf(clash, pid).ref)
      return { status: "refused", why: `"${pid}" already has a credential for a different URL — choose another id or supply --key or --key-env for this server`, file: st.file };
  }
  const old = providers[pid] && typeof providers[pid] === "object" ? providers[pid] : {};
  const existed = !!providers[pid];
  const n = models.length;
  if (dshOverridesOnly(old)) return { status: "refused", why: DSH_OVERRIDES_WHY(pid), file: st.file };
  let credential;
  try { credential = dshCredentialPlan(st, providers, pid, { keyFlag, keyRaw, keyEnvFlag }); }
  catch (e) { return { status: "refused", why: e.message, file: st.file }; }
  const { ref } = credential;
  const curModels = Array.isArray(old.models) ? old.models : [];
  const curById = new Map(curModels.map((m) => [m?.id, m]));
  let added = 0, changed = 0;
  const newModels = [];
  for (const m of models) {
    const c = curById.get(m.id);
    if (!c) { newModels.push(dshModelFields(null, m)); added++; continue; }
    curById.delete(m.id);
    const next = dshModelFields(c, m);
    if (next.contextWindow !== c.contextWindow) changed++;
    newModels.push(next);
  }
  const removed = curById.size;
  const entry = {
    ...old,
    // a declared route needs a protocol: the installed catalog does not
    // describe a self-hosted endpoint, so without one dsh refuses every model
    api: old.api || apiFlag || "openai-completions",
    baseURL: base,
    displayName: flags.name ? name : old.displayName || name,
    models: newModels,
  };
  // no apiKeyEnv at all on a record-authenticated route: the field is omitted,
  // not written as null
  if (ref) entry.apiKeyEnv = ref;
  else delete entry.apiKeyEnv;
  providers[pid] = entry;
  const res = {
    status: existed ? "updated" : "created",
    pid, n, ref,
    store: credential.store ?? null,
    file: st.file, kind: st.kind,
    added, changed, removed,
    // both notes can apply at once (an entry matched by base URL that also keeps a
    // credential); report them together rather than dropping the second
    note: [note, credential.note].filter(Boolean).join("; ") || null,
  };
  let wroteStore = false;
  try {
    const out = dshWrite(st, providers);
    checkDshProviders(out.text, st.kind, providers);
    if (dryRun) return res;
    const before = snapshotFile(st.file);
    if ((before?.text ?? "") !== st.text) throw new Error(`${disp(st.file)} changed while preparing the dsh write`);
    if (credential.store) {
      writeDshDocument(DSH_STORE, credential.before, credential.text, 0o600);
      wroteStore = true;
    }
    if (out.text !== st.text) writeDshDocument(st.file, before, out.text, before?.mode ?? null);
  } catch (e) {
    let why = e.message;
    if (wroteStore) {
      try { restoreFile(DSH_STORE, credential.before); }
      catch (re) { why += `; ${disp(DSH_STORE)} could not be rolled back: ${re.message}`; }
    }
    return { status: "error", why, pid, ref, file: st.file };
  }
  return res;
}

async function syncDsh({ apply, meshState }) {
  if (!existsSync(DSH_HOME)) { console.log(`dsh (${disp(DSH_HOME)}): not found — skipped`); return { status: "absent", why: "not installed" }; }
  const state = readState();
  const st = dshState();
  if (st.kind === "empty") { console.log(`dsh (${disp(DSH_HOME)}): ${st.note || "no profile and no settings.yaml — nothing configured"} — skipped`); return { status: "empty", why: st.note || "nothing configured" }; }
  const label = st.kind === "legacy" ? `${disp(st.file)} (pre-0.2 document)` : `${disp(st.file)} (profile ${st.profile})`;
  if (st.error) { console.log(`dsh (${label}): ${st.error} — skipped`); return { status: "refused", why: st.error }; }
  const ov = dshHomeOverride();
  if (ov) { console.log(`dsh (${label}): ${ov.why} — skipped`); return { status: "overridden", why: ov.why }; }
  const providers = dshProvidersOf(st);
  const ids = Object.keys(providers);
  console.log(`dsh (${label}): ${ids.length} provider(s)`);
  for (const nt of dshNotes(st)) console.log(`  note: ${nt}`);
  if (!ids.length) return { status: "empty", why: "no providers configured" };
  if (st.parsed?.disabled) console.log("  note: llm-pi-ai is disabled — writing through is still possible, but dsh will not apply it");
  const DEFAULT_CTX = 1_000_000; // llm-pi-ai's DEFAULT_CONTEXT_WINDOW when contextWindow is unset
  // probe all providers in parallel, then report in config order
  const rs = await Promise.all(ids.map(async (id) => {
    const p = providers[id];
    if (!p || typeof p !== "object") return { id, skip: "the entry is not a mapping" };
    if (dshOverridesOnly(p)) return { id, skip: DSH_OVERRIDES_WHY(id) };
    if (!p.baseURL) return { id, skip: "no baseURL (catalog provider)" };
    const k = dshKeyOf(p, id);
    const runKey = k.key || flags.key || null; // --key stands in for this run only
    // interrogate the route the way dsh does: the listing endpoint and the auth
    // header depend on the protocol the entry declares
    const api = typeof p.api === "string" && p.api ? p.api : "openai-completions";
    const pr = await probeDshCached(p.baseURL, api, runKey);
    if (pr.kind === "unsupported") return { id, skip: `dsh protocol "${api}" is not one this build can serve — provider-sync cannot interrogate it` };
    if (pr.kind === "offline") return { id, base: p.baseURL, offline: pr.error || "HTTP " + pr.status };
    if (pr.kind === "auth") return { id, base: p.baseURL, badauth: true, k, supplied: !k.key && !!flags.key };
    try { return { id, base: p.baseURL, kind: pr.kind, server: await fetchModels(pr, p.baseURL, runKey) }; }
    catch (e) { return { id, base: p.baseURL, err: e.message }; }
  }));
  let changes = 0;
  const edits = [];
  for (const r of rs) {
    if (r.skip) { console.log(`  ${r.id}: ${r.skip} — skipped`); continue; }
    if (r.offline) { console.log(`  ${r.id} (${r.base}): OFFLINE (${r.offline}) — skipped`); continue; }
    if (r.badauth) {
      console.log(r.supplied
        ? `  ${r.id} (${r.base}): AUTH 401 — the key passed with --key was rejected — check it`
        : r.k.state === "grant"
          ? `  ${r.id} (${r.base}): AUTH 401 — it is signed in through ${r.k.ref}, a grant provider-sync cannot read or send; check the sign-in, or pass --key K to check this server`
          : r.k.state === "unset"
            ? `  ${r.id} (${r.base}): AUTH 401 — its key is ${r.k.ref}, which is not set here (checked the environment, ${disp(DSH_STORE)} and ~/.dsh/.env); export it or pass --key K`
            : r.k.state === "opaque"
              ? `  ${r.id} (${r.base}): AUTH 401 — ${r.k.ref} is stored as a multi-line value provider-sync cannot read; pass --key K to check this server`
              : `  ${r.id} (${r.base}): AUTH 401 — key missing or invalid`);
      continue;
    }
    if (r.err) { console.log(`  ${r.id} (${r.base}): ERROR — ${r.err}`); continue; }
    rememberMeshListing(meshState, "dsh", r.id, r.base, r.server);
    const p = providers[r.id];
    const cur = Array.isArray(p.models) ? p.models : [];
    const visible = filterServerModels(
      r.server.filter((m) => !m.skip).map((m) => ({ id: m.id, ctx: m.ctx ?? null, input: m.input ?? null })),
      state,
      { target: "dsh", provider: r.id, baseURL: r.base },
    );
    const live = visible.server;
    const curById = new Map(cur.map((m) => [m?.id, m]));
    const liveIds = new Set(live.map((m) => m.id));
    const added = live.filter((m) => !curById.has(m.id));
    const removed = cur.filter((m) => !liveIds.has(m?.id));
    // a missing contextWindow means dsh's provider default applies, so compare
    // against the effective value — that is what pinning would change
    const eff = (c) => c.contextWindow ?? p.defaultContextWindow ?? DEFAULT_CTX;
    const ctxCh = live.filter((m) => { const c = curById.get(m.id); return c && m.ctx != null && eff(c) !== m.ctx; });
    // a server that reports image input gets it declared; dsh has no way to ask
    const modCh = live.filter((m) => { const c = curById.get(m.id); return c && dshInput(m.input) && JSON.stringify(c.input || ["text"]) !== JSON.stringify(dshInput(m.input)); });
    console.log(`  ${r.id} (${r.kind}, ${r.base}): ${live.length} on server, ${cur.length} in config`);
    if (visible.hidden.length) console.log(`    note: ${visible.hidden.length} model(s) hidden by provider-sync remove`);
    for (const a of added) console.log(`    + ${a.id}`);
    for (const a of removed) console.log(`    - ${a.id} (no longer on server)`);
    for (const c of ctxCh) console.log(`    ~ ctx ${c.id}: ${curById.get(c.id).contextWindow ?? `default ${eff(curById.get(c.id))}`} -> ${c.ctx}`);
    for (const c of modCh) console.log(`    ~ input ${c.id}: ${JSON.stringify(curById.get(c.id).input || ["text"])} -> ${JSON.stringify(dshInput(c.input))}`);
    if (!added.length && !removed.length && !ctxCh.length && !modCh.length) { console.log("    in sync"); continue; }
    changes += added.length + removed.length + ctxCh.length + modCh.length;
    edits.push({ id: r.id, live });
  }
  if (!edits.length) return { status: "in-sync", n: ids.length };
  const next = { ...providers };
  for (const ed of edits) {
    const p = next[ed.id];
    const cur = Array.isArray(p.models) ? p.models : [];
    const curById = new Map(cur.map((m) => [m?.id, m]));
    const models = [];
    for (const m of ed.live) models.push(dshModelFields(curById.get(m.id) ?? null, m));
    next[ed.id] = { ...p, models };
  }
  if (!apply) {
    meshState.dshProviders = next;
    console.log(`  ${changes} change(s) pending — re-run with --apply to write`);
    return { status: "pending", changes };
  }
  const out = dshWrite(st, next);
  const bak = writeDshFile(st.file, out.text, st.kind, next);
  console.log(`  APPLIED ${changes} change(s)${bak ? ` — backup at ${bak}` : ""}`);
  return { status: "applied", changes, providers: edits.length, file: st.file };
}

// ---------- cross-harness mesh ----------
// Every harness is a source; mesh copies a provider it is missing from the
// others. It only adds and enriches: removals stay with the server sync and
// `remove`. Sources are read from all installed harnesses, writes go only to
// the selected --target.
function meshSourceKey(raw, ref, resolved) {
  if (ref && resolved !== "dummy") return { kind: "env", ref };
  if (!ref && raw && raw !== "dummy") return { kind: "literal", value: raw };
  return { kind: "none" };
}

export function opencodeMeshSources(cfg, auth = loadAuth()) {
  const out = [];
  for (const id of providerIds(cfg)) {
    const { shape, entry } = providerShape(cfg, id);
    if (!entry || typeof entry !== "object") continue;
    const baseURL = entryBaseURL(shape, entry);
    if (!baseURL) continue;
    const models = [];
    for (const [mid, m] of Object.entries(entry.models || {})) {
      if (!m || typeof m !== "object") continue;
      models.push({
        id: serverModelID(shape, mid, m),
        ctx: typeof m.limit?.context === "number" ? m.limit.context : null,
        input: entryInputMods(shape, m),
        releaseDate: m.releaseDate ?? m.release_date ?? null,
      });
    }
    const ck = configApiKey(cfg, id);
    const c = credentialFor(id, auth, cfg);
    const key = meshSourceKey(ck, envRef(ck), c.key);
    const hasKey = !!(ck && ck !== "dummy") || Object.hasOwn(auth, id) || ["stored", "unknown"].includes(c.state);
    out.push({
      target: "opencode", id, name: entry.name || id, baseURL, api: shape === "native" ? entry.api || null : null,
      pkg: entry.package ?? entry.npm ?? null, models, modelKeys: new Set(Object.keys(entry.models || {})),
      key, hasKey, probeKey: c.key, enabled: true, writable: true,
    });
  }
  return out;
}

function hermesMeshApi(e) {
  if (!e.transport || e.transport === "openai_chat" || e.transport === "chat_completions") return "openai-completions";
  if (e.transport === "anthropic_messages") return "anthropic-messages";
  return e.transport;
}

export function hermesMeshSources(text, { cfg = {}, auth = {}, doc } = {}) {
  const out = [];
  try { doc ??= hermesDocs(text); } catch { return out; }
  for (const e of doc.entries) {
    if (!e || e.enabled === false || !e.base_url) continue;
    const models = (e.models || [])
      .filter((m) => m && typeof m === "object" && typeof m.id === "string" && m.id)
      .map((m) => ({ id: m.id, ctx: typeof m.ctx === "number" ? m.ctx : null, input: null, releaseDate: null }));
    const raw = e.api_key && e.api_key !== "dummy" ? e.api_key : null;
    const ref = raw ? /^\$\{([^}]+)\}$/.exec(raw)?.[1] : e.key_env;
    const probeKey = hermesKey(e, cfg, auth).key || (ref && process.env[ref]);
    const key = meshSourceKey(raw, ref, probeKey);
    // a flow-style entry can be read, it just cannot be rewritten in place, so
    // it stays a usable source (writable is false) instead of being discarded
    out.push({
      target: "hermes", id: e.key || e.name || e.base_url, name: e.name || e.key || e.base_url,
      baseURL: e.base_url, api: hermesMeshApi(e), models, key, probeKey, enabled: true, writable: !e.flow,
    });
  }
  return out;
}

export function dshMeshSources(st) {
  const out = [];
  let providers;
  try { providers = dshProvidersOf(st); } catch { return out; }
  for (const [pid, p] of Object.entries(providers)) {
    if (!p || typeof p !== "object" || Array.isArray(p) || !p.baseURL) continue;
    const models = Array.isArray(p.models)
      ? p.models.filter((m) => m && typeof m === "object" && typeof m.id === "string" && m.id)
        .map((m) => ({ id: m.id, ctx: typeof m.contextWindow === "number" ? m.contextWindow : null, input: Array.isArray(m.input) ? m.input : null, releaseDate: null }))
      : [];
    const dk = dshKeyOf(p, pid);
    const key = meshSourceKey(null, p.apiKeyEnv, dk.key);
    const overrides = dshOverridesOnly(p);
    out.push({
      target: "dsh", id: pid, name: p.displayName || pid, baseURL: p.baseURL, api: p.api || "openai-completions",
      pkg: null, models, key, hasKey: !!dk.ref, probeKey: dk.key,
      enabled: true, writable: !overrides, skipWhy: overrides ? DSH_OVERRIDES_WHY(pid) : null,
    });
  }
  return out;
}

// a Hermes group can register the same server in both surfaces (and in
// several copies): every writable copy is one target entry
function hermesMeshExisting(group, entries) {
  const matches = entries.filter((e) => e && normUrl(e.base_url) === group.normKey);
  if (!matches.length) return null;
  const writable = matches.filter((e) => !e.flow && e.enabled !== false);
  if (!writable.length) {
    if (matches.some((e) => e.enabled === false)) return { skipWhy: "target entry is disabled" };
    return { skipWhy: "exists in a flow-style entry, cannot rewrite" };
  }
  const models = [];
  const seen = new Set();
  for (const e of writable)
    for (const m of e.models || [])
      if (m && m.id && !seen.has(m.id)) {
        seen.add(m.id);
        models.push({ id: m.id, ctx: typeof m.ctx === "number" ? m.ctx : null, input: null });
      }
  // The writer updates every matching copy. A declared reference (including
  // one that is unset in this process) or key command belongs to its owner.
  const hasKey = writable.some((e) => e.key_env || e.key_cmd || (e.api_key && e.api_key !== "dummy"));
  const first = writable[0];
  return { id: first.key || first.name || group.normKey, models, hasKey };
}

// Check the surface the Hermes writer would append to before probing a new
// provider. A usable existing copy can still be updated in a partial document.
function hermesMeshAppendRefusal(h) {
  if (h.error) return h.error;
  if (!h.docs.length || h.docs.some((d) => d.form === "dict" && !d.error && !d.unparsed)) return null;
  const list = h.docs.find((d) => d.form === "list" && !d.error);
  if (!list) return h.error || h.docs.flatMap((d) => d.unparsedEntries || [])[0]?.note || "no usable provider section";
  if (list.unparsed) return "cannot append beside an unreadable custom_providers entry";
  if (list.entries.length && list.fldInd !== list.listInd + 2) return "cannot append to an unusually indented custom_providers list";
  return null;
}

const meshKeyLabel = (key) => key.kind === "literal" ? "key copied" : key.kind === "env" ? "key reference copied" : "key not copied";
const meshKeyRaw = (key) => key.kind === "literal" ? key.value : key.kind === "env" ? `{env:${key.ref}}` : null;
const meshPlural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

// Fresh installs need not have a cache yet. Include OpenCode's built-in
// integrations and local runtimes, even when models.dev has no entry.
const KNOWN_OC_IDS = `
302ai abacus abliteration-ai above agentrouter agnes ai-router aiand aihubmix aixy aki-io alibaba alibaba-cn
alibaba-coding-plan alibaba-coding-plan-cn alibaba-token-plan alibaba-token-plan-cn amazon-bedrock ambient amd
anthropic anyapi arcee atomic-chat auriko azure azure-cognitive-services bailing baseten berget blueclaw bothub
cerebras chutes clarifai claude-agent claudinio cline-pass cloudferro-sherlock cloudflare-ai-gateway cloudflare-workers-ai
cohere coralbricks cortecs crof crossmodel crusoe daoxe databricks deepinfra deepseek digitalocean dinference drun
ebcloud echo edenai empiriolabs evroc fastrouter fireworks-ai freemodel friendli frogbot github-copilot
github-copilot-enterprise gitlab gmicloud google google-vertex google-vertex-anthropic greenpt groq helicone
hetzner hpc-ai huggingface hyper iflowcn impossibl inception inceptron inference inferx infomaniak io-net
iteracompute jalapeno jiekou kenari kilo kimi-for-coding klokintegration kosmik kuae-cloud-coding-plan lilac litellm llama
llmgateway llmgateway-providers llmtech llmtr lmstudio longcat lucidquery lynkr meganova merge-gateway meta
minimax minimax-cn minimax-cn-coding-plan minimax-coding-plan mistral mixlayer moark modal model-oracle-ai modelis
modelscope moonshotai moonshotai-cn morph nan nano-gpt nearai nebius neon neosmith neuralwatt nova novita-ai
nvidia ofox ollama ollama-cloud openai opencode opencode-go openreason openrouter opper orcarouter ovhcloud pendra
perplexity perplexity-agent pioneer poe poolside privatemode-ai qihang-ai qiniu-ai qvac regolo-ai requesty
routing-run runinfra sakana salad-cloud sap-ai-core sarvam scaleway scnet-token-plan scx-ai sensenova siliconflow
siliconflow-cn snowflake-cortex stackit standardcompute stepfun stepfun-ai stepfun-ai-step-plan stepfun-step-plan
subconscious submodel synthetic tencent-coding-plan tencent-token-plan tencent-tokenhub tensorx the-grid-ai
thinkingmachines tinfoil togetherai tokengo tokenrouter trustedrouter umans-ai umans-ai-coding-plan unorouter
upstage v0 vancine venice vercel vivgrid vllm volcengine volcengine-coding-plan vultr wafer.ai wandb watsonx xai
xiaomi xiaomi-token-plan-ams xiaomi-token-plan-cn xiaomi-token-plan-sgp xpersona zai zai-coding-plan zeldoc
zenifra zenmux zhipuai zhipuai-coding-plan`.trim().split(/\s+/);

// Asking the OpenCode CLI for a catalog can start its service and initialize
// the data directory. Read checkpointed provider IDs without creating sidecars.
function opencodeDbIds(sql) {
  if (!authInDb || !existsSync(authBackend.dbPath)) return [];
  const uri = pathToFileURL(authBackend.dbPath);
  uri.searchParams.set("immutable", "1");
  const result = spawnSync("sqlite3", ["-batch", "-readonly", "-init", os.devNull, uri.href, sql], {
    encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? result.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
}
const opencodeAccountIds = once(() => new Set(opencodeDbIds("SELECT DISTINCT integration_id FROM credential")));

function opencodeMeshTaken(cfg, auth) {
  const taken = new Map();
  for (const id of [...KNOWN_OC_IDS, ...Object.keys(auth), ...Object.keys(_dbCreds || {}), ...opencodeAccountIds()]) taken.set(id, null);
  const cacheHome = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  for (const file of [path.join(cacheHome, "opencode/models.json"), process.env.OPENCODE_MODELS_PATH]) {
    if (!file || !existsSync(file)) continue;
    try {
      const catalog = JSON.parse(readFileSync(file, "utf8"));
      for (const [id, provider] of Object.entries(catalog)) {
        taken.set(id, null);
        if (typeof provider?.id === "string") taken.set(provider.id, null);
      }
    } catch { /* an absent or unreadable cache does not free a known builtin */ }
  }
  const catalogIds = opencodeDbIds(`SELECT DISTINCT json_extract(p.value, '$.id')
    FROM kv, json_each(json_extract(kv.value, '$.body')) AS p
    WHERE (kv.key = 'models-dev:v2:catalog' OR kv.key GLOB 'models-dev:v2:catalog:*')
    AND p.type = 'object'`);
  for (const id of catalogIds) taken.set(id, null);
  for (const id of providerIds(cfg)) {
    const { shape, entry } = providerShape(cfg, id);
    taken.set(id, entryBaseURL(shape, entry) || null);
  }
  return taken;
}

const meshRoute = (target, id, url) => `${target}\0${id}\0${normUrl(url)}`;
function meshListing(server) {
  const models = server.filter((m) => m && m.id && !m.skip);
  return { status: models.length ? "ok" : "zero", models };
}
function rememberMeshListing(meshState, target, id, url, server) {
  if (!flags.provider) meshState.listings.set(meshRoute(target, id, url), meshListing(server));
}

const dshMeshRefTaken = (ref, refs) => refs.has(ref) || dshResolveRef(ref).state !== "unset";
function reserveDshMeshRef(plan, existing, refs) {
  if (plan.action === "skip" || plan.action === "none" || existing?.hasKey) return;
  refs.add(plan.key.kind === "env" ? plan.key.ref : availableDshRef(plan.id, (ref) => dshMeshRefTaken(ref, refs)));
}

async function probeMeshGroup(group, protocol, listings) {
  const key = group.probeKey === "dummy" ? flags.key || "dummy" : group.probeKey || flags.key || null;
  for (const s of group.sources) {
    if ((s.api || "openai-completions") !== protocol || (s.probeKey || flags.key || null) !== key) continue;
    const observed = listings.get(meshRoute(s.target, s.id, s.baseURL));
    if (observed) return observed;
  }
  // dsh speaks the protocol at the configured baseURL, which need not end in
  // /v1. Its probe still shares richer llama.cpp and LM Studio discovery.
  const dshSource = group.sources.find((s) => s.target === "dsh" && s.api === protocol);
  const base = dshSource?.baseURL || group.baseURL;
  try {
    const pr = dshSource || protocol !== "openai-completions"
      ? await probeDshCached(base, protocol, key)
      : await probeCached(base, key);
    if (pr.kind === "auth") return { status: "auth" };
    if (pr.kind === "offline") return { status: "offline", error: pr.error };
    return meshListing(await fetchModels(pr, base, key));
  } catch (e) {
    return { status: "offline", error: e.message };
  }
}

async function runMesh({ apply, target, auth, state, meshState, out }) {
  const report = [], written = [];
  let changes = 0;
  if (flags.provider) return { summary: "skipped — --provider", report, written, changes };
  const selected = target === "all" ? ["opencode", "hermes", "dsh"] : [target];
  // `--target opencode` is explicit and creates a config even where OpenCode is
  // absent (matching `add`); on `--target all` a machine with no OpenCode trace
  // has nothing to write there, so that target is skipped
  const ocOnDisk = existsSync(CFG);
  const ocActive = selected.includes("opencode") && (target === "opencode" || opencodeInstalled());
  const fresh = ocActive && !ocOnDisk;
  // a fresh 2.x install gets a native config, a 1.x install the legacy shape
  const ocCfg = meshState.ocCfg ?? (ocOnDisk ? loadCfg() : ocActive && authInDb ? { providers: {} } : { provider: {} });
  // read sources from every installed harness, even when OpenCode is not a target
  const sources = [];
  if (ocOnDisk) sources.push(...opencodeMeshSources(ocCfg, auth));
  const hermesText = meshState.hermesText ?? (existsSync(HERMES_CFG) ? readFileSync(HERMES_CFG, "utf8") : null);
  const hermesDoc = hermesText != null ? hermesDocs(hermesText) : null;
  if (hermesDoc) sources.push(...hermesMeshSources(hermesText, { cfg: ocCfg, auth, doc: hermesDoc }));
  let dshSt = null;
  if (existsSync(DSH_HOME)) {
    try { dshSt = dshState(); } catch {}
    // a home-level patch overrides the profile: its entries are not this
    // profile's catalog, so they must not become mesh sources
    if (dshSt && (dshSt.kind === "empty" || dshSt.error || dshHomeOverride())) dshSt = null;
  }
  if (dshSt) {
    if (meshState.dshProviders) dshSt.providers = meshState.dshProviders;
    try { sources.push(...dshMeshSources(dshSt)); } catch {}
  }
  const groups = groupSources(sources);
  // ids already used by each target, so a new entry never repoints another
  // server's entry (dsh matches by id when no base URL matches)
  const needsOcId = ocActive && groups.some((g) => !g.sources.some((s) => s.target === "opencode"));
  const ocTaken = needsOcId ? opencodeMeshTaken(ocCfg, auth) : new Map();
  const hermesTaken = new Map();
  const hermesEntries = hermesDoc?.entries || [];
  const hermesAppendRefusal = hermesDoc && hermesMeshAppendRefusal(hermesDoc);
  for (const e of hermesEntries)
    for (const id of [e.key, e.name]) if (id && !hermesTaken.has(id)) hermesTaken.set(id, e.base_url || null);
  const dshTaken = new Map();
  const dshRefs = new Set();
  if (dshSt && selected.includes("dsh")) {
    const providers = dshProvidersOf(dshSt);
    for (const record of dshStore().records.keys())
      if (record.startsWith(DSH_RECORD_PREFIX)) dshTaken.set(record.slice(DSH_RECORD_PREFIX.length), null);
    for (const [id, p] of Object.entries(providers)) dshTaken.set(id, p?.baseURL || null);
    for (const ref of dshCredentialUsers(dshSt.file, providers).refs) dshRefs.add(ref);
  }
  // a provider the user disabled in OpenCode is never written there, even when
  // another harness knows it — but it stays a source for Hermes and dsh
  const ocDisabled = new Set(Array.isArray(ocCfg.disabled_providers) ? ocCfg.disabled_providers.filter((v) => typeof v === "string") : []);
  if (selected.includes("opencode") && !ocActive && groups.length)
    report.push("opencode: skipped — opencode not installed");
  const active = { opencode: ocActive, hermes: hermesText != null, dsh: !!dshSt };
  const takenFor = { opencode: ocTaken, hermes: hermesTaken, dsh: dshTaken };
  const plans = [];
  for (const g of groups) {
    let groupProbe;
    for (const t of selected) {
      if (!active[t]) continue;
      const existing = t === "hermes" ? hermesMeshExisting(g, hermesEntries) : g.sources.find((s) => s.target === t);
      const taken = takenFor[t];
      // dsh invents a credential reference from the route ID when no explicit
      // reference will be copied. That name can belong to a different route.
      const reserved = t === "dsh" && g.key.kind !== "env" ? (id) => dshMeshRefTaken(dshRefName(id), dshRefs) : undefined;
      const { id } = chooseProviderId(g, { existingId: existing?.id, taken, reserved });
      const protocol = chooseProtocol(g, t, existing);
      let why = existing?.skipWhy || protocol.why;
      if (t === "hermes" && !existing && !why) why = hermesAppendRefusal;
      if (t === "opencode" && (ocDisabled.has(id) || g.sources.some((s) => s.target === t && ocDisabled.has(s.id))))
        why = "disabled in OpenCode";
      if (why) {
        plans.push({ g, target: t, plan: { action: "skip", id: existing?.id, why } });
        continue;
      }
      if (existing && g.sources.every((s) => s.target === t)) continue;
      // A route may see a narrower listing than another credential on the
      // same URL. Its own successful server phase is authoritative, even
      // when its package cannot be translated into a new route elsewhere.
      let probe = existing && meshState.listings.get(meshRoute(t, existing.id, g.baseURL));
      if (!probe) {
        groupProbe ??= await probeMeshGroup(g, protocol.api, meshState.listings);
        probe = groupProbe;
      }
      const plan = planTarget(g, { target: t, existing, id, protocol, probe, state, taken });
      if (t === "dsh") reserveDshMeshRef(plan, existing, dshRefs);
      plans.push({ g, target: t, plan, probe, existing });
    }
  }
  const pending = plans.filter(({ plan }) => ["create", "update", "key"].includes(plan.action));
  changes = pending.length;
  // a write failure must not abort the other targets (or hide behind a summary
  // that claims the change), so each plan keeps its own outcome
  const outcomes = new Map();
  const fail = (entries, why) => {
    process.exitCode = 1;
    for (const e of entries) outcomes.set(e, { kind: "failed", why });
  };
  const outSize = out ?? 65536;
  if (apply && pending.length) {
    // OpenCode: one write for every plan, in the file's own shape
    const ocPending = pending.filter((p) => p.target === "opencode");
    if (ocPending.length && ocActive) {
      let providers = 0, models = 0;
      try {
        for (const { g, plan } of ocPending) {
          const { shape, entry } = providerShape(ocCfg, plan.id);
          const today = todayIso();
          const next = { ...(entry?.models || {}) };
          for (const m of plan.added) {
            const date = m.releaseDate && releaseFresh(m.releaseDate, today) ? m.releaseDate : today;
            next[m.id] = upsertEntry(null, { id: m.id, ctx: m.ctx, input: m.input }, { out: outSize, shape, today: date });
            models++;
          }
          upsertOpencodeProvider(ocCfg, { id: plan.id, name: plan.name, base: g.baseURL, models: next, key: meshKeyRaw(plan.key) });
          providers++;
        }
        saveCfg(ocCfg);
        if (fresh) console.log(`created ${CFG}`);
        written.push(`  opencode  ${disp(CFG)}  ${providers} provider(s), ${models} model(s)${fresh ? ", new config file" : ""}`);
      } catch (e) {
        console.error(`error: opencode config not written: ${e.message}`);
        fail(ocPending, e.message);
        written.push(`  opencode  ${disp(CFG)}  FAILED — nothing changed for this target`);
      }
    }
    // Hermes: hermesUpsert replaces the models block, so pass the union
    const hPending = pending.filter((p) => p.target === "hermes");
    if (hPending.length && hermesText != null) {
      let providers = 0, models = 0;
      for (const entry of hPending) {
        const { g, plan } = entry;
        let r;
        try {
          r = hermesUpsert({
            // a new Hermes entry is named like `add` names it: by provider id
            name: plan.action === "create" ? plan.id : plan.name, base: g.baseURL, key: meshKeyRaw(plan.key),
            keyName: hermesProviderKey(plan.id),
            // a new entry needs a default; an existing one keeps its default_model
            model: plan.action === "create" ? plan.models[0]?.id || null : null,
            models: plan.models.map((m) => ({ id: m.id, ctx: m.ctx ?? null })),
            dryRun: false,
          });
        } catch (e) { r = { status: "error", why: e.message }; }
        if (r.status === "created" || r.status === "updated") { providers++; models += plan.added.length; }
        else if (r.status === "error") fail([entry], r.why);
        else outcomes.set(entry, { kind: "skipped", why: r.why });
      }
      if (providers) written.push(`  hermes    ${disp(HERMES_CFG)}  ${providers} provider(s), ${models} model(s)`);
    }
    // dsh: its writer also replaces the models list, so pass the union
    const dPending = pending.filter((p) => p.target === "dsh");
    if (dPending.length && dshSt) {
      let providers = 0, models = 0;
      for (const entry of dPending) {
        const { g, plan } = entry;
        let r;
        try {
          r = dshUpsert({
            id: plan.id, name: plan.name, base: entry.existing?.baseURL || g.baseURL, api: plan.protocol,
            keyRaw: meshKeyRaw(plan.key),
            models: plan.models.map((m) => ({ id: m.id, ctx: m.ctx ?? null, input: m.input })),
            create: false, refuseIdClash: true,
          });
        } catch (e) { r = { status: "error", why: e.message }; }
        if (r.status === "created" || r.status === "updated") { providers++; models += plan.added.length; }
        else if (r.status === "error") fail([entry], r.why);
        else outcomes.set(entry, { kind: "skipped", why: r.why });
      }
      if (providers) written.push(`  dsh       ${disp(dshSt.file || DSH_HOME)}  ${providers} provider(s), ${models} model(s)`);
    }
  }
  // report after the writes, so an applied run only claims what actually landed
  const reportedNotes = new Set();
  for (const entry of plans) {
    const { g, target: t, plan, probe } = entry;
    if (plan.action === "skip") { report.push(`${t} ${plan.id || g.displayName}: skipped — ${plan.why}`); continue; }
    if (plan.action === "none") continue;
    const outcome = outcomes.get(entry);
    if (outcome?.kind === "failed") { report.push(`${t} ${plan.id}: FAILED — ${outcome.why}`); continue; }
    if (outcome?.kind === "skipped") { report.push(`${t} ${plan.id}: skipped — ${outcome.why}`); continue; }
    // the provider's origin is the first harness that knew it; `plan.from` is
    // the origin of the added models (server when the live listing won)
    const origin = g.sources?.[0]?.target || plan.from;
    const offline = probe?.status === "offline" ? " — cached; server offline" : probe?.status === "auth" ? " — cached; the server rejected the key" : "";
    // a fresh config is created by this run; say so where `add` says it
    const freshNote = t === "opencode" && fresh ? ", new config file" : "";
    if (plan.action === "create")
      report.push(`${t} + ${plan.id} (from ${origin}, ${meshPlural(plan.added.length, "model")}, ${meshKeyLabel(plan.key)}${freshNote})${offline}`);
    else if (plan.action === "update")
      report.push(`${t} ~ ${plan.id}: ${plan.added.map((m) => "+" + m.id).join(", ")} (from ${origin})${offline}`);
    else if (plan.action === "key")
      report.push(`${t} ~ ${plan.id}: ${meshKeyLabel(plan.key)}${offline}`);
    // a merged ctx that differed between harnesses is worth saying once
    for (const note of plan.ctxNotes || [])
      if (!reportedNotes.has(note)) { reportedNotes.add(note); report.push(`note: ${note}`); }
  }
  let summary = "";
  if (pending.length) {
    if (apply) summary = "";
    else summary = `${pending.length} change(s) pending — re-run with --apply to write`;
  } else summary = "in sync";
  return { summary, report, written, changes };
}

// ---------- validation ----------
// Check the model fields we manage before writing. Native fields and model
// types follow https://opencode.ai/docs/providers/#models .
const MODS = new Set(["text", "image", "audio", "video", "pdf"]);
const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const stringList = (v) => Array.isArray(v) && v.every((item) => typeof item === "string");
const stringHeaders = (v) => isPlainObject(v) && Object.values(v).every((item) => typeof item === "string");
const LEGACY_MODEL_KEYS = new Set([
  "id", "name", "family", "release_date", "attachment", "reasoning", "temperature",
  "tool_call", "interleaved", "cost", "limit", "modalities", "experimental",
  "status", "provider", "options", "headers", "variants",
]);
const NATIVE_MODEL_KEYS = new Set([
  "modelID", "type", "family", "name", "releaseDate", "compatibility", "package", "settings",
  "headers", "body", "capabilities", "variants", "cost", "disabled", "limit",
]);
const FREEFORM_FORMATS = new Set(["text", "regex", "lark"]);
const NATIVE_CAPABILITY_KEYS = new Set(["tools", "freeform", "input", "output", "temperature", "reasoning"]);
function validationIssues(cfg) {
  const issues = new Map();
  for (const pid of providerIds(cfg)) {
    const { shape, entry } = providerShape(cfg, pid);
    for (const [k, m] of Object.entries(entry?.models || {})) {
      // Include the offending value in the comparison, never in the report:
      // replacing an invalid value with a different invalid value is a new issue.
      const bad = (message, value) => issues.set(JSON.stringify([shape, pid, k, message, value]), `${pid}/${k}: ${message}`);
      if (!isPlainObject(m)) { bad("model entry is not an object", m); continue; }
      if (m.name !== undefined && typeof m.name !== "string") bad("name must be a string", m.name);
      if (shape === "native") {
        for (const key of Object.keys(m))
          if (!NATIVE_MODEL_KEYS.has(key)) bad(`unknown model key "${key}"`, m[key]);
        if (m.type !== undefined && typeof m.type !== "string") bad("type must be a string", m.type);
        if (m.modelID !== undefined && typeof m.modelID !== "string") bad("modelID must be a string", m.modelID);
        if (m.releaseDate !== undefined && !(typeof m.releaseDate === "string" && /^\d{4}-\d{2}(-\d{2})?$/.test(m.releaseDate)))
          bad("releaseDate must be YYYY-MM or YYYY-MM-DD", m.releaseDate);
        if (m.headers !== undefined && !stringHeaders(m.headers)) bad("headers must contain strings", m.headers);
        if (m.variants !== undefined && !(Array.isArray(m.variants) && m.variants.every((v) => isPlainObject(v) && typeof v.id === "string")))
          bad("variants must be a list of objects with IDs", m.variants);
        if (m.limit !== undefined && !isPlainObject(m.limit)) bad("limit must be an object", m.limit);
        for (const side of ["context", "input", "output"])
          if (m.limit?.[side] !== undefined && !Number.isSafeInteger(m.limit[side])) bad(`limit.${side} must be an integer`, m.limit[side]);
        const caps = m.capabilities;
        if (caps !== undefined && !isPlainObject(caps))
          bad("capabilities must be an object", caps);
        else if (caps) {
          for (const key of Object.keys(caps))
            if (!NATIVE_CAPABILITY_KEYS.has(key)) bad(`unknown capability "${key}"`, caps[key]);
          for (const side of ["input", "output"])
            if (caps[side] !== undefined && !stringList(caps[side])) bad(`capabilities.${side} must be a list of strings`, caps[side]);
          if (caps.freeform !== undefined && !(Array.isArray(caps.freeform) && caps.freeform.every((v) => FREEFORM_FORMATS.has(v))))
            bad("capabilities.freeform must be a list of text, regex or lark formats", caps.freeform);
          for (const flag of ["tools", "temperature"])
            if (caps[flag] !== undefined && typeof caps[flag] !== "boolean") bad(`capabilities.${flag} must be true or false`, caps[flag]);
        }
        continue;
      }
      for (const key of Object.keys(m)) if (!LEGACY_MODEL_KEYS.has(key)) bad(`unknown model key "${key}"`, m[key]);
      if (m.limit && (!m.limit.context || !m.limit.output)) bad("limit needs context+output", m.limit);
      for (const side of ["input", "output"]) {
        const values = m.modalities?.[side];
        if (values === undefined) continue;
        if (!stringList(values)) { bad(`modalities.${side} must be a list of strings`, values); continue; }
        for (const v of values) if (!MODS.has(v)) bad(`bad modality "${v}"`, [side, v]);
        if (side === "input" && !values.includes("text")) bad('input must include "text"', values);
      }
    }
  }
  return issues;
}
export const validate = (cfg) => [...validationIssues(cfg).values()];

// ---------- migrate: legacy provider.<id> -> native providers.<id> ----------
// OpenCode 2.x reads legacy entries by migrating them at load, but drops the
// legacy release_date on the way — and the desktop/web picker hides models
// without a native releaseDate. Writing the native shape is therefore the only
// way to keep local models visible. The conversion is deliberately strict: a
// field with no native equivalent makes the whole entry skipped, because a
// half-converted provider that OpenCode would load differently is worse than
// leaving the working legacy one alone.
// https://opencode.ai/docs/migrate-v1/#providers : keep the runtime choice,
// including the absence of an override on a built-in catalog provider.
export function mapLegacyPackage(npm) {
  if (!npm) return undefined;
  const name = npm.replace(/^aisdk:/, "").replace(/^@opencode-ai\/ai\//, "@opencode/ai/");
  return name.startsWith("@opencode/ai/") ? name : `aisdk:${name}`;
}

// V1's @ai-sdk/openai-compatible passed non-setting model/variant options
// through as request body fields. Other runtimes receive their package settings.
const COMPATIBLE_SETTINGS = new Set([
  "apiKey", "baseURL", "timeout", "chunkTimeout", "headerTimeout",
  "reasoningEffort", "textVerbosity", "user", "strictJsonSchema",
]);
// V1 options are open-ended, but V2 reads some names as typed settings of its
// own. Refuse an ambiguous nested override rather than write an unusable entry.
function migrationSettingsIssue(settings, providerLevel) {
  for (const field of providerLevel ? ["cache", "compaction", "tls"] : ["cache", "compaction"])
    if (Object.hasOwn(settings, field)) return `${field} needs manual conversion`;
  if (settings.encoding !== undefined && !["zstd", "gzip", "none"].includes(settings.encoding))
    return "encoding must be zstd, gzip or none";
  if (providerLevel) {
    if (settings.transport !== undefined && !["http", "websocket"].includes(settings.transport))
      return "transport must be http or websocket";
    for (const key of ["timeout", "chunkTimeout", "headerTimeout"])
      if (settings[key] !== undefined && settings[key] !== false && !Number.isFinite(settings[key]))
        return `${key} must be a number or false`;
  }
  return null;
}
function legacyModelOverlay(options, npm) {
  if (!isPlainObject(options)) return { why: "must be an object" };
  // These have package-specific merging or control semantics. Leave the legacy
  // entry in place rather than silently activating a variant or losing headers.
  for (const key of ["disabled", "headers", "body", "extraBody", "cache"])
    if (Object.hasOwn(options, key)) return { why: `contains "${key}", which needs manual conversion` };
  if (options.thinking?.blockBinding === false || options.reasoningConfig?.blockBinding === false)
    return { why: "contains a thinking blockBinding override that needs manual conversion" };
  const overlay = { settings: structuredClone(options) };
  if (npm === "@ai-sdk/openai-compatible") {
    const entries = Object.entries(overlay.settings);
    overlay.settings = Object.fromEntries(entries.filter(([key]) => COMPATIBLE_SETTINGS.has(key)));
    const body = entries.filter(([key]) => !COMPATIBLE_SETTINGS.has(key));
    if (body.length) overlay.body = Object.fromEntries(body);
  }
  const why = migrationSettingsIssue(overlay.settings, false);
  return why ? { why } : { overlay };
}

function convertLegacyModel(key, m, npm, dropped) {
  const bad = (why) => ({ ok: false, why: `model "${key}" ${why}` });
  if (!isPlainObject(m)) return bad("is not an object");
  const e = {};
  const caps = {};
  for (const [k, v] of Object.entries(m)) {
    switch (k) {
      case "modalities": {
        if (!isPlainObject(v)) return bad("has modalities that are not an object");
        for (const [side, values] of Object.entries(v)) {
          if (side !== "input" && side !== "output") return bad(`has modalities.${side}, which has no native equivalent`);
          if (!stringList(values) || !values.every((x) => MODS.has(x)))
            return bad(`has modalities.${side} that is not a list of strings`);
          caps[side] = [...values];
        }
        break;
      }
      case "attachment": {
        if (typeof v !== "boolean") return bad("has a non-boolean attachment");
        const input = m.modalities?.input;
        if (input === undefined) {
          if (!v) return bad("has attachment: false with inherited inputs; its modalities need manual conversion");
          caps.input = ["text", "image"];
        } else if (Array.isArray(input) && v !== input.some((item) => item !== "text")) {
          return bad("has conflicting attachment and modalities.input values");
        }
        break;
      }
      case "tool_call":
        if (typeof v !== "boolean") return bad("has a non-boolean tool_call");
        caps.tools = v;
        break;
      case "reasoning":
        if (typeof v !== "boolean") return bad("has a non-boolean reasoning");
        caps.reasoning = { supported: v };
        break;
      case "temperature":
        if (typeof v !== "boolean") return bad("has a non-boolean temperature");
        caps.temperature = v;
        break;
      case "release_date":
        e.releaseDate = v;
        break;
      case "id":
        e.modelID = v;
        break;
      case "options": {
        const r = legacyModelOverlay(v, npm);
        if (r.why) return bad(`options ${r.why}`);
        Object.assign(e, r.overlay);
        break;
      }
      case "variants": {
        if (!isPlainObject(v)) return bad("variants must be a V1 object keyed by variant ID");
        e.variants = [];
        for (const [id, options] of Object.entries(v)) {
          if (!id || id.includes("#")) return bad(`has an invalid variant ID "${id}"`);
          const r = legacyModelOverlay(options, npm);
          if (r.why) return bad(`variant "${id}" ${r.why}`);
          e.variants.push({ id, ...r.overlay });
        }
        break;
      }
      case "status":
        if (v !== "deprecated") return bad(`has a "${k}" that cannot be preserved natively`);
        e.disabled = true;
        break;
      case "cost": {
        if (!isPlainObject(v) || !Number.isFinite(v.input) || !Number.isFinite(v.output))
          return bad("cost needs numeric input and output prices");
        if (Object.keys(v).some((field) => !["input", "output", "cache_read", "cache_write"].includes(field)))
          return bad("cost includes a tier or field that needs manual conversion");
        e.cost = { input: v.input, output: v.output };
        for (const side of ["read", "write"]) {
          const price = v[`cache_${side}`];
          if (price === undefined) continue;
          if (!Number.isFinite(price)) return bad(`cost.cache_${side} must be a number`);
          e.cost.cache ??= {};
          e.cost.cache[side] = price;
        }
        break;
      }
      case "name":
      case "family":
        if (typeof v !== "string") return bad(`${k} must be a string`);
        e[k] = v;
        break;
      case "headers":
        if (!stringHeaders(v)) return bad("headers must contain strings");
        e.headers = structuredClone(v);
        break;
      case "limit":
        if (!isPlainObject(v) || Object.keys(v).some((field) => !["input", "output", "context"].includes(field)))
          return bad("limit has a shape that needs manual conversion");
        e.limit = structuredClone(v);
        break;
      case "interleaved":
      case "experimental":
      case "provider":
        return bad(`has a legacy "${k}" field that needs manual conversion`);
      default:
        if (NATIVE_MODEL_KEYS.has(k)) return bad(`mixes the native "${k}" field into a legacy entry`);
        // A key in neither schema is already dead config: OpenCode's v1
        // decoder ignores excess properties and its own migration drops them.
        // Carry the provider forward and report the drop instead of leaving
        // the whole entry legacy over a value nothing ever read.
        dropped.push([key, k]);
    }
  }
  // Absence means "inherit from the catalog" on V2. In particular do not
  // impose text-only input on an inherited multimodal model.
  if (Object.keys(caps).length) e.capabilities = caps;
  return { ok: true, model: e };
}
export function legacyToNative(entry, id = "provider") {
  const bad = (why) => ({ ok: false, why });
  if (!isPlainObject(entry)) return bad("entry is not an object");
  if (["azure-cognitive-services", "google-vertex-anthropic"].includes(id))
    return bad("this V1 namespace was consolidated in V2; its models and references need manual migration");
  for (const key of Object.keys(entry))
    if (!["api", "npm", "name", "env", "options", "models"].includes(key)) return bad(`provider field "${key}" needs manual conversion`);
  for (const key of ["api", "npm", "name"])
    if (entry[key] !== undefined && typeof entry[key] !== "string") return bad(`${key} is not a string`);
  if (entry.env !== undefined && !stringList(entry.env)) return bad("env must be a list of variable names");
  if (entry.options !== undefined && !isPlainObject(entry.options)) return bad("options is not an object");
  if (entry.models !== undefined && !isPlainObject(entry.models)) return bad("models is not an object");
  const out = {};
  if (entry.npm) out.package = mapLegacyPackage(entry.npm);
  if (entry.name !== undefined) out.name = entry.name;
  if (entry.env) out.env = [...entry.env];
  const { headers, body, setCacheKey, ...settings } = structuredClone(entry.options || {});
  if (headers !== undefined) {
    if (!stringHeaders(headers)) return bad("options.headers must contain string values");
    out.headers = headers;
  }
  if (body !== undefined) {
    if (!isPlainObject(body)) return bad("options.body must be an object");
    out.body = body;
  }
  if (setCacheKey !== undefined) {
    if (typeof setCacheKey !== "boolean") return bad("options.setCacheKey must be true or false");
    out.compatibility = { supportsPromptCacheKey: setCacheKey };
  }
  for (const field of ["baseURL", "apiKey"])
    if (settings[field] !== undefined && typeof settings[field] !== "string") return bad(`options.${field} must be a string`);
  const settingsIssue = migrationSettingsIssue(settings, true);
  if (settingsIssue) return bad(`options.${settingsIssue}`);
  if (!settings.baseURL && entry.api) settings.baseURL = entry.api;
  if (Object.keys(settings).length) out.settings = settings;
  const dropped = [];
  const models = [];
  for (const [mid, m] of Object.entries(entry.models || {})) {
    const r = convertLegacyModel(mid, m, entry.npm, dropped);
    if (!r.ok) return r;
    models.push([mid, r.model]);
  }
  if (entry.models) out.models = Object.fromEntries(models);
  const errs = validate({ providers: { [id]: out } });
  if (errs.length) return bad(errs.join("; "));
  return { ok: true, entry: out, dropped };
}

function cmdMigrate() {
  const target = flags.target || "opencode";
  if (target !== "opencode")
    die(`migrate works on the opencode config only — --target ${target} is not supported (use --target opencode)`);
  if (!existsSync(CFG)) die(`no OpenCode config at ${disp(CFG)} — nothing to migrate`);
  const cfg = loadCfg();
  const beforeErrs = validate(cfg);
  const staged = [];
  const skipped = [];
  const dropped = [];
  for (const [id, entry] of Object.entries(cfg.provider || {})) {
    if (Object.hasOwn(cfg.providers || {}, id)) { skipped.push([id, `providers.${id} already exists`]); continue; }
    const r = legacyToNative(entry, id);
    if (!r.ok) { skipped.push([id, r.why]); continue; }
    staged.push([id, r.entry]);
    if (r.dropped?.length) dropped.push([id, r.dropped]);
  }
  for (const [id, why] of skipped) console.log(`${id}: skipped — ${why}`);
  for (const [id, list] of dropped) {
    const byKey = new Map();
    for (const [model, key] of list) byKey.set(key, [...(byKey.get(key) || []), model]);
    for (const [key, models] of byKey)
      console.log(`${id}: dropped unknown field "${key}" on ${models.length === 1 ? `model "${models[0]}"` : `models ${models.map((m) => `"${m}"`).join(", ")}`} — OpenCode does not read ${models.length === 1 ? "it" : "them"}`);
  }
  const apply = !!flags.apply && !flags["dry-run"];
  if (!staged.length) { console.log("nothing to migrate"); return; }
  if (!apply) {
    for (const [id, e] of staged)
      console.log(`${id}: would be migrated (${Object.keys(e.models || {}).length} model(s))`);
    console.log(`${staged.length} provider(s) would be migrated — nothing written (re-run with --apply)`);
    return;
  }
  // stage every entry first, then write once: a config where only half the
  // providers moved would be harder to reason about than the legacy one
  const next = structuredClone(cfg);
  next.providers = next.providers || {};
  for (const [id, e] of staged) {
    next.providers[id] = e;
    delete next.provider[id];
  }
  if (!Object.keys(next.provider || {}).length) delete next.provider;
  const newErrs = validate(next).filter((e) => !beforeErrs.includes(e));
  if (newErrs.length)
    die(`the converted config would not validate (nothing written):\n  ${newErrs.join("\n  ")}`);
  // Deleting the legacy entry only after the native one is safely on disk is
  // the whole point: the file on disk is always a config OpenCode can load.
  const before = readFileSync(CFG, "utf8");
  saveCfg(next);
  const back = loadCfg();
  const lost = staged.filter(([id, e]) =>
    JSON.stringify(back.providers?.[id]) !== JSON.stringify(e) || back.provider?.[id] !== undefined);
  const backErrs = validate(back).filter((e) => !beforeErrs.includes(e));
  if (lost.length || backErrs.length) {
    atomicWrite(CFG, before);
    die(`the migrated config did not read back as written — restored ${disp(CFG)} from the previous content`);
  }
  for (const [id, e] of staged)
    console.log(`${id}: migrated (${Object.keys(e.models || {}).length} model(s))`);
  console.log(`migrated ${staged.length} provider(s) in ${disp(CFG)}`);
}

// interactively re-ask ctx for models the server doesn't report
async function cmdSetCtx(pid) {
  if (!process.stdin.isTTY) die("set-ctx needs an interactive terminal");
  const out = numFlag(flags.output, 1) ?? 65536;
  const cfg = loadCfg();
  const { shape, entry: p } = providerShape(cfg, pid);
  if (!p) die(`unknown provider "${pid}" (see provider-sync list)`);
  const base = entryBaseURL(shape, p);
  if (!nonblank(base)) die(`${pid}: no baseURL in config — cannot query the context window`);
  const own = credentialFor(pid, loadAuth(), cfg);
  const key = own.key || flags.key || null;
  const pr = await probeCached(base, key);
  if (pr.kind === "auth")
    die(key ? `${base} rejected the ${own.key ? "stored" : "supplied"} key (HTTP ${pr.status}) — check it, nothing has been written`
      : own.state === "unresolved"
         ? `${base} requires auth — the key in the config is ${own.ref}, which is not set in this environment
export it or pass it for this run: provider-sync set-ctx ${pid} --key K`
         : `${base} needs a key that provider-sync cannot read (OpenCode ${authInDb ? "keeps credentials in its database" : "has none for " + pid})
pass it for this run: provider-sync set-ctx ${pid} --key K`);
  if (pr.kind === "offline") die(`cannot reach ${base}: ${pr.error || "HTTP " + pr.status}`);
  let server;
  try { server = await fetchModels(pr, base, key); } catch (e) { die(e.message); }
  const byId = new Map(server.map((m) => [m.id, m]));
  let changed = 0;
  for (const [mid, m] of Object.entries(p.models || {})) {
    const spec = byId.get(serverModelID(shape, mid, m));
    if (!spec) { console.log(`  ${mid}: not on server — skipped`); continue; }
    if (spec.ctx != null) continue; // server is authoritative, nothing to ask
    const cur = m.limit?.context || 0;
    const best = spec.native || guessCtx(spec.id);
    let ans;
    const prompt = cur && cur === best
      ? `  ${mid}: ctx = ${cur} [Enter=keep / number / 0=omit]: `
      : `  ${mid}: ctx ${cur ? `= ${cur}, ` : ""}best known ${best} [Enter=${best} / number / k=keep${cur ? ` ${cur}` : ""} / 0=omit]: `;
    try { ans = (await ask(prompt)).trim(); }
    catch { die("aborted (no more input) — nothing written"); }
    if (ans === "") {
      if (cur && cur === best) continue;
      m.limit = withContext(m.limit, best, out);
      changed++;
      continue;
    }
    if (ans === "0") { delete m.limit; changed++; }
    else if (ans === "k" || ans === "K") continue;
    else if (/^\d+$/.test(ans)) { m.limit = withContext(m.limit, parseInt(ans), out); changed++; }
    else console.log(`  invalid "${ans}" — kept`);
  }
  if (changed) {
    if (flags["dry-run"]) console.log(`dry-run: ${changed} ctx value(s) would be updated (nothing written)`);
    else { saveCfg(cfg); console.log(`updated ${changed} ctx value(s)`); }
  }
  else console.log("no changes");
}

// ---------- commands ----------
function cmdList() {
  const target = flags.target || "all";
  if (!["all", "opencode", "hermes", "dsh"].includes(target)) die(`bad --target "${target}" (all|opencode|hermes|dsh)`);
  if (flags.profile !== undefined && target !== "all" && target !== "dsh")
    die(`--profile is only for the dsh target — it does nothing for --target ${target}`);
  const haveOc = existsSync(CFG);
  const cfg = haveOc ? loadCfg() : {}; // absent config is not an error here
  const auth = loadAuth();
  const state = readState();
  const hiddenTag = (query) => {
    const n = hiddenCount(state, query);
    return n ? `  ${n} hidden (remove)` : "";
  };
  if (target === "all" || target === "opencode") {
    if (!haveOc) opencodeAbsent("opencode  ");
    else {
      console.log(`opencode  ${disp(CFG)} (providers in this file only)`);
      const ids = providerIds(cfg);
      if (!ids.length) console.log("  (no providers)");
      for (const id of ids) {
        const { shape, entry } = providerShape(cfg, id);
        const n = Object.keys(entry?.models || {}).length;
        // `providers` entries are the 2.x-native shape (provider-sync edits them in place)
        const mark = shape === "native" ? " (2.x)" : "";
        const base = entryBaseURL(shape, entry);
        console.log(`  ${(id + mark).padEnd(20)} ${String(n).padStart(3)} models  ${(base || "-")}  ${credentialLabel(credentialFor(id, auth, cfg))}${hiddenTag({ target: "opencode", provider: id, baseURL: base })}`);
      }
    }
  }
  if (authInDb && (target === "all" || target === "opencode")) console.log(`keys      ${disp(authBackend.dbPath || "opencode database")}  credentials live in OpenCode's database (${authBackend.via}); provider-sync never writes it and never shows a stored value${existsSync(AUTH) ? ", and an auth.json found here was imported at migration and may be stale" : ""}`);
  if (target === "all" || target === "hermes") {
    if (!existsSync(HERMES_CFG)) console.log(`hermes  ${disp(HERMES_CFG)}: not found — skipped`);
    else {
      const text = readFileSync(HERMES_CFG, "utf8");
      const h = hermesDocs(text);
      const multi = h.docs.length > 1;
      const sections = h.docs.map((d) => d.section);
      // the surfaces present are part of the picture: Hermes merges both, and a
      // file carrying both is exactly the state a migration leaves behind
      console.log(`hermes  ${disp(HERMES_CFG)}${sections.length ? ` (${sections.join(", ")})` : ""}`);
      if (!h.docs.length) console.log("  no custom_providers section");
      else {
        for (const d of h.docs) {
          const pad = multi ? "    " : "  ";
          if (multi) console.log(`  ${d.section}:`);
          if (d.error) { console.log(`${pad}note: ${d.error}`); continue; }
          if (!d.entries.length) {
            console.log(`${pad}${d.section} present but no entries parsed${d.unparsed ? ` (${d.unparsed} item(s) in an unexpected layout)` : ""} — skipped`);
            for (const u of d.unparsedEntries || []) console.log(`${pad}note: ${u.note}`);
            continue;
          }
          // partial coverage must be visible: those entries are listed nowhere
          if (d.unparsed) console.log(`${pad}note: ${d.unparsed} item(s) in an unexpected layout — not listed, and provider-sync will not touch them`);
          for (const e of d.entries) {
            const style = e.flow ? (e.modelsOk ? " (flow style, read-only)" : " (flow style, models unreadable)") : "";
            const off = e.enabled === false ? "  disabled" : "";
            console.log(`${pad}${(e.name || e.key || "-").padEnd(20)} ${String(e.models.length).padStart(3)} models  ${e.base_url || "-"}${style}${off}  ${hermesKeySource(e, cfg, auth)}${hiddenTag({ target: "hermes", provider: e.key || e.name, baseURL: e.base_url })}`);
          }
        }
        if (multi) console.log("  note: both surfaces are managed; Hermes merges providers: and custom_providers:");
      }
    }
  }
  if (target === "all" || target === "dsh") {
    if (!existsSync(DSH_HOME)) console.log(`dsh       ${disp(DSH_HOME)}: not found — skipped`);
    else {
      const st = dshState();
      if (st.kind === "empty") console.log(`dsh       ${disp(DSH_HOME)}: no profile and no settings.yaml — nothing configured`);
      else {
        const label = st.kind === "legacy" ? `${disp(st.file)} (pre-0.2 document)` : `${disp(st.file)} (profile ${st.profile})`;
        console.log(`dsh       ${label}`);
        if (st.error) console.log(`  note: ${st.error}`);
        else {
          const ids = Object.keys(st.providers || {});
          if (!ids.length) console.log("  (no providers)");
          for (const id of ids) {
            const p = st.providers[id] && typeof st.providers[id] === "object" ? st.providers[id] : {};
            const n = Array.isArray(p.models) ? p.models.length : 0;
            console.log(`  ${id.padEnd(20)} ${String(n).padStart(3)} models  ${p.baseURL || "-"}  ${dshKeyLabel(p, id)}${hiddenTag({ target: "dsh", provider: id, baseURL: p.baseURL })}`);
          }
        }
        for (const nt of dshNotes(st)) console.log(`  note: ${nt}`);
      }
    }
  }
}

function addCredentials(id, base, cfg, auth, { target, useHermes, useDsh }) {
  const keyEnv = flags["key-env"];
  if (flags.key) return { probeKey: derefKey(flags.key) };
  if (keyEnv && process.env[keyEnv]) return { probeKey: process.env[keyEnv] };
  const endpoint = normUrl(base);
  const matches = (url) => nonblank(url) && normUrl(url) === endpoint;
  const oc = providerShape(cfg, id);
  // auth.json is keyed by id only. An existing config URL binds that key to
  // its server; without a matching URL there is no key to borrow.
  let ocRaw = null;
  const ocKeys = [];
  // Accounts on the same server can see different catalogs. The explicitly
  // named route owns the lookup; consult URL aliases only if it doesn't match.
  const ids = matches(entryBaseURL(oc.shape, oc.entry)) ? [id] : providerIds(cfg);
  for (const pid of ids) {
    const { shape, entry } = providerShape(cfg, pid);
    if (!matches(entryBaseURL(shape, entry))) continue;
    const raw = configApiKey(cfg, pid);
    if (raw && raw !== "dummy") ocRaw ||= raw;
    ocKeys.push(derefKey(raw), derefKey(auth[pid]?.key));
  }

  let hEntries = [];
  if (useHermes && existsSync(HERMES_CFG)) {
    try { hEntries = hermesDocs(readFileSync(HERMES_CFG, "utf8")).entries.filter((e) => e.enabled !== false && matches(e.base_url)); }
    catch { /* an unreadable target is reported by hermesUpsert */ }
  }
  // OpenCode fallbacks are already handled above with endpoint matching.
  const hKeys = hEntries.map((e) => hermesKey(e, {}, {}).key);
  const hermesKeyed = hEntries.some((e) => !e.flow && (e.key_env || (e.api_key && e.api_key !== "dummy")));

  let routes = {};
  if (useDsh && existsSync(DSH_HOME)) {
    try {
      const st = dshState();
      if (!st.error && !dshHomeOverride()) routes = dshProvidersOf(st);
    } catch { /* an unreadable target is reported by dshUpsert */ }
  }
  const routeId = dshRouteAt(routes, id, base);
  const dshKey = routeId ? dshKeyOf(routes[routeId], routeId) : {};

  const requested = keyEnv && ((useHermes && hermesEnv()[keyEnv]) || (useDsh && dshResolveRef(keyEnv).key));
  const candidates = target === "dsh" ? [dshKey.key, ...ocKeys] : target === "hermes" ? [...hKeys, ...ocKeys]
    : [...ocKeys, ...hKeys, dshKey.key];
  const probeKey = requested || candidates.find((k) => nonblank(k) && k !== "dummy") || candidates.find(nonblank) || null;
  return { probeKey, ocRaw, hermesKeyed, dshKeyed: !!dshKey.ref };
}

// --key replaces the provider API key only. Other request credentials and
// custom headers would continue to be sent by OpenCode after an endpoint move.
function customRequestAuth(entry) {
  if (entry?.env?.length) return "a credential env list";
  const models = Object.values(entry?.models || {});
  const variants = models.flatMap((m) => Object.values(m?.variants || {}));
  for (const scope of [entry, ...models, ...variants]) {
    if ([scope?.headers, scope?.options?.headers, scope?.settings?.headers].some((h) => h && Object.keys(h).length))
      return "custom request headers";
    if (scope !== entry && (scope?.apiKey || scope?.options?.apiKey || scope?.settings?.apiKey))
      return "a model or variant API key";
  }
  return null;
}

async function cmdAdd(id, url) {
  let base = v1Of(url);
  const a = loadAuth();
  // validate before anything is probed or stored: a bad name would become an
  // {env:...} reference nothing can resolve
  const keyEnv = flags["key-env"];
  if (keyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv))
    die(`--key-env needs an environment variable name, got "${keyEnv}"`);
  // add writes one default model; remove/restore accept repeats. A repeated
  // flag used to reach Hermes as an array and land as `default_model: m1,m2`.
  if (Array.isArray(flags.model))
    die("--model names one model for add; repeated --model is for remove/restore");
  // a note raised while probing (an Anthropic-compatible endpoint), reported
  // with the rest once the write path is known
  const notes0 = [];
  // --username/--password are one Unsloth UI login: half a pair cannot log in,
  // so it is refused up front instead of being dropped without a word
  if (!!flags.username !== !!flags.password)
    die("--username and --password must be given together (Unsloth UI login)");
  // validate numeric flags before anything is probed or stored
  const out = numFlag(flags.output, 1) ?? 65536;
  const ctxFlag = numFlag(flags.ctx);
  const target = flags.target || "all";
  if (!["all", "opencode", "hermes", "dsh"].includes(target)) die(`bad --target "${target}" (all|opencode|hermes|dsh)`);
  if (flags["no-hermes"] && (target === "hermes" || target === "dsh"))
    die(`--no-hermes conflicts with --target ${target} — pick one`);
  if (flags.profile !== undefined && target !== "all" && target !== "dsh")
    die(`--profile is only for the dsh target — it does nothing for --target ${target}`);
  const useHermes = !flags["no-hermes"] && (target === "all" || target === "hermes");
  const useDsh = !flags["no-hermes"] && (target === "all" || target === "dsh");
  const storedCfg = existsSync(CFG) ? loadCfg() : null;
  const credentialsFor = (url) => addCredentials(id, url, storedCfg, a, { target, useHermes, useDsh });
  let creds = credentialsFor(base);
  let probeKey = creds.probeKey;
  // This is the only value authorized to replace an existing target key.
  // In particular, a private store or a resolved env value is probe-only.
  let keyValue = keyEnv ? `{env:${keyEnv}}` : flags.key || null;
  let pr = await probeCached(url, probeKey);
  base = pr.base || base;
  // an Anthropic-compatible endpoint answers neither the OpenAI listing (it
  // wants x-api-key and a version header) nor a bearer probe — it refuses both —
  // and dsh can serve it, so try the protocol dsh would name for it before
  // reporting the server unreachable or its key rejected
  let dshApi = "openai-completions";
  // `all` is the default intent and includes dsh, so it must probe the dsh-only
  // protocols just like an explicit --target dsh (only --no-hermes or an
  // OpenCode/Hermes-only target skips dsh)
  if ((pr.kind === "offline" || pr.kind === "auth") && useDsh) {
    const alt = await probeDshCached(base, "anthropic-messages", probeKey);
    if (alt.incomplete) die(`incomplete Anthropic model listing: ${alt.error || alt.kind}`);
    if (alt.kind === "auth") pr = alt;
    if (alt.kind === "anthropic") {
      pr = alt;
      dshApi = "anthropic-messages";
      notes0.push("the server answers the Anthropic Messages listing — the dsh route gets api: anthropic-messages");
    }
  }
  // and last, Gemini: its listing has its own path (/v1beta/models), auth header
  // and model naming. A route registered with the OpenAI protocol would 404 on
  // every listing, so the protocol is part of the registration.
  if ((pr.kind === "offline" || pr.kind === "auth") && useDsh) {
    for (const cand of geminiCandidates(url)) {
      const candidateCreds = normUrl(cand) === normUrl(base) ? creds : credentialsFor(cand);
      const alt = await probeDshCached(cand, "google-generative-ai", candidateCreds.probeKey);
      if (alt.incomplete) die(`incomplete Gemini model listing: ${alt.error || alt.kind}`);
      if (alt.kind !== "gemini" && !(alt.kind === "auth" && (pr.kind !== "auth" || candidateCreds.probeKey))) continue;
      pr = alt;
      creds = candidateCreds;
      probeKey = creds.probeKey;
      base = cand;
      if (alt.kind === "auth") continue;
      dshApi = "google-generative-ai";
      notes0.push("the server answers the Gemini listing — the dsh route gets api: google-generative-ai");
      break;
    }
  }
  if (pr.kind === "offline") die(`cannot reach ${base}: ${pr.error || "HTTP " + pr.status}`);
  if (pr.kind === "auth")
    die(probeKey ? `${base} rejected the supplied key (HTTP 401) — check the server's api key, nothing was written`
        : keyEnv ? `${base} requires auth — --key-env ${keyEnv} is not set in this environment; export it or pass --key K`
        : envRef(creds.ocRaw) ? `${base} requires auth — the stored key is ${creds.ocRaw}, which is not set in this environment; export it or pass --key K`
        : `${base} requires auth — pass --key K (or --username U --password P for Unsloth UI)`);
  let runKey = probeKey; // credential used for this run's requests
  // the pair is never a silent no-op: when it cannot be used, the report says why
  const loginGiven = !!flags.username && !!flags.password; // both, or neither (checked above)
  const loginSkip = loginGiven && pr.kind !== "unsloth"
    ? `--username/--password not used — the server was detected as ${pr.kind}, not Unsloth UI, so no login was attempted`
    : loginGiven && runKey ? "--username/--password not used — an API key is already available" : null;
  const useLogin = loginGiven && pr.kind === "unsloth" && !runKey;
  if (useLogin) {
    const r = await req(pr.root + "/api/auth/login", { method: "POST", body: { username: flags.username, password: flags.password } });
    const tok = r.json?.access_token;
    if (r.status < 200 || r.status >= 300 || !nonblank(tok)) die(`Unsloth login failed: HTTP ${r.status}`);
    runKey = tok; // a login token can read /v1/models without creating anything
    if (flags["dry-run"]) console.log("note: dry-run — using a temporary login token, no API key created");
  }
  let server;
  try { server = await fetchModels(pr, base, runKey); } catch (e) { die(e.message); }
  if (!server.length) die("server returned 0 models");
  const notes = [];
  notes.push(...notes0);
  if (loginSkip) notes.push(loginSkip);
  const mode = flags["dry-run"] ? "report" : "write";
  // a harness is written only if it is installed on this machine; --target
  // opencode is the explicit way to create an OpenCode config where there is none
  const haveOcFile = existsSync(CFG);
  // An OpenCode install with no config file is still installed: 2.x runs on
  // the models built into the binary and writes none until a provider is
  // added. `sync`/`list` report that as "no config file"; `add` is the explicit
  // request to put a provider there, so it creates the file. Only a machine
  // with no OpenCode traces at all is skipped.
  const ocHere = haveOcFile || opencodeInstalled();
  const dshOnly = pr.kind === "gemini" || pr.kind === "anthropic";
  const wantOc = !dshOnly && (target === "all" || target === "opencode") && (ocHere || target === "opencode");
  const wantH = !dshOnly && useHermes && existsSync(HERMES_CFG);
  const wantD = useDsh && (target === "dsh" || existsSync(DSH_HOME));
  // why a target was skipped: "not chosen" and "not installed" are different problems
  const ocWhy = dshOnly ? `the endpoint speaks ${dshApi}, which OpenCode's openai-compatible entry cannot serve`
    : target === "opencode" || target === "all" ? (ocHere ? "" : "opencode is not installed here")
    : `not selected (--target ${target})`;
  const hWhy = dshOnly ? `hermes cannot serve a ${dshApi} endpoint (OpenAI-compatible only)`
    : flags["no-hermes"] ? "disabled with --no-hermes"
    : target === "opencode" || target === "dsh" ? `not selected (--target ${target})`
    : wantH ? "" : "hermes is not installed here";
  const dWhy = flags["no-hermes"] ? "disabled with --no-hermes"
    : target === "opencode" || target === "hermes" ? `not selected (--target ${target})`
    : wantD ? "" : "dsh is not installed here";
  const oc = providerShape(storedCfg, id);
  if (wantOc && normUrl(entryBaseURL(oc.shape, oc.entry)) !== normUrl(base)) {
    const inherited = customRequestAuth(oc.entry);
    if (inherited)
      die(`OpenCode provider "${id}" has ${inherited} that --key cannot replace — choose another id for the new URL`);
    if (!keyValue && !useLogin && (Object.hasOwn(a, id) || opencodeAccountIds().has(id) || (oc.entry && credentialFor(id, a, storedCfg).state !== "absent")))
      die(`OpenCode provider "${id}" has a credential for a different URL or no bound endpoint — choose another id or supply --key or --key-env for this server`);
  }
  if (useLogin && !keyValue && !flags["dry-run"]) {
    const k = await req(pr.root + "/api/auth/api-keys", { method: "POST", key: runKey, body: { name: id } });
    keyValue = k.json?.api_key || k.json?.key;
    if (k.status < 200 || k.status >= 300 || !nonblank(keyValue)) die(`failed to create Unsloth API key: HTTP ${k.status}`);
    console.log(`created persistent Unsloth API key for ${id}`);
  }
  const fresh = wantOc && !existsSync(CFG);
  const cfg = wantOc ? loadCfgOrEmpty() : { provider: {} };
  // the provider is updated in the shape its entry already uses; a new one
  // follows the file's dialect (see providerShape)
  const { shape, entry } = providerShape(cfg, id);
  const oldProv = entry || {};
  if (cfg.providers?.[id] && cfg.provider?.[id])
    notes.push(`${id} exists in both "provider" and "providers" — OpenCode 2.x uses providers.${id}; updating that entry`);
  // tombstoned models never reach a harness, and a target's own exclusions do
  // not leak into another target's catalog
  const state = readState();
  const modelsFor = (target) => filterServerModels(server, state, { target, provider: id, baseURL: base });
  const visibleOc = modelsFor("opencode");
  const visibleH = modelsFor("hermes");
  const visibleD = modelsFor("dsh");
  if (visibleOc.hidden.length) notes.push(`${visibleOc.hidden.length} model(s) hidden by provider-sync remove`);
  if (visibleH.hidden.length) notes.push(`hermes: ${visibleH.hidden.length} model(s) hidden by provider-sync remove`);
  if (visibleD.hidden.length) notes.push(`dsh: ${visibleD.hidden.length} model(s) hidden by provider-sync remove`);
  const ctxMap = await resolveCtxs(visibleOc.server, { ctxFlag, mode, notes, existing: oldProv.models || {}, shape });
  const res = reconcile(oldProv.models || {}, visibleOc.server, { out, ctxMap, notes, shape });
  // --key stores a literal secret; --key-env stores a {env:VAR} reference so the
  // secret stays out of a file that people commit
  const keyWhere = keyValue ? configApiKeyPaths(cfg, id) : [];
  const { entry: prov } = upsertOpencodeProvider(
    cfg,
    { id, name: flags.name || oldProv.name || id, base, models: res.models, key: keyValue },
  );
  console.log(`${id} (${pr.kind}, ${base}): ${Object.keys(prov.models).length} models`);
  for (const a of res.added) console.log(`  + ${a}`);
  for (const a of res.removed) console.log(`  - ${a} (no longer on server)`);
  for (const [m, o, n] of res.ctx) console.log(`  ~ ctx ${m}: ${o} -> ${n}`);
  for (const [m, o, n] of res.mods) console.log(`  ~ modalities ${m}: [${o}] -> [${n}]`);
  for (const [m, o, n] of res.dates) console.log(`  ~ release date ${m}: ${o ?? "missing"} -> ${n}`);
  if (!res.added.length && !res.removed.length && !res.ctx.length && !res.mods.length && !res.dates.length) console.log("  up to date");
  for (const nt of notes) console.log("  note: " + nt);

  const hmodels = visibleH.server.filter((m) => !m.skip).map((m) => ({ id: m.id, ctx: m.ctx ?? null, input: m.input ?? null }));
  const dmodels = visibleD.server.filter((m) => !m.skip).map((m) => ({ id: m.id, ctx: m.ctx ?? null, input: m.input ?? null }));
  // the raw value matters here: {env:VAR} stays a reference, which hermesUpsert
  // turns into key_env instead of copying OpenCode's syntax
  const hkey = keyValue || (creds.hermesKeyed ? null : creds.ocRaw);
  const hmodel = flags.model || hmodels[0]?.id || null;
  const hargs = { name: prov.name, base, key: hkey, replaceKey: !!keyValue, keyName: hermesProviderKey(id), model: hmodel, models: hmodels };
  // dsh has its own credential store; the same raw key value is passed so an
  // {env:VAR} reference stays a reference (apiKeyEnv) instead of becoming a
  // literal secret in .credentials.yaml
  const dkey = keyValue || (creds.dshKeyed ? null : creds.ocRaw);
  const dargs = {
    id, name: prov.name, base, api: dshApi, keyRaw: dkey, keyFlag: keyValue, keyEnvFlag: envRef(keyValue), models: dmodels, create: wantD,
  };
  const nModels = Object.keys(prov.models).length;
  // every target is reported afterwards: what was written and what was skipped, and why
  const ocLine = (verb) => wantOc
    ? `provider "${id}" (${nModels} models${fresh ? ", new config file" : ""}${verb ? ", " + verb : ""})`
    : `skipped — ${ocWhy}`;
  const keysLine = (verb) => {
    if (!wantOc) return `skipped — ${ocWhy}`;
    if (!keyValue) return "no change (no --key)";
    return `api key for "${id}" in ${disp(CFG)} ${keyWhere.join(" + ")}${verb ? ", " + verb : ""}`;
  };
  const hermesLine = (r, verb) => {
    if (!wantH) return `skipped — ${hWhy}`;
    if (["absent", "no-section", "unparsed", "layout", "flow", "disabled", "error"].includes(r.status)) return `skipped — ${r.why}`;
    // name the section that was actually edited, not a fixed one
    const section = r.form === "dict" ? "providers" : "custom_providers";
    return `${section} "${r.name}" ${verb}${r.status} (${r.n} models, model: ${hmodel || "-"})`;
  };
  const dshSkip = (r) => !wantD || !r || ["absent", "empty", "refused", "overridden", "error"].includes(r.status);
  const dshLine = (r, verb) => {
    if (!wantD) return `skipped — ${dWhy}`;
    if (dshSkip(r)) return `skipped — ${r.why}`;
    const key = r.ref ? `, key ref ${r.ref}` : ", key kept as dsh stored it";
    return `provider "${r.pid}" ${verb}${r.status} (${r.n} models${key})`;
  };
  const dshKeysLine = (r, dry) => {
    if (!wantD) return `skipped — ${dWhy}`;
    if (dshSkip(r)) return "skipped — dsh was not written";
    if (!r.store) return "no change (no key to store)";
    const what = r.store === "dummy" ? `set to "dummy" (no key provided for this route)` : "stored";
    return `key "${r.ref}" ${dry ? "would be " + what : what}`;
  };
  const dryRun = !!flags["dry-run"];
  if (wantOc && !dryRun) {
    saveCfg(cfg);
    if (fresh) console.log(`created ${CFG}`);
    console.log(`OK — ${nModels} models in ${id}`);
    if (keyValue) {
      // read the file back: a key we cannot see in the file is a key OpenCode
      // cannot use, and claiming success would be a lie
      const back = configApiKey(loadCfg(), id);
      if (back !== keyValue) {
        console.log(`ERROR: the key did not land in ${disp(CFG)} — provider-sync cannot claim it is stored`);
        process.exitCode = 1;
      } else if (authInDb)
        console.log(`note: stored in the config instead of ${disp(authBackend.dbPath || "the database")}: OpenCode 2.x keeps its own credentials in that database and this build cannot write it without an interactive login`);
    }
  }
  let hres = { status: "off", why: hWhy };
  if (wantH)
    try { hres = hermesUpsert({ ...hargs, dryRun }); }
    catch (e) { hres = { status: "error", why: `cannot write ${disp(HERMES_CFG)}: ${e.message}` }; }
  let dres = { status: "off", why: dWhy };
  if (wantD) {
    try { dres = dshUpsert({ ...dargs, dryRun }); }
    catch (e) { dres = { status: "error", why: e.message }; }
  }
  if (dres.note) console.log("  note: " + dres.note);
  console.log(dryRun ? "dry-run: nothing written. Would write:" : "written:");
  console.log(`  opencode  ${disp(CFG)}  ${ocLine(dryRun ? "would be written" : "")}`);
  console.log(`  keys      ${disp(CFG)}  ${keysLine(dryRun ? "would be written" : "")}`);
  console.log(`  hermes    ${disp(HERMES_CFG)}  ${hermesLine(hres, dryRun ? "would be " : "")}`);
  console.log(`  dsh       ${disp(dres.file || DSH_HOME)}  ${dshLine(dres, dryRun ? "would be " : "")}`);
  console.log(`  dsh-keys  ${disp(DSH_STORE)}  ${dshKeysLine(dres, dryRun)}`);
  const refusal = target === "dsh" && wantD ? dres.why : target === "hermes" && wantH ? hres.why : null;
  if (refusal) {
    console.error(`error: ${target} add refused — ${refusal}`);
    process.exitCode = 1;
  }
}

// ---------- remove / restore ----------
const asList = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

// every base URL OpenCode has for this provider, from both config shapes; used
// to recognize the same server in Hermes when its entry carries another name
function opencodeBases(cfg, id) {
  const out = new Set();
  if (!cfg) return out;
  for (const [key, shape] of [["provider", "legacy"], ["providers", "native"]]) {
    const e = cfg[key]?.[id];
    const b = e && typeof e === "object" ? entryBaseURL(shape, e) : null;
    if (b) out.add(b);
  }
  return out;
}

// Prefer a route explicitly named by the user. On another harness the same
// endpoint can have a different name; do not guess between several matches.
function removalIds(target, catalog, id, wanted, force) {
  if (catalog.has(id)) return [id];
  const found = [];
  for (const [name, bases] of catalog)
    if ([...bases].some((base) => wanted.has(normUrl(base)))) found.push(name);
  if (found.length > 1 && !force)
    die(`several ${target} routes match the endpoint (${found.join(", ")}) — name the route with --target ${target} or pass --force`);
  return found;
}

// Hermes entries for a removal: match the id/key/name, then follow those
// matches to every entry pointing at the same server, because Hermes reads both
// surfaces and a removal must not leave a second copy behind under another name.
// A pure base-URL match with several hits is ambiguous and needs --force.
function hermesMatches(h, id, bases) {
  const direct = h.entries.filter((e) => e.key === id || e.name === id);
  const wanted = new Set([...bases].map(normUrl));
  if (!direct.length) {
    const byBase = h.entries.filter((e) => e.base_url && wanted.has(normUrl(e.base_url)));
    return { entries: byBase, byBase: true, baseMatches: byBase };
  }
  // follow a direct match to the *other* surface: entries on the same surface
  // may legitimately be separate providers sharing one endpoint, but Hermes
  // merges the two surfaces, so the same server under another name there is the
  // same provider and would otherwise survive the removal.
  const directSections = new Set(direct.map((e) => e.section));
  const directBases = new Set(direct.map((e) => normUrl(e.base_url)).filter(Boolean));
  const byBase = h.entries.filter((e) =>
    !direct.includes(e) &&
    !directSections.has(e.section) &&
    e.base_url &&
    (directBases.has(normUrl(e.base_url)) || wanted.has(normUrl(e.base_url))));
  return { entries: [...direct, ...byBase], byBase: false, baseMatches: byBase };
}

// references that would dangle if this id (provider removal) or these model
// ids (model removal) disappeared. Removing them without --force is refused.
function danglingRefs({ cfg, hermesText, hMatches, ocIds, ocModelRefs, models }) {
  const refs = [];
  if (cfg) {
    for (const key of ["model", "small_model"]) {
      const v = cfg[key];
      if (typeof v !== "string") continue;
      if (models.length ? ocModelRefs.has(v) : ocIds.some((id) => v.startsWith(id + "/")))
        refs.push(`opencode ${key} = ${v}`);
    }
  }
  if (hermesText && hMatches.entries.length) {
    const t = hermesRoutingRefs(hermesText);
    const names = new Set(hMatches.entries.flatMap((e) => [e.key, e.name]).filter(Boolean));
    for (const row of t.fallbacks)
      if (names.has(row.provider) && (!models.length || models.includes(row.model)))
        refs.push(`hermes ${row.path} contains ${row.provider}${row.model ? "/" + row.model : ""}`);
    if (!models.length) {
      if (names.has(t.provider)) refs.push(`hermes model.provider = ${t.provider}`);
    } else {
      if ((!t.provider || names.has(t.provider)) && t.defaultModel && models.includes(t.defaultModel))
        refs.push(`hermes model.default = ${t.defaultModel}`);
      for (const e of hMatches.entries)
        if (e.model && models.includes(e.model))
          refs.push(`hermes ${e.section}/${e.name} default_model = ${e.model}`);
    }
  }
  return refs;
}

// Use the actual ids removed from this patch, not a CLI alias. A batch sees
// all surviving routes at once, irrespective of entry order or --dry-run.
export function dshPurgeArgs({ id, dPlan, entries = [[id, dPlan.entry]] }) {
  const refs = new Set(), records = new Set();
  const users = dshCredentialUsers(dPlan.file, dPlan.providers);
  for (const [pid, entry] of entries) {
    try {
      const ref = dshRouteRef(entry);
      if (ref) refs.add(ref);
    } catch { users.errors.push(disp(dPlan.file)); }
    const record = dshRecordKey(pid);
    if (record) records.add(record);
  }
  return { refs, records, keepRefs: users.refs, keepRecords: users.records, errors: users.errors };
}

function cmdRemove(id) {
  const models = asList(flags.model);
  const target = flags.target || "all";
  if (!["all", "opencode", "hermes", "dsh"].includes(target)) die(`bad --target "${target}" (all|opencode|hermes|dsh)`);
  if (flags.profile !== undefined && target !== "all" && target !== "dsh")
    die(`--profile is only for the dsh target — it does nothing for --target ${target}`);
  if (models.length && flags["keep-exclusions"])
    die("--keep-exclusions applies to provider removal, not --model");
  if (models.length && flags["purge-credentials"])
    die("--purge-credentials removes a provider's stored key — it does not apply to --model");
  if (flags["purge-credentials"] && target !== "all" && target !== "dsh")
    die("--purge-credentials is for the dsh target — OpenCode's own stores are read-only for provider-sync");
  const apply = !!flags.apply && !flags["dry-run"];
  if (flags.apply && flags["dry-run"]) console.error("note: --dry-run — ignoring --apply, nothing will be written");
  const force = !!flags.force;

  const haveOc = (target === "all" || target === "opencode") && existsSync(CFG);
  const haveH = (target === "all" || target === "hermes") && existsSync(HERMES_CFG);
  const haveD = (target === "all" || target === "dsh") && existsSync(DSH_HOME);
  if ((target === "all" || target === "opencode") && !existsSync(CFG)) opencodeAbsent("opencode  ");
  if ((target === "all" || target === "hermes") && !existsSync(HERMES_CFG)) console.log(`hermes    ${disp(HERMES_CFG)}: not found — skipped`);
  if ((target === "all" || target === "dsh") && !existsSync(DSH_HOME)) console.log(`dsh       ${disp(DSH_HOME)}: not found — skipped`);

  const cfg = haveOc ? loadCfg() : null;
  const hermesText = haveH ? readFileSync(HERMES_CFG, "utf8") : null;
  const h = hermesText ? hermesDocs(hermesText) : null;
  const dsh = haveD ? dshState() : null;
  const dNote = dsh?.kind === "empty" ? dsh.note || "no profile and no settings.yaml"
    : dsh?.error || (haveD && dshHomeOverride()?.why) || null;
  const dProviders = dsh && !dNote ? dshProvidersOf(dsh) : {};
  const ocRoutes = new Map(providerIds(cfg).map((pid) => [pid, opencodeBases(cfg, pid)]));
  const dRoutes = new Map(Object.entries(dProviders).map(([pid, p]) => [pid, p?.baseURL ? [p.baseURL] : []]));
  // Resolve the identity across selected harnesses before staging anything.
  const bases = new Set([...(ocRoutes.get(id) || []), ...(dRoutes.get(id) || [])]);
  if (/^https?:\/\//i.test(id)) bases.add(id);
  const hm = h ? hermesMatches(h, id, bases) : { entries: [], byBase: false };
  // a `providers:` entry the parser could not read is not silently absent: the
  // user asked to remove this id, and pretending it does not exist would be a
  // false success. It stays untouched and is reported (exit non-zero).
  const badHermes = h ? h.docs.flatMap((d) =>
    d.error ? [{ key: id, note: d.error }] : d.unparsedEntries.filter((u) => u.key === id)) : [];
  const flowModelEntries = models.length ? hm.entries.filter((e) => e.flow) : [];
  const hFlowBlocked = flowModelEntries.length > 0;
  if (hm.byBase && hm.entries.length > 1 && !force)
    die(`${id} is not a Hermes entry name, and ${hm.entries.length} Hermes entries point at ${[...bases].join(", ")} — name the provider or pass --force`);
  if (!hm.byBase && !force && new Set(hm.entries.map((e) => e.section)).size < hm.entries.length)
    die(`several Hermes entries in one surface match "${id}" — name a unique route or pass --force`);
  for (const e of hm.entries) if (e.base_url) bases.add(e.base_url);
  const wanted = new Set([...bases].map(normUrl));
  const ocIds = removalIds("opencode", ocRoutes, id, wanted, force);
  const dIds = removalIds("dsh", dRoutes, id, wanted, force);
  for (const pid of ocIds) for (const base of ocRoutes.get(pid)) bases.add(base);
  if (new Set([...bases].map(normUrl)).size > 1 && !force)
    die(`${id} matches different server URLs — choose a single --target or pass --force`);
  // ---- stage OpenCode ----
  let ocChanged = 0;
  const ocModelRefs = new Set(ocIds.flatMap((pid) => models.map((m) => `${pid}/${m}`)));
  if (haveOc) {
    for (const key of ["provider", "providers"]) for (const pid of ocIds) {
      const entry = cfg[key]?.[pid];
      if (!entry || typeof entry !== "object") continue;
      if (models.length) {
        for (const [name, model] of Object.entries(entry.models || {})) {
          const upstream = serverModelID(key === "providers" ? "native" : "legacy", name, model);
          if (!models.includes(name) && !models.includes(upstream)) continue;
          ocModelRefs.add(`${pid}/${name}`);
          delete entry.models[name];
          ocChanged++;
        }
      } else {
        delete cfg[key][pid];
        ocChanged++;
      }
    }
    if (!models.length && Array.isArray(cfg.disabled_providers)) {
      const before = cfg.disabled_providers.length;
      cfg.disabled_providers = cfg.disabled_providers.filter((x) => x !== id && !ocIds.includes(x));
      ocChanged += before - cfg.disabled_providers.length;
    }
  }

  const refs = danglingRefs({ cfg, hermesText, hMatches: hm, ocIds, ocModelRefs, models });
  if (refs.length && !force)
    die(`${refs.join("; ")} would dangle — re-run with --force to remove anyway, or point it at another provider first`);
  if (refs.length) console.error(`note: removing ${id} anyway — ${refs.join("; ")} will point at a missing provider`);

  // ---- stage Hermes (both surfaces, bottom-up) ----
  let hChanged = 0, hRemovedEntries = 0;
  let hLines = null;
  if (haveH && hm.entries.length && !hFlowBlocked) {
    hLines = h.lines.slice();
    if (models.length) {
      for (const e of [...hm.entries].sort((a, b) => b.idx - a.idx)) {
        const kept = e.models.filter((m) => !models.includes(m.id));
        if (kept.length === e.models.length) continue;
        hChanged += e.models.length - kept.length;
        hermesSetModels(hLines, e, kept);
      }
    } else {
      const ranges = hm.entries.map((e) => [e.idx, e.end]).sort((a, b) => b[0] - a[0]);
      for (const [a, b] of ranges) hLines.splice(a, b - a);
      hRemovedEntries = ranges.length;
      hChanged = ranges.length;
      // a section with no entries left becomes the empty literal, not YAML null
      const removed = new Set(hm.entries);
      for (const d of h.docs) {
        // an inline `[]`/`{}` is only valid when nothing indented follows it.
        // Unparsed items are still body lines: collapsing the header would
        // leave them dangling under an inline empty scalar (invalid YAML).
        if (d.unparsed) continue;
        if (!d.entries.length || !d.entries.every((e) => removed.has(e))) continue;
        const hi = hLines.findIndex((l) => l.startsWith(d.section + ":"));
        if (hi >= 0) hLines[hi] = replaceFieldValue(hLines[hi], d.form === "dict" ? "{}" : "[]");
      }
    }
  }

  // ---- stage dsh ----
  // dsh routes may carry their catalog as a `models` list; with modelOverrides
  // and no list there is nothing provider-sync can delete, so the tombstone is
  // the only thing recorded.
  let dChanged = 0, dRemoved = 0;
  const dPlan = { st: dsh, providers: dProviders, file: dsh?.file };
  const dEntries = dIds.map((pid) => [pid, dProviders[pid]]);
  for (const [pid, p] of dEntries) {
    if (models.length) {
      if (!Array.isArray(p.models)) continue;
      const kept = p.models.filter((m) => !models.includes(m?.id));
      dChanged += p.models.length - kept.length;
      dProviders[pid] = { ...p, models: kept };
    } else {
      delete dProviders[pid];
      dRemoved++;
      dChanged++;
    }
  }

  // ---- purge plan (reported by dry-run, executed after the config writes) ----
  const purgeArgs = dRemoved && flags["purge-credentials"] ? dshPurgeArgs({ entries: dEntries, dPlan }) : null;

  // ---- report the plan ----
  const ocUnit = models.length ? `${ocChanged} model(s)` : `${ocChanged} entr${ocChanged === 1 ? "y" : "ies"}`;
  const hUnit = models.length ? `${hChanged} model(s)` : `${hChanged} entr${hChanged === 1 ? "y" : "ies"}`;
  const dUnit = models.length ? `${dChanged} model(s)` : `${dChanged} entr${dChanged === 1 ? "y" : "ies"}`;
  console.log(`remove ${id}${models.length ? ` --model ${models.join(", ")}` : ""}:`);
  console.log(`  opencode  ${disp(CFG)}  ${ocChanged ? `${ocUnit} would be removed` : "nothing to remove"}`);
  console.log(`  hermes    ${disp(HERMES_CFG)}  ${hChanged ? `${hUnit} would be removed` : hFlowBlocked ? `entry ${flowModelEntries.map((e) => `"${e.name}"`).join(", ")} skipped — a flow-style entry (one line in braces) cannot have its models rewritten` : badHermes.length ? `entry ${badHermes.map((u) => `"${u.key}"`).join(", ")} skipped — ${badHermes[0].note}` : "nothing to remove"}`);
  console.log(`  dsh       ${disp(DSH_HOME)}  ${dChanged ? `${dUnit} would be removed` : dNote ? `nothing to remove (${dNote})` : "nothing to remove"}`);
  if (badHermes.length) {
    if (hChanged || hFlowBlocked) console.log(`  hermes    skipped — ${badHermes[0].note}`);
    process.exitCode = 1;
  }
  if (!apply) {
    if (purgeArgs) {
      try {
        const plan = dshStorePurge({ ...purgeArgs, dryRun: true });
        if (plan.removed.length) console.log(`  dsh-keys  would remove ${plan.removed.join(", ")} from ${disp(DSH_STORE)}`);
        for (const r of plan.kept) console.log(`  dsh-keys  ${r} ${plan.uninspected ? "may be in use" : "still used by another route"} — kept`);
        if (!plan.removed.length && !plan.kept.length) console.log("  dsh-keys  nothing to purge");
      } catch (e) {
        console.log(`  dsh-keys  cannot plan the purge — ${e.message}`);
      }
    }
    console.log("nothing written — re-run with --apply to write");
    return;
  }

  // ---- write, with rollback of every file if a later write fails ----
  const originals = new Map();
  const remember = (f) => { if (!originals.has(f)) originals.set(f, snapshotFile(f)); };
  const targets = [];
  const targetRoutes = (target, routes) => {
    if (routes.length) {
      for (const [provider, base] of routes) targets.push({ target, provider, base });
    } else {
      // Even if this target has not imported the provider yet, mesh must
      // honour the same exclusion when it is first added here.
      for (const base of bases.size ? bases : [null]) targets.push({ target, provider: id, base });
    }
  };
  if (haveOc) targetRoutes("opencode", ocIds.flatMap((pid) => {
    const urls = ocRoutes.get(pid);
    return Array.from(urls.size ? urls : [null], (base) => [pid, base]);
  }));
  if (haveH && !hFlowBlocked && !badHermes.length)
    targetRoutes("hermes", hm.entries.map((e) => [e.key || e.name, e.base_url]));
  if (haveD && !dNote && (dEntries.length || bases.size))
    targetRoutes("dsh", dEntries.map(([pid, p]) => [pid, p.baseURL]));
  let purged = { removed: [], kept: [] };
  try {
    if (haveOc && ocChanged) {
      remember(CFG);
      saveCfg(cfg);
    }
    if (haveH && hChanged) {
      remember(HERMES_CFG);
      writeHermesCfg(hLines, h.eol, { entries: h.entries.length - hRemovedEntries, allowErrors: h.docs.filter((d) => d.error).map((d) => d.section) });
    }
    if (haveD && dChanged) {
      remember(dPlan.file);
      const out = dshWrite(dPlan.st, dPlan.providers);
      writeDshFile(dPlan.file, out.text, dPlan.st.kind, dPlan.providers);
    }
    // keys go last and only for a provider removal the user asked to purge; a
    // ref any surviving route still names is kept even with --purge-credentials
    if (purgeArgs)
      purged = dshStorePurge({ ...purgeArgs, beforeWrite: (before) => originals.set(DSH_STORE, before) });
    // tombstones last: they are what keeps the next sync honest
    let state = readState();
    const beforeState = JSON.stringify(state);
    for (const t of targets) {
      const query = { target: t.target, provider: t.provider, baseURL: t.base };
      if (models.length) state = excludeModels(state, { ...query, models });
      else if (!flags["keep-exclusions"]) state = dropProvider(state, query);
    }
    if (JSON.stringify(state) !== beforeState) {
      remember(STATE_FILE);
      writeState(state);
    }
  } catch (e) {
    for (const [f, before] of originals) {
      try { restoreFile(f, before); }
      catch (err) { console.error(`error: could not roll back ${disp(f)}: ${err.message}`); }
    }
    throw e;
  }
  if (ocChanged) console.log(`  opencode  removed ${models.length ? `${ocChanged} model(s)` : `${ocChanged} entr${ocChanged === 1 ? "y" : "ies"}`}`);
  if (hChanged) console.log(`  hermes    removed ${models.length ? `${hChanged} model(s)` : `${hChanged} entr${hChanged === 1 ? "y" : "ies"}`}`);
  if (dChanged) console.log(`  dsh       removed ${models.length ? `${dChanged} model(s)` : `${dChanged} entr${dChanged === 1 ? "y" : "ies"}`}`);
  if (purged.removed.length) console.log(`  dsh-keys  removed ${purged.removed.join(", ")} from ${disp(DSH_STORE)}`);
  for (const r of purged.kept) console.log(`  dsh-keys  ${r} ${purged.uninspected ? "may be in use" : "still used by another route"} — kept`);
  if (flags["purge-credentials"] && !purged.removed.length && !purged.kept.length && haveD)
    console.log("  dsh-keys  nothing to purge");
  if (models.length) console.log(`  state     ${disp(STATE_FILE)}  excluded ${models.join(", ")} for ${[...new Set(targets.map((t) => t.target))].join(", ") || "no harness"}`);
  else console.log(`  state     ${disp(STATE_FILE)}  tombstones for ${id} ${flags["keep-exclusions"] ? "kept (--keep-exclusions)" : "cleared"}`);
  console.log("done");
}

// Read the current names and endpoints; older state files can carry only a
// harness-local name. An unreadable harness must not block a state-only restore.
function restoreSelectors(id, targets, state) {
  const routes = new Map(targets.map((t) => [t, []]));
  if (routes.has("opencode") && existsSync(CFG)) {
    try {
      const { text } = parseJsonc(readFileSync(CFG, "utf8"));
      const cfg = JSON.parse(text);
      for (const pid of providerIds(cfg)) {
        const { shape, entry } = providerShape(cfg, pid);
        const base = entryBaseURL(shape, entry);
        if (nonblank(base)) routes.get("opencode").push([pid, base]);
      }
    } catch { /* fall back to recorded ids and URLs */ }
  }
  if (routes.has("hermes") && existsSync(HERMES_CFG)) {
    try {
      for (const e of hermesDocs(readFileSync(HERMES_CFG, "utf8")).entries)
        for (const name of new Set([e.key, e.name])) if (name && e.base_url) routes.get("hermes").push([name, e.base_url]);
    } catch { /* same: state-only */ }
  }
  if (routes.has("dsh") && existsSync(DSH_HOME)) {
    try {
      const ov = dshHomeOverride();
      if (ov && flags.profile !== undefined) dshProfile(); // still validate an explicitly named profile
      const live = ov ? ov.parsed : dshState().parsed;
      if (live && !live.error && !live.disabled) for (const [pid, p] of Object.entries(live.providers || {}))
        if (nonblank(p?.baseURL)) routes.get("dsh").push([pid, p.baseURL]);
    } catch { /* same: state-only */ }
  }
  const direct = new Map();
  const known = new Set(/^https?:\/\//i.test(id) ? [normUrl(id)] : []);
  for (const [target, local] of routes) {
    const urls = new Set(local.filter(([name]) => name === id).map(([, base]) => normUrl(base)));
    direct.set(target, urls);
    for (const base of urls) known.add(base);
  }
  if (!known.size)
    for (const e of state.excluded) if (routes.has(e.target) && e.provider === id && e.baseURL) known.add(normUrl(e.baseURL));

  const selectors = new Map();
  for (const [target, local] of routes) {
    // A name reused for different servers does not identify an endpoint in
    // another harness. There, only the user's exact id can match.
    const urls = known.size === 1 ? known : direct.get(target);
    const names = new Set([id, ...local.filter(([, base]) => urls.has(normUrl(base))).map(([name]) => name)]);
    selectors.set(target, [...Array.from(names, (provider) => ({ provider })), ...Array.from(urls, (baseURL) => ({ baseURL }))]);
  }
  return selectors;
}

function cmdRestore(id) {
  const models = asList(flags.model);
  const target = flags.target || "all";
  if (!["all", "opencode", "hermes", "dsh"].includes(target)) die(`bad --target "${target}" (all|opencode|hermes|dsh)`);
  if (flags.profile !== undefined && target !== "all" && target !== "dsh")
    die(`--profile is only for the dsh target — it does nothing for --target ${target}`);
  if (flags.apply || flags.force)
    die("restore writes only the tombstone file — drop --apply/--force");
  const targets = target === "all" ? ["opencode", "hermes", "dsh"] : [target];
  const before = readState();
  let state = before;
  const found = [];
  const selectors = restoreSelectors(id, targets, before);
  const modelCount = (s) => s.excluded.reduce((n, e) => n + e.models.length, 0);
  for (const t of targets) {
    const previous = modelCount(state);
    for (const selector of selectors.get(t))
      state = restoreModels(state, { target: t, ...selector, models });
    if (modelCount(state) !== previous)
      found.push(`${t}${models.length ? ` (${models.join(", ")})` : ""}`);
  }
  if (found.length && !flags["dry-run"]) writeState(state);
  console.log(`restore ${id}${models.length ? ` --model ${models.join(", ")}` : ""}: ${found.length ? `${found.join(", ")} — restored` : "nothing to restore"}`);
  if (flags["dry-run"]) console.log("nothing written — dry-run");
}

async function cmdSync() {
  const requested = flags.target || "all";
  const written = [];
  if (!["all", "opencode", "hermes", "dsh"].includes(requested)) die(`bad --target "${requested}" (all|opencode|hermes|dsh)`);
  if (flags.provider && requested !== "all" && requested !== "opencode")
    die(`--provider is only for the opencode target — use --target all|opencode`);
  const target = flags.provider ? "opencode" : requested;
  if (flags.profile !== undefined && target !== "all" && target !== "dsh")
    die(`--profile is only for the dsh target — it does nothing for --target ${target}`);
  // --dry-run always wins: a "report what would change" run must never write,
  // even when --apply is also on the line
  const apply = !!flags.apply && !flags["dry-run"];
  if (flags.apply && flags["dry-run"]) console.error("note: --dry-run — ignoring --apply, nothing will be written");
  // harnesses are independent: a missing config only skips its own target, so a
  // hermes-only (or opencode-only) machine still syncs what it has. The opencode
  // config is optional for hermes anyway — it is only used to borrow API keys.
  const haveOc = existsSync(CFG);
  // Only a named provider needs an existing config. An explicit OpenCode
  // target may instead be populated from another installed harness by mesh.
  if (!haveOc && flags.provider) die(`no ${CFG}\nadd a provider first: provider-sync add <id> <baseURL>`);
  const cfg = haveOc ? loadCfg() : {};
  const auth = loadAuth();
  const state = readState();
  const meshState = { listings: new Map() };
  const wantOc = target === "all" || target === "opencode";
  if (wantOc && !haveOc) {
    if (target === "opencode" && !opencodeInstalled())
      console.log(`opencode (${disp(CFG)}): no config file — mesh can import a provider here`);
    else opencodeAbsent("opencode ", true);
  }
  if (wantOc && haveOc) {
    const disabled = new Set(cfg.disabled_providers || []);
    const out = numFlag(flags.output, 1) ?? 65536;
    const ctxFlag = numFlag(flags.ctx);
    const mode = apply ? "write" : "report";
    const allIds = providerIds(cfg);
    // a named provider that is not there is a mistake, not "nothing to check"
    if (flags.provider && !allIds.includes(flags.provider))
      die(`unknown provider "${flags.provider}" (see provider-sync list)`);
    const ids = allIds.filter((id) => !disabled.has(id) && (!flags.provider || flags.provider === id));
    if (!ids.length && flags.provider)
      die(`${flags.provider} is disabled (disabled_providers in the config) — nothing to check`);
    if (!ids.length) console.log("opencode: no providers to check");
    const rs = await Promise.all(ids.map(async (id) => {
      const { shape, entry } = providerShape(cfg, id);
      if (!entry) return { id, err: "provider entry is not an object" };
      const base = entryBaseURL(shape, entry);
      if (!base) return flags.provider ? { id, err: "no baseURL in config" } : { id, skipped: "no baseURL in config" };
      const own = credentialFor(id, auth, cfg);
      const key = own.key || flags.key || null; // a readable key, or one passed for this run
      const pr = await probeCached(base, key);
      if (pr.kind === "offline") return { id, offline: pr.error || "HTTP " + pr.status };
      if (pr.kind === "auth")
        return { id, badauth: true, unreadable: own.state === "stored" || own.state === "unknown",
                 unsetRef: own.state === "unresolved" ? own.ref : null, supplied: !own.key && !!flags.key };
      try { return { id, kind: pr.kind, base, server: await fetchModels(pr, base, key) }; }
      catch (e) { return { id, err: e.message }; }
    }));
    let changes = 0;
    for (const r of rs) {
      if (r.offline) { console.log(`${r.id}: OFFLINE (${r.offline}) — skipped`); continue; }
      if (r.badauth) {
        console.log(r.supplied
          ? `${r.id}: AUTH 401 — the key passed with --key was rejected — check it`
          : r.unsetRef
            ? `${r.id}: AUTH 401 — its key is ${r.unsetRef}, which is not set in this environment; export it or pass --key K`
            : r.unreadable
              ? `${r.id}: AUTH 401 — its key is in OpenCode's database and cannot be read here; pass --key K to check this server`
              : `${r.id}: AUTH 401 — key missing or invalid`);
        continue;
      }
      if (r.skipped) { console.log(`${r.id}: ${r.skipped} — skipped`); continue; }
      if (r.err) {
        console.error(`${r.id}: ERROR — ${r.err}`);
        if (flags.provider) process.exitCode = 1;
        continue;
      }
      const notes = [];
      const { shape: pshape, entry: pentry } = providerShape(cfg, r.id);
      const cur = pentry?.models || {};
      rememberMeshListing(meshState, "opencode", r.id, r.base, r.server);
      const visible = filterServerModels(r.server, state, { target: "opencode", provider: r.id, baseURL: r.base });
      const ctxMap = await resolveCtxs(visible.server, { ctxFlag, mode, notes, existing: cur, shape: pshape });
      // A prompt hint is not a configured context. In a preview mesh sees
      // only the limits that were reported, already recorded or explicitly set.
      const res = reconcile(cur, visible.server, { out, ctxMap: apply || ctxFlag !== undefined ? ctxMap : {}, notes, shape: pshape });
      const n = visible.server.filter((m) => !m.skip).length;
      console.log(`${r.id} (${r.kind}, ${r.base}): ${n} on server, ${Object.keys(cur).length} in config`);
      if (visible.hidden.length) notes.push(`${visible.hidden.length} model(s) hidden by provider-sync remove`);
      for (const a of res.added) console.log(`  + ${a}`);
      for (const a of res.removed) console.log(`  - ${a} (no longer on server)`);
      for (const [m, o, nw] of res.ctx) console.log(`  ~ ctx ${m}: ${o} -> ${nw}`);
      for (const [m, o, nw] of res.mods) console.log(`  ~ modalities ${m}: [${o}] -> [${nw}]`);
      for (const [m, o, nw] of res.dates) console.log(`  ~ release date ${m}: ${o ?? "missing"} -> ${nw}`);
      for (const nt of notes) console.log("  note: " + nt);
      const total = res.added.length + res.ctx.length + res.mods.length + res.removed.length + res.dates.length;
      if (!total) { console.log("  in sync"); continue; }
      changes += total;
      pentry.models = res.models;
    }
    if (apply && changes) {
      try {
        saveCfg(cfg);
        console.log(`  APPLIED ${changes} change(s)`);
        written.push(`  opencode  ${disp(CFG)}  ${changes} change(s)`);
      } catch (e) {
        console.error(`error: opencode config not written: ${e.message}`);
        process.exitCode = 1;
      }
    }
    if (!apply && changes) console.log(`${changes} change(s) pending — re-run with --apply to write`);
  }
  if (target === "all" || target === "hermes") {
    let hr = null;
    try { hr = await syncHermes({ apply, ocCfg: cfg, ocAuth: auth, meshState }); }
    catch (e) {
      // e.g. an unwritable config.yaml: report it, keep going, fail the exit code
      console.error(`error: ${e.message}`);
      process.exitCode = 1;
      written.push(`  hermes    ${disp(HERMES_CFG)}  FAILED — nothing changed for this target`);
    }
    if (hr?.status === "applied") written.push(`  hermes    ${disp(HERMES_CFG)}  ${hr.changes} change(s) in ${hr.providers} provider(s)`);
    else if (hr && ["absent", "no-section", "empty"].includes(hr.status)) written.push(`  hermes    ${disp(HERMES_CFG)}  skipped — ${hr.why}`);
  }
  if (target === "all" || target === "dsh") {
    let dr = null;
    try { dr = await syncDsh({ apply, meshState }); }
    catch (e) {
      // e.g. an unwritable patch file: report it, keep going, fail the exit code
      console.error(`error: ${e.message}`);
      process.exitCode = 1;
      written.push(`  dsh       ${disp(DSH_HOME)}  FAILED — nothing changed for this target`);
    }
    if (dr?.status === "applied") written.push(`  dsh       ${disp(dr.file)}  ${dr.changes} change(s) in ${dr.providers} provider(s)`);
    else if (dr && ["absent", "empty", "refused", "overridden"].includes(dr.status)) written.push(`  dsh       ${disp(DSH_HOME)}  skipped — ${dr.why}`);
  }
  if (!apply && haveOc) meshState.ocCfg = cfg;
  const mesh = await runMesh({ apply, target, auth, state, meshState, out: numFlag(flags.output, 1) ?? 65536 });
  if (mesh.summary) console.log(`mesh: ${mesh.summary}`);
  if (mesh.report.length) {
    console.log("mesh:");
    for (const l of mesh.report) console.log("  " + l);
  }
  written.push(...mesh.written);
  if (written.length) { console.log("written:"); for (const w of written) console.log(w); }
}

// ---------- run lock ----------
const legacyHash = createHash("sha1").update(CFG_DIR).digest("hex").slice(0, 10);
const configLock = path.join(os.tmpdir(), `provider-sync-${legacyHash}.lock`);

// A file may not exist yet, or its parent may itself be a symlink. Resolve
// the existing prefix without creating directories just to take a lock.
function lockTarget(file) {
  let dst = file;
  try {
    dst = writeTarget(file);
    return realpathSync.native(dst);
  } catch (e) {
    const parent = path.dirname(dst);
    if (e.code === "ENOENT" && parent !== dst) return path.join(lockTarget(parent), path.basename(dst));
    // An unusable harness path must not prevent a write to another harness.
    return path.resolve(dst);
  }
}
function storeLockFiles() {
  // The original PID file stays in the caller's temp directory. Store locks
  // need a common temp directory even when two launchers override TMPDIR/TEMP.
  const dir = process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || path.join(os.userInfo().homedir, "AppData", "Local"), "Temp")
    : "/tmp";
  const files = new Set();
  const foldCase = process.platform === "win32" || process.platform === "darwin";
  for (const file of [CFG, HERMES_CFG, STATE_FILE, DSH_HOME, DSH_SETTINGS, DSH_STORE, ...dshProfiles().map(dshPatchPath)]) {
    const target = lockTarget(file);
    const key = foldCase ? target.normalize().toLowerCase() : target;
    const hash = createHash("sha256").update(key).digest("hex");
    files.add(path.join(dir, `provider-sync-store-${hash}.lock`));
  }
  return [...files].sort();
}

// null = absent, 0 = garbage or dead owner, positive = live (including self).
function liveLockOwner(file) {
  let text;
  try { text = readFileSync(file, "utf8").trim(); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
  const pid = Number(text);
  if (!/^\d+$/.test(text) || pid <= 0 || pid > 0x7fffffff) return 0;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    if (e.code === "ESRCH") return 0;
    if (e.code === "EPERM") return pid;
    throw e;
  }
}
export function lockHeld() {
  for (const file of [configLock, ...storeLockFiles()]) {
    const pid = liveLockOwner(file);
    if (pid && pid !== process.pid) return pid;
  }
  return 0;
}
const acquiredLocks = new Map();
const ownerFds = [];
function releasePath(file) {
  const owner = acquiredLocks.get(file);
  try {
    const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (st && st.dev === owner.dev && st.ino === owner.ino && readFileSync(file, "utf8") === String(process.pid))
      unlinkSync(file);
  } finally { acquiredLocks.delete(file); }
}
function publishLock(owner, file) {
  // link is a single no-replace operation on a fully written PID file.
  try { linkSync(owner.file, file); }
  catch (e) { if (e.code === "EEXIST") return false; throw e; }
  acquiredLocks.set(file, owner.stat);
  return true;
}
function claimLock(owner, file) {
  if (publishLock(owner, file)) return;
  const busy = (pid) => new Error(`another provider-sync run is in progress (${pid ? `pid ${pid}` : disp(file)}) — wait for it`);
  const pid = liveLockOwner(file);
  if (pid) throw busy(pid);

  // Only one contender may inspect and unlink an abandoned generation. If a
  // process died during takeover, its recovery lock is reclaimed the same way.
  const guard = file + ".reap";
  claimLock(owner, guard);
  try {
    const current = liveLockOwner(file);
    if (current) throw busy(current);
    if (current === 0) unlinkSync(file);
    if (!publishLock(owner, file)) throw busy(liveLockOwner(file));
  } finally { releasePath(guard); }
}
function claimGroup(files) {
  const dir = path.dirname(files[0]);
  const source = path.join(dir, `provider-sync-${process.pid}-${randomUUID()}.owner`);
  const fd = openSync(source, "wx", 0o600);
  ownerFds.push(fd); // pin the inode until release, even if someone replaces all its public names
  try {
    writeFileSync(fd, String(process.pid));
    const owner = { file: source, stat: fstatSync(fd, { bigint: true }) };
    for (const file of files) claimLock(owner, file);
  } finally { unlinkSync(source); }
}
export function acquireLock() {
  if (acquiredLocks.size) return;
  process.once("exit", releaseLock); // process.exit skips the command's finally
  try {
    claimGroup([configLock]);
    const files = storeLockFiles();
    // A redirected Windows TEMP need not have populated LocalAppData\Temp.
    if (process.platform === "win32") mkdirSync(path.dirname(files[0]), { recursive: true });
    claimGroup(files);
  } catch (e) {
    releaseLock();
    die(e.message);
  }
}
export function releaseLock() {
  process.off("exit", releaseLock);
  for (const file of acquiredLocks.keys()) {
    try { releasePath(file); } catch {} // best effort even on process.exit; attempt every owned path
  }
  for (const fd of ownerFds.splice(0)) closeSync(fd);
}
// ---------- version ----------
const VERSION = (() => {
  try { return JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version; }
  catch { return "unknown"; }
})();
// The checkout this copy was installed from. Node resolves a symlinked bin
// script to its real file, so npm link and ~/.local/bin both land here.
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// ---------- update ----------
function cmdUpdate() {
  let plan;
  try { plan = updateRepo(ROOT, { dryRun: !!flags["dry-run"] }); }
  catch (e) { die(e.message); }
  const commits = `${plan.behind} commit${plan.behind === 1 ? "" : "s"}`;
  console.log(`current: ${formatVersion(plan.current)}`);
  if (plan.behind === 0) {
    if (plan.ahead === 0) {
      console.log(`new:     ${formatVersion(plan.next)} — already up to date (${plan.upstream})`);
    } else {
      console.log(`new:     none — ${plan.upstream} has nothing newer (local branch is ${plan.ahead} commit${plan.ahead === 1 ? "" : "s"} ahead)`);
      console.log(`note: push the local commits if you meant to publish them`);
    }
    return;
  }
  console.log(`new:     ${formatVersion(plan.next)} (${plan.upstream}, ${commits})`);
  if (plan.dryRun) {
    console.log(`\nwould fast-forward ${disp(plan.root)} — run without --dry-run to update`);
    return;
  }
  console.log(`\nupdated ${disp(plan.root)} (${plan.upstream}, ${commits})`);
}

// ---------- per-command argument check ----------
// A flag that parses but means nothing for the command it is attached to must
// not silently do nothing: `sync --no-hermes` used to sync both harnesses and
// `list --key K` used to ignore the key. Each command lists what it accepts;
// everything else is refused with the right alternative when there is one.
const CMD_SPEC = {
  list: { flags: ["target", "profile"], args: 0, usage: "provider-sync list [--target all|opencode|hermes|dsh] [--profile NAME]" },
  add: {
    flags: ["name", "key", "key-env", "username", "password", "model", "target", "profile", "no-hermes", "ctx", "output", "dry-run"],
    args: 2,
    usage: "provider-sync add <id> <baseURL> [options]",
  },
  sync: {
    flags: ["apply", "dry-run", "target", "profile", "provider", "ctx", "output", "key"],
    args: 0,
    usage: "provider-sync sync [--apply] [--target all|opencode|hermes|dsh] [--provider ID] [--profile NAME]",
  },
  "set-ctx": { flags: ["output", "key", "dry-run"], args: 1, usage: "provider-sync set-ctx <provider>" },
  remove: {
    flags: ["apply", "dry-run", "target", "profile", "model", "force", "purge-credentials", "keep-exclusions"],
    args: 1,
    usage: "provider-sync remove <id> [--model M]... [--apply] [--target all|opencode|hermes|dsh]",
  },
  restore: { flags: ["dry-run", "target", "profile", "model"], args: 1, usage: "provider-sync restore <id> [--model M]..." },
  migrate: { flags: ["apply", "dry-run", "target"], args: 0, usage: "provider-sync migrate --target opencode [--apply] [--dry-run]" },
  update: { flags: ["dry-run"], args: 0, usage: "provider-sync update [--dry-run]" },
};
const FLAG_HINTS = {
  sync: { "no-hermes": "is for add — sync narrows harnesses with --target opencode" },
  list: {
    provider: "is for sync/add — list shows every provider; use --target to narrow harnesses",
    key: "is not used by list — keys are never printed",
  },
  add: { apply: "is for sync — add always writes (use --dry-run to preview)" },
  "set-ctx": {
    target: "is not used by set-ctx — it edits one OpenCode provider in place",
    profile: "is for the dsh target — set-ctx edits one OpenCode provider in place",
  },
  remove: {
    key: "is not used by remove — it deletes entries, it does not probe keys",
    provider: "is for sync — remove takes the provider id as its argument",
  },
  restore: {
    apply: "is not needed — restore lifts tombstones, and the next sync re-adds the models",
    force: "is for remove — restore only clears tombstones",
  },
  update: {
    apply: "is not needed — update applies itself; use --dry-run to preview",
    target: "is not used by update — it updates provider-sync itself, not a harness",
    profile: "is not used by update — it updates provider-sync itself, not a harness",
    provider: "is not used by update — it updates provider-sync itself, not a harness",
    key: "is not used by update — it updates provider-sync itself, not a harness",
  },
};
function checkCommandArgs() {
  const spec = CMD_SPEC[cmd];
  if (!spec) return; // unknown commands are refused by the dispatcher
  for (const k of Object.keys(flags)) {
    if (spec.flags.includes(k)) continue;
    const hint = FLAG_HINTS[cmd]?.[k];
    die(`--${k} ${hint || `is not an option of "provider-sync ${cmd}"`} — see provider-sync help`);
  }
  const extra = pos.length - 1 - spec.args;
  if (extra > 0) die(`unexpected argument "${pos[spec.args + 1]}" — ${spec.usage}`);
  if (extra < 0) die(`usage: ${spec.usage} — see provider-sync help`);
  if (spec.args && !pos[1].trim()) die(`provider id must not be blank — ${spec.usage}`);
  if (cmd === "add" && !pos[2].trim()) die(`baseURL must not be blank — ${spec.usage}`);
}

// ---------- main ----------
// run only when executed directly; importing the module (tests) must not exit
// argv[1] is however the user spelled the command: a symlink in ~/.local/bin,
// an npm bin link, a relative path. compare real paths, or every installed copy
// would silently do nothing.
const isMain = (() => {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isMain)
try {
  // --help / -h and --version / -v win anywhere on the line: `add --help` must
  // print help, not complain about a missing baseURL
  const wantsHelp = cmd === "help" || pos.includes("-h") || flags.help || flags.h;
  const wantsVersion = pos.includes("-v") || flags.version;
  if (wantsHelp) console.log(HELP);
  else if (wantsVersion) console.log(VERSION);
  else if (!cmd) { console.error(HELP); process.exit(1); }
  else {
    checkCommandArgs();
    if (cmd === "list") cmdList();
    else if (cmd === "add") {
      if (!flags["dry-run"]) { acquireLock(); try { await cmdAdd(pos[1], pos[2]); } finally { releaseLock(); } }
      else await cmdAdd(pos[1], pos[2]);
    } else if (cmd === "sync") {
      // a --dry-run run writes nothing, so it needs no lock
      if (flags.apply && !flags["dry-run"]) { acquireLock(); try { await cmdSync(); } finally { releaseLock(); } }
      else await cmdSync();
    } else if (cmd === "set-ctx") {
      const locked = !flags["dry-run"]; // same: a preview takes no lock
      if (locked) acquireLock();
      try { await cmdSetCtx(pos[1]); } finally { if (locked) releaseLock(); }
    } else if (cmd === "remove") {
      const locked = !!flags.apply && !flags["dry-run"];
      if (locked) acquireLock();
      try { cmdRemove(pos[1]); } finally { if (locked) releaseLock(); }
    } else if (cmd === "restore") {
      const locked = !flags["dry-run"];
      if (locked) acquireLock();
      try { cmdRestore(pos[1]); } finally { if (locked) releaseLock(); }
    } else if (cmd === "migrate") {
      const locked = !!flags.apply && !flags["dry-run"];
      if (locked) acquireLock();
      try { cmdMigrate(); } finally { if (locked) releaseLock(); }
    } else if (cmd === "update") {
      cmdUpdate();
    } else die(`unknown command "${cmd}" — see provider-sync help`);
  }
} catch (e) { die(e.stack || e.message); }
if (isMain) process.exit(process.exitCode ?? 0);
