// Only a complete model listing may replace a harness's cached catalog.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { probe, probeDsh, probeDshCached, fetchModels } from "../bin/provider-sync.js";
import { runCliAsyncP } from "./helpers.js";

async function endpoint(t, respond) {
  const server = http.createServer((req, res) => {
    const [status, body] = respond(new URL(req.url, "http://localhost"), req.headers);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

function homeWith(t, files) {
  const home = mkdtempSync(path.join(tmpdir(), "ps-listing-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    writeFileSync(path.join(home, file), text);
  }
  return home;
}

test("a 200 with no LM Studio listing falls through to the valid OpenAI list", async (t) => {
  const base = await endpoint(t, (u) => [200, u.pathname === "/v1/models" ? { data: [{ id: "real" }] } : {}]);
  const pr = await probe(base, null);
  assert.equal(pr.kind, "openai");
  assert.deepEqual((await fetchModels(pr, base, null)).map((m) => m.id), ["real"]);
});

for (const [server, route, body] of [
  ["LM Studio", "/api/v0/models", { data: [{ name: "no-id" }] }],
  ["OpenAI", "/v1/models", [{ id: "first" }, { id: "   " }]],
  ["OpenAI with an unfinished page", "/v1/models", { data: [{ id: "first" }], has_more: true }],
]) {
  test(`a malformed or incomplete ${server} listing is not authoritative`, async (t) => {
    const base = await endpoint(t, (u) => u.pathname === route ? [200, body] : [404, {}]);
    assert.equal((await probe(base, null)).kind, "offline");
  });
}

test("an Unsloth error object is not an authoritative empty /v1/models", async (t) => {
  const base = await endpoint(t, (u) => [200, u.pathname === "/openapi.json"
    ? { info: { title: "Unsloth UI" } } : { error: "loading" }]);
  const pr = await probe(base, null);
  await assert.rejects(() => fetchModels(pr, base, null), /listing|models/i);
});

test("add recognizes a dsh OpenAI listing at the exact base URL and keeps that working URL", async (t) => {
  const base = await endpoint(t, (u) => u.pathname === "/models"
    ? [200, { data: [{ id: "local", contextWindow: 2048 }] }] : [404, {}]);
  const home = homeWith(t, {});
  await runCliAsyncP(home, ["add", "route", base, "--target", "dsh"]);
  const doc = readFileSync(path.join(home, ".dsh/settings.yaml"), "utf8");
  assert.match(doc, /api: openai-completions/);
  assert.ok(doc.includes(`baseURL: ${base}\n`));
  assert.match(doc, /- id: local\n\s+contextWindow: 2048/);
});

test("mesh prefers a verified exact-base OpenAI listing to dsh's stale fallback catalog", async (t) => {
  const base = await endpoint(t, (u) => u.pathname === "/models"
    ? [200, { models: { live: { contextWindow: 4096 } } }] : [404, {}]);
  const home = homeWith(t, {
    ".hermes/config.yaml": "providers:\n",
    ".dsh/settings.yaml": `llm-pi-ai:\n  providers:\n    local:\n      baseURL: ${base}\n      api: openai-completions\n      models:\n        - id: stale\n`,
  });
  await runCliAsyncP(home, ["sync", "--target", "hermes", "--apply"]);
  const doc = readFileSync(path.join(home, ".hermes/config.yaml"), "utf8");
  assert.match(doc, /live:\n\s+context_length: 4096/);
  assert.doesNotMatch(doc, /stale/);
});

test("a cached Gemini listing is bound to the exact API path", async (t) => {
  const base = await endpoint(t, (u) => [200, { models: [{ name: u.pathname === "/models" ? "models/root" : "models/v1" }] }]);
  const root = await probeDshCached(base, "google-generative-ai", null);
  const v1 = await probeDshCached(`${base}/v1`, "google-generative-ai", null);
  assert.deepEqual(root.specs.map((m) => m.id), ["root"]);
  assert.deepEqual(v1.specs.map((m) => m.id), ["v1"]);
});

for (const [api, route, body] of [
  ["openai-responses", "/models", { models: {} }],
  ["anthropic-messages", "/v1/models", { data: [], has_more: false }],
  ["google-generative-ai", "/models", { models: [] }],
]) {
  test(`an explicitly empty ${api} listing is still authoritative`, async (t) => {
    const base = await endpoint(t, (u) => u.pathname === route ? [200, body] : [404, {}]);
    const pr = await probeDsh(base, api, null);
    assert.deepEqual(await fetchModels(pr, base, null), []);
  });
}

for (const [api, route, reason, body] of [
  ["openai-responses", "/models", "non-object map value", { models: { first: {}, other: "not a model" } }],
  ["anthropic-messages", "/v1/models", "numeric id", { data: [{ id: "first" }, { id: 21 }] }],
  ["google-generative-ai", "/models", "empty normalized id", { models: [{ name: "models/first" }, { name: "models/" }] }],
  ["google-generative-ai", "/models", "malformed generation methods", { models: [{ name: "models/first", supportedGenerationMethods: [null] }] }],
]) {
  test(`a ${api} listing with a ${reason} is rejected in full`, async (t) => {
    const base = await endpoint(t, (u) => u.pathname === route ? [200, body] : [404, {}]);
    assert.equal((await probeDsh(base, api, null)).kind, "offline");
  });
}

test("Gemini pagination preserves query auth and encodes the opaque nextPageToken", async (t) => {
  const token = "page&2/+==";
  const base = await endpoint(t, (u) => {
    if (u.searchParams.get("key") !== "fixture") return [403, {}];
    if (!u.searchParams.has("pageToken")) return [200, { models: [], nextPageToken: token }];
    if (u.searchParams.get("pageToken") !== token) return [400, {}];
    return [200, { models: [{ name: "models/later", inputTokenLimit: 8192 }] }];
  });
  const pr = await probeDsh(base, "google-generative-ai", "fixture");
  assert.deepEqual(pr.specs, [{ id: "later", ctx: 8192, input: null }]);
});

test("Anthropic pagination follows after_id and returns overlapping models only once", async (t) => {
  const base = await endpoint(t, (u, headers) => {
    if (headers["x-api-key"] !== "fixture" || !headers["anthropic-version"] || !u.searchParams.has("limit"))
      return [401, {}];
    if (!u.searchParams.has("after_id")) return [200, { data: [{ id: "first" }], has_more: true, last_id: "cursor/1+" }];
    if (u.searchParams.get("after_id") !== "cursor/1+") return [400, {}];
    return [200, { data: [{ id: "first" }, { id: "later", context_window: 8192 }], has_more: false }];
  });
  const pr = await probeDsh(base, "anthropic-messages", "fixture");
  assert.deepEqual(pr.specs.map((m) => [m.id, m.ctx]), [["first", null], ["later", 8192]]);
});

test("add does not switch protocols after recognizing an incomplete Anthropic listing", async (t) => {
  const base = await endpoint(t, (u, headers) => {
    if (u.pathname === "/v1/models" && headers["anthropic-version"]) return u.searchParams.has("after_id")
      ? [503, {}] : [200, { data: [{ id: "first" }], has_more: true, last_id: "first" }];
    if (u.pathname === "/models") return [200, { models: [{ name: "models/unrelated" }] }];
    return [404, {}];
  });
  const original = `llm-pi-ai:\n  providers:\n    local:\n      baseURL: ${base}\n      api: anthropic-messages\n      models:\n        - id: still-cached\n`;
  const home = homeWith(t, { ".dsh/settings.yaml": original });
  await assert.rejects(() => runCliAsyncP(home, ["add", "local", base, "--target", "dsh"]), /503|incomplete/i);
  assert.equal(readFileSync(path.join(home, ".dsh/settings.yaml"), "utf8"), original);
});

for (const [reason, api, page] of [
  ["HTTP failure", "google-generative-ai", (n) => n === 1
    ? [200, { models: [{ name: "models/first" }], nextPageToken: "page2" }] : [503, {}]],
  ["malformed continuation", "anthropic-messages", (n) => n === 1
    ? [200, { data: [{ id: "first" }], has_more: true, last_id: "first" }] : [200, {}]],
  ["missing completion flag on an Anthropic continuation", "anthropic-messages", (n) => n === 1
    ? [200, { data: [{ id: "first" }], has_more: true, last_id: "first" }] : [200, { data: [{ id: "second" }] }]],
  ["repeated token", "google-generative-ai", () => [200, { models: [{ name: "models/first" }], nextPageToken: "loop" }]],
  ["missing cursor", "anthropic-messages", () => [200, { data: [{ id: "first" }], has_more: true }]],
  ["invalid has_more", "anthropic-messages", () => [200, { data: [{ id: "first" }], has_more: "yes" }]],
]) {
  test(`sync --apply leaves the whole catalog alone after ${reason}`, async (t) => {
    let requests = 0;
    const base = await endpoint(t, () => ++requests < 4 ? page(requests) : [500, {}]);
    const original = `llm-pi-ai:\n  providers:\n    local:\n      baseURL: ${base}\n      api: ${api}\n      models:\n        - id: still-cached\n`;
    const home = homeWith(t, { ".dsh/settings.yaml": original });
    const out = await runCliAsyncP(home, ["sync", "--target", "dsh", "--apply"]);
    assert.equal(readFileSync(path.join(home, ".dsh/settings.yaml"), "utf8"), original);
    assert.match(out, /skipped|ERROR/);
    assert.ok(requests < 4, "a stalled continuation must stop at the repeated cursor");
  });
}
