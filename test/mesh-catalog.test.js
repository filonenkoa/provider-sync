import { test } from "node:test";
import assert from "node:assert/strict";
import { groupSources, chooseProtocol, chooseProviderId, planTarget } from "../lib/mesh.js";
import { emptyState, excludeModels } from "../lib/state.js";

const base = "http://127.0.0.1:8080/v1";
const src = (target, id, baseURL = base, models = [], extra = {}) => ({
  target, id, name: id, baseURL, api: "openai-completions", pkg: null,
  models, key: { kind: "none" }, enabled: true, writable: true, why: null, ...extra,
});
const m = (id, ctx = null) => ({ id, ctx, input: null, releaseDate: null });

test("groups aliases by normalized URL and names the group from OpenCode", () => {
  const g = groupSources([
    src("opencode", "oc", "http://LOCALHOST:8080/v1", [m("m1", 4096)]),
    src("hermes", "hm", "http://127.0.0.1:8080", [m("m1", 8192), m("m2", 2048)]),
  ]);
  assert.equal(g.length, 1);
  assert.equal(g[0].displayName, "oc");
  assert.deepEqual(g[0].models.map((x) => x.id), ["m1", "m2"]);
  assert.equal(g[0].models[0].ctx, 4096); // OpenCode beats Hermes
});

test("metadata priority is dsh > opencode > hermes and releaseDate is the newest OpenCode date", () => {
  const g = groupSources([
    src("hermes", "h", base, [{ id: "m1", ctx: 100, input: null, releaseDate: null }]),
    src("opencode", "o", base, [{ id: "m1", ctx: 200, input: ["text", "image"], releaseDate: "2026-01-01" }]),
    src("dsh", "d", base, [{ id: "m1", ctx: 300, input: null, releaseDate: null }]),
  ])[0];
  assert.equal(g.models[0].ctx, 300);
  assert.deepEqual(g.models[0].input, ["text", "image"]);
  assert.equal(g.models[0].releaseDate, "2026-01-01");
  assert.equal(g.ctxNotes.length, 1);
});

test("invalid, disabled and unusable sources are ignored", () => {
  const g = groupSources([
    src("opencode", "no-base", null),
    src("hermes", "off", base, [], { enabled: false }),
    src("dsh", "bad", "not a url"),
  ]);
  assert.equal(g.length, 0);
});

test("OpenCode/Hermes accept only an OpenAI-compatible protocol", () => {
  const anth = groupSources([src("dsh", "a", base, [], { api: "anthropic-messages" })])[0];
  assert.equal(chooseProtocol(anth, "opencode").ok, false);
  assert.equal(chooseProtocol(anth, "hermes").ok, false);
  assert.deepEqual(chooseProtocol(anth, "dsh"), { ok: true, api: "anthropic-messages", why: null });
  const mixed = groupSources([
    src("dsh", "a", base, [], { api: "anthropic-messages" }),
    src("hermes", "b", base, [], { api: "openai-completions" }),
  ])[0];
  assert.deepEqual(chooseProtocol(mixed, "dsh"), { ok: true, api: "anthropic-messages", why: null });
  const ambiguous = groupSources([
    src("dsh", "a", base, [], { api: "anthropic-messages" }),
    src("dsh", "b", base, [], { api: "google-generative-ai" }),
  ])[0];
  assert.equal(chooseProtocol(ambiguous, "dsh").why, "ambiguous protocol");
  const pkg = groupSources([src("opencode", "p", base, [], { pkg: "@ai-sdk/openai" })])[0];
  assert.equal(chooseProtocol(pkg, "dsh").why, "unknown OpenCode package");
  const nativePkg = groupSources([src("opencode", "n", base, [], { pkg: "@opencode/ai/providers/openai-compatible" })])[0];
  assert.deepEqual(chooseProtocol(nativePkg, "dsh"), { ok: true, api: "openai-completions", why: null });
  assert.equal(chooseProtocol(nativePkg, "hermes").ok, true);
});

test("provider id is sanitized, then falls back to host-port on collision", () => {
  const g = groupSources([src("hermes", "Local (127.0.0.1:61002)", "http://127.0.0.1:61002/v1")])[0];
  assert.equal(chooseProviderId(g, { taken: new Map() }).id, "Local-127.0.0.1-61002");
  assert.equal(chooseProviderId(g, { taken: new Map([["Local-127.0.0.1-61002", "http://other/v1"]]) }).id, "127-0-0-1-61002");
  assert.equal(chooseProviderId(g, {
    taken: new Map([
      ["Local-127.0.0.1-61002", "http://other/v1"],
      ["127-0-0-1-61002", "http://a/v1"],
      ["127-0-0-1-61002-2", "http://b/v1"],
    ]),
  }).id, "127-0-0-1-61002-3");
  assert.equal(chooseProviderId(g, { existingId: "keep" }).id, "keep");
});

