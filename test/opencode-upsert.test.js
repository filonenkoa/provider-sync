import { test } from "node:test";
import assert from "node:assert/strict";
import { upsertOpencodeProvider } from "../bin/provider-sync.js";

test("legacy: writes options and preserves user fields", () => {
  const cfg = { provider: { mm: { name: "Old", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://old/v1", foo: "bar" }, models: {} } } };
  const r = upsertOpencodeProvider(cfg, {
    id: "mm", name: "MM", base: "http://new/v1",
    models: { m1: { name: "m1" } }, key: "K1",
  });
  assert.equal(r.shape, "legacy");
  assert.equal(r.entry, cfg.provider.mm);
  assert.equal(cfg.provider.mm.options.baseURL, "http://new/v1");
  assert.equal(cfg.provider.mm.options.foo, "bar");
  assert.equal(cfg.provider.mm.options.apiKey, "K1");
  assert.deepEqual(cfg.provider.mm.models, { m1: { name: "m1" } });
});

test("native: writes package/settings and preserves user fields", () => {
  const cfg = { providers: { mm: { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "http://old/v1", foo: "bar" }, models: {} } } };
  const r = upsertOpencodeProvider(cfg, {
    id: "mm", name: "MM", base: "http://new/v1", models: { m1: { name: "m1" } },
  });
  assert.equal(r.shape, "native");
  assert.equal(cfg.providers.mm.package, "@opencode/ai/providers/openai-compatible");
  assert.equal(cfg.providers.mm.settings.baseURL, "http://new/v1");
  assert.equal(cfg.providers.mm.settings.foo, "bar");
});

test("a new id follows the requested default shape", () => {
  const legacy = { provider: {} };
  upsertOpencodeProvider(legacy, { id: "n", name: "N", base: "http://h/v1", models: { m: {} } }, { shape: "native" });
  assert.ok(legacy.providers.n);
  assert.equal(legacy.provider.n, undefined);
});

test("an omitted key never replaces an existing one", () => {
  const cfg = { provider: { mm: { options: { apiKey: "OLD" }, models: {} } } };
  upsertOpencodeProvider(cfg, { id: "mm", name: "MM", base: "http://h/v1", models: {} });
  assert.equal(cfg.provider.mm.options.apiKey, "OLD");
});

test("updating a provider with an inherited package does not change its runtime", () => {
  for (const section of ["provider", "providers"]) {
    const cfg = { [section]: { anthropic: { name: "Claude" } } };
    upsertOpencodeProvider(cfg, { id: "anthropic", base: "http://proxy/v1", models: {} });
    assert.equal(cfg[section].anthropic.package, undefined);
    assert.equal(cfg[section].anthropic.npm, undefined);
  }
});

test("an env reference is stored verbatim", () => {
  const cfg = { provider: {} };
  upsertOpencodeProvider(cfg, { id: "mm", name: "MM", base: "http://h/v1", models: {}, key: "{env:MM_KEY}" });
  assert.equal(cfg.provider.mm.options.apiKey, "{env:MM_KEY}");
});
