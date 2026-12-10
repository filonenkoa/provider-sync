// Cross-harness catalog: pure functions that merge what OpenCode, Hermes and
// dsh know about the same servers, and decide what a target should receive.
// No filesystem, no network — the CLI collects sources and probes servers.
import { normUrl } from "./hermes-yaml.js";
import { filterServerModels } from "./state.js";

const TARGET_ORDER = ["opencode", "hermes", "dsh"];
const OPENAI_PKGS = new Set(["@ai-sdk/openai-compatible", "aisdk:@ai-sdk/openai-compatible", "@opencode/ai/providers/openai-compatible"]);
const OPENAI_API = "openai-completions";
// the protocols dsh's llm-pi-ai route can actually serve; any other api string
// is a typo or a protocol this build cannot write
const DSH_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);
const orderOf = (target) => {
  const i = TARGET_ORDER.indexOf(target);
  return i === -1 ? TARGET_ORDER.length : i;
};
const byTarget = (a, b) => orderOf(a.target) - orderOf(b.target);

const usableUrl = (u) => {
  if (typeof u !== "string" || !u.trim()) return false;
  try {
    const p = new URL(u);
    return p.protocol === "http:" || p.protocol === "https:";
  } catch {
    return false;
  }
};
// a literal "dummy" is the placeholder written for a keyless server: it is not
// a working key, so another source's real key may replace it
const usableKey = (k) => k && k.kind !== "none" && !(k.kind === "literal" && (!k.value || k.value === "dummy"));

const pickCtx = (values) => values.find((v) => typeof v === "number" && Number.isFinite(v)) ?? null;
const pickInput = (values) => values.find((v) => Array.isArray(v) && v.length) ?? null;

// Group sources by normalized base URL. Aliases are one provider: the union of
// their models, with dsh > OpenCode > Hermes for ctx/input and the newest
// OpenCode release date. The display name prefers OpenCode's, then Hermes's.
export function groupSources(sources) {
  const groups = new Map();
  for (const s of [...(sources || [])].sort(byTarget)) {
    if (!s || s.enabled === false || s.why || !usableUrl(s.baseURL)) continue;
    const key = normUrl(s.baseURL);
    if (!key) continue;
    let g = groups.get(key);
    if (!g) {
      g = { normKey: key, baseURL: s.baseURL, displayName: null, sources: [], models: [], ctxNotes: [], key: { kind: "none" } };
      groups.set(key, g);
    }
    g.sources.push(s);
  }
  for (const g of groups.values()) {
    const ordered = [...g.sources].sort(byTarget);
    const fromName = ordered.find((s) => typeof s.name === "string" && s.name.trim());
    g.displayName = fromName ? fromName.name.trim() : (new URL(g.baseURL).host || g.normKey);
    // Only config literals and references travel between harnesses. Their
    // resolved values and credentials from sign-ins are for the probe alone.
    const preferred = ordered.find((s) => s.key?.kind === "literal" && usableKey(s.key))
      || ordered.find((s) => s.key?.kind === "env");
    g.key = preferred?.key || { kind: "none" };
    const resolved = ordered.map((s) => s.probeKey).filter(Boolean);
    g.probeKey = preferred?.probeKey || resolved.find((k) => k !== "dummy") || resolved[0] || null;
    const models = new Map();
    for (const s of ordered) {
      for (const m of s.models || []) {
        if (!m || typeof m.id !== "string" || !m.id) continue;
        let hit = models.get(m.id);
        if (!hit) {
          hit = { id: m.id, ctx: null, input: null, releaseDate: null, from: s.target };
          models.set(m.id, hit);
        }
        hit._ctx = hit._ctx || [];
        hit._input = hit._input || [];
        hit._date = hit._date || [];
        if (typeof m.ctx === "number" && Number.isFinite(m.ctx)) hit._ctx.push({ target: s.target, v: m.ctx });
        if (Array.isArray(m.input) && m.input.length) hit._input.push({ target: s.target, v: m.input });
        if (s.target === "opencode" && typeof m.releaseDate === "string" && m.releaseDate) hit._date.push(m.releaseDate);
      }
    }
    const pri = (arr, target) => arr.filter((x) => x.target === target).map((x) => x.v);
    g.models = [...models.values()].map((hit) => {
      const ctxs = { dsh: pri(hit._ctx, "dsh"), opencode: pri(hit._ctx, "opencode"), hermes: pri(hit._ctx, "hermes") };
      const inputs = { dsh: pri(hit._input, "dsh"), opencode: pri(hit._input, "opencode"), hermes: pri(hit._input, "hermes") };
      const out = {
        id: hit.id,
        ctx: pickCtx(ctxs.dsh) ?? pickCtx(ctxs.opencode) ?? pickCtx(ctxs.hermes),
        input: pickInput(inputs.dsh) ?? pickInput(inputs.opencode) ?? pickInput(inputs.hermes),
        releaseDate: hit._date.length ? hit._date.sort().at(-1) : null,
        from: hit.from,
      };
      const distinct = [...new Set(Object.values(ctxs).flat())];
      if (distinct.length > 1) g.ctxNotes.push(`${hit.id}: context differs across harnesses (${distinct.join(", ")})`);
      return out;
    });
  }
  return [...groups.values()];
}