test("a live server is the truth for additions", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1", 1), m("m2", 2)])])[0];
  const p = planTarget(g, {
    target: "opencode",
    probe: { status: "ok", models: [m("m1", 1), m("m3", 3)] },
    state: emptyState(),
  });
  assert.equal(p.action, "create");
  assert.deepEqual(p.added.map((x) => x.id), ["m1", "m3"]);
  assert.equal(p.added[1].from, "server");
});

test("sparse live metadata inherits the matching cached model's release date while keeping explicit live fields", () => {
  const cached = { id: "m", ctx: 8192, input: ["text", "image"], releaseDate: "2026-03-05" };
  const [g] = groupSources([src("opencode", "local", base, [cached])]);
  const p = planTarget(g, {
    target: "opencode",
    probe: { status: "ok", models: [{ id: "m", ctx: 4096, input: ["text"] }, { id: "new" }] },
    state: emptyState(),
  });
  assert.deepEqual(p.added[0], { id: "m", ctx: 4096, input: ["text"], releaseDate: "2026-03-05", from: "server" });
  assert.equal(p.added[1].releaseDate ?? null, null);
});

test("a known package cannot mask an untranslatable package on a second source", () => {
  const [g] = groupSources([
    src("opencode", "first", base, [], { pkg: "@ai-sdk/openai-compatible" }),
    src("opencode", "second", base, [], { pkg: "custom-adapter" }),
  ]);
  assert.equal(chooseProtocol(g, "hermes").why, "unknown OpenCode package");
  assert.equal(chooseProtocol(g, "dsh").why, "unknown OpenCode package");
});

test("an offline server falls back to the union of caches, minus tombstones", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1"), m("m2")])])[0];
  const state = excludeModels(emptyState(), { target: "opencode", provider: "h", baseURL: base, models: ["m2"] });
  const p = planTarget(g, { target: "opencode", probe: { status: "offline" }, state });
  assert.deepEqual(p.added.map((x) => x.id), ["m1"]);
});

test("zero models from a live server is a skip, not a cache fallback", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1")])])[0];
  const p = planTarget(g, { target: "opencode", probe: { status: "zero" }, state: emptyState() });
  assert.equal(p.action, "skip");
  assert.equal(p.why, "server reports 0 models");
});

test("an existing target keeps its models and gets only the missing ones", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1", 1), m("m2", 2)])])[0];
  const p = planTarget(g, {
    target: "hermes",
    existing: { id: "h", models: [{ id: "m1", ctx: 10 }], hasKey: true },
    probe: { status: "ok", models: [m("m1", 1), m("m2", 2)] },
    state: emptyState(),
  });
  assert.equal(p.action, "update");
  assert.deepEqual(p.added.map((x) => x.id), ["m2"]);
  assert.deepEqual(p.models.map((x) => x.id), ["m1", "m2"]);
  assert.equal(p.models[0].ctx, 10); // existing value preserved
  assert.equal(p.key.kind, "none"); // hasKey true
});

test("a key-only enrichment is an update without new models", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1")], { key: { kind: "literal", value: "K" } })])[0];
  const p = planTarget(g, {
    target: "opencode",
    existing: { id: "h", models: [{ id: "m1", ctx: null }], hasKey: false },
    probe: { status: "ok", models: [m("m1")] },
    state: emptyState(),
  });
  assert.equal(p.action, "key");
  assert.deepEqual(p.key, { kind: "literal", value: "K" });
});

test("a partly keyed target keeps its keys instead of rewriting them", () => {
  const g = groupSources([src("hermes", "h", base, [m("m1")], { key: { kind: "literal", value: "NEW" } })])[0];
  const p = planTarget(g, {
    target: "hermes",
    existing: { id: "h", models: [{ id: "m1", ctx: null }], hasKey: false, partialKey: true },
    probe: { status: "ok", models: [m("m1")] },
    state: emptyState(),
  });
  assert.equal(p.key.kind, "none");
});

test("a provider with no known models is skipped", () => {
  const g = groupSources([src("hermes", "h", base, [])])[0];
  const p = planTarget(g, { target: "opencode", probe: { status: "offline" }, state: emptyState() });
  assert.equal(p.action, "skip");
  assert.equal(p.why, "no models known");
});

test("dsh refuses a protocol it cannot serve", () => {
  const g = groupSources([src("dsh", "x", base, [], { api: "mystery-protocol" })])[0];
  const p = chooseProtocol(g, "dsh");
  assert.equal(p.ok, false);
  assert.equal(p.why, "unknown protocol");
});