// The wire protocol a target can use for this group. OpenCode and Hermes speak
// OpenAI-compatible only; dsh accepts its own protocols but must be able to
// pick exactly one, and an OpenCode package must translate to a known protocol.
export function chooseProtocol(group, target, existing = null) {
  const sources = group?.sources || [];
  // An existing OpenCode route already has its package; adding a model or
  // key does not require translating it to another harness's protocol.
  if (!(target === "opencode" && existing) && sources.some((s) => s.pkg && !OPENAI_PKGS.has(s.pkg)))
    return { ok: false, api: null, why: "unknown OpenCode package" };
  const apis = [...new Set(sources.map((s) => s.api || OPENAI_API))];
  const hasOpenAi = apis.includes(OPENAI_API);
  const others = apis.filter((a) => a !== OPENAI_API);
  if (target === "opencode" || target === "hermes") {
    if (!others.length) return { ok: true, api: OPENAI_API, why: null };
    return { ok: false, api: null, why: hasOpenAi ? "sources disagree on protocol" : "non-OpenAI protocol" };
  }
  if (!others.length) return { ok: true, api: OPENAI_API, why: null };
  if (others.some((a) => !DSH_APIS.has(a)))
    return { ok: false, api: null, why: "unknown protocol" };
  if (others.length === 1) return { ok: true, api: others[0], why: null };
  return { ok: false, api: null, why: "ambiguous protocol" };
}

const sanitizeId = (v) => String(v ?? "")
  .replace(/[^A-Za-z0-9._-]/g, "-")
  .replace(/-+/g, "-")
  .replace(/^[-.]+|[-.]+$/g, "");

const hostPortId = (baseURL) => {
  try {
    const u = new URL(baseURL);
    const host = `${u.hostname}${u.port ? "-" + u.port : ""}`.replace(/[.:]+/g, "-");
    return sanitizeId(host) || "provider";
  } catch {
    return "provider";
  }
};

// A provider id for a new target entry: the source id when it is usable and not
// taken by a different server, otherwise host-port with a numeric suffix.
export function chooseProviderId(group, { existingId = null, taken = new Map(), reserved } = {}) {
  if (existingId) return { id: existingId };
  const free = (id) => {
    if (!id || reserved?.(id)) return false;
    if (!taken.has(id)) return true;
    return normUrl(taken.get(id)) === group.normKey;
  };
  const candidate = sanitizeId(group.sources?.[0]?.id || group.sources?.[0]?.name);
  if (/^[A-Za-z0-9]/.test(candidate) && free(candidate)) return { id: candidate };
  const base = hostPortId(group.baseURL);
  if (free(base)) return { id: base };
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (free(id)) return { id };
  }
}

// Decide what one target receives from a group. Existing entries only gain
// models (and a key); nothing is renamed, removed or re-protocolled.
export function planTarget(group, {
  target, existing = null, probe = null, state, taken = new Map(),
  protocol = chooseProtocol(group, target, existing),
  id = chooseProviderId(group, { existingId: existing?.id, taken }).id,
} = {}) {
  const skip = (why) => ({ action: "skip", id: null, name: group.displayName, protocol: null, added: [], models: [], key: { kind: "none" }, from: null, why, ctxNotes: group.ctxNotes });
  if (!protocol.ok) return skip(protocol.why);
  const status = probe?.status || null;
  let source = group.models;
  if (status === "ok" || status === "zero") {
    const cached = new Map(group.models.map((m) => [m.id, m]));
    source = (probe.models || []).map((m) => {
      const old = cached.get(m.id);
      return {
        id: m.id, ctx: m.ctx ?? old?.ctx ?? null,
        input: m.input?.length ? m.input : old?.input ?? null,
        releaseDate: m.releaseDate ?? old?.releaseDate ?? null, from: "server",
      };
    });
  }
  const { server: known } = filterServerModels(source, state, { target, provider: id, baseURL: group.baseURL });
  const have = new Set((existing?.models || []).map((m) => m.id));
  // OpenCode's map keys are picker IDs. An alias can occupy the key of
  // another server model, even though its own wire ID is different.
  const added = known.filter((m) => !have.has(m.id) && !existing?.modelKeys?.has(m.id));
  if (!existing && !added.length) return { ...skip(status === "zero" ? "server reports 0 models" : "no models known"), id };
  // a declared reference that already matches the group's key is not "missing":
  // rewriting it would be a write with no effect (and a spurious backup)
  const sameKey = (a, b) => !!a && !!b && a.kind === b.kind
    && ((a.kind === "literal" && a.value === b.value) || (a.kind === "env" && a.ref === b.ref));
  // a partly keyed target cannot take one key without touching a copy that
  // already has one, so leave it alone; only a target with no key at all gains one
  const hasKey = !!existing?.hasKey || !!existing?.partialKey || (existing ? sameKey(existing.key, group.key) : false);
  const key = hasKey ? { kind: "none" } : (group.key.kind === "literal" || group.key.kind === "env") ? group.key : { kind: "none" };
  let action = "none";
  if (added.length) action = existing ? "update" : "create";
  else if (key.kind !== "none") action = "key";
  // reserve the chosen id now, so a later group in the same run cannot take it
  // before this plan's write lands
  if (taken instanceof Map) taken.set(id, group.normKey);
  return {
    action,
    id,
    name: group.displayName,
    protocol: existing && target === "opencode" ? null : protocol.api,
    added,
    models: [...(existing?.models || []), ...added],
    key,
    from: added.length ? added[0].from : null,
    why: null,
    ctxNotes: group.ctxNotes,
  };
}
