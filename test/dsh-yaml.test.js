// The dsh provider yaml lib, pure side: parsing the subset it can rewrite,
// refusing the rest, emitting dsh's own style, and surgical splicing that
// leaves everything outside the providers block byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PROVIDER_ID, PATCH_HEADER, dq, dshRefName,
  parseDshSettings, writeDshSettings,
  parseDshPatch, writeDshPatch,
  parseDshStore, setDshStoreRef, deleteDshStoreRef, deleteDshStoreRecord,
} from "../lib/dsh-yaml.js";

const SAMPLE = `ui-onboarding:
  welcomeNoticeVersion: 2026-08-13.1
llm-pi-ai:
  providers:
    m4max:
      displayName: M4 Max
      api: openai-completions
      baseURL: http://192.168.9.58:1234/v1
      models:
        - id: unsloth/qwen3.8-27b
          contextWindow: 262144
        - id: plain name
    openrouter:
      apiKeyEnv: OPENROUTER_API_KEY
      models:
        - id: inclusionai/ling-3.0-flash:free
`;

test("settings: parses providers, keeps values typed", () => {
  const p = parseDshSettings(SAMPLE);
  assert.equal(p.error, null);
  assert.deepEqual(Object.keys(p.providers), ["m4max", "openrouter"]);
  assert.equal(p.providers.m4max.api, "openai-completions");
  assert.equal(p.providers.m4max.models[0].contextWindow, 262144);
  assert.equal(p.providers.m4max.models[1].id, "plain name");
  assert.equal(p.providers.openrouter.models[0].id, "inclusionai/ling-3.0-flash:free");
});

test("settings: writing is byte-identical outside the providers block", () => {
  const p = parseDshSettings(SAMPLE);
  const out = writeDshSettings(SAMPLE, p.providers).text;
  assert.equal(out.slice(0, out.indexOf("llm-pi-ai:")), SAMPLE.slice(0, SAMPLE.indexOf("llm-pi-ai:")));
  const back = parseDshSettings(out);
  assert.deepEqual(back.providers, p.providers, "round-trips unchanged");
});

test("settings: emits dsh's quoting style", () => {
  const out = writeDshSettings(SAMPLE, {
    p: {
      models: [
        { id: "4090", name: "MCP: test" },
        { id: "a/b:free", name: "simple-thing" },
        { id: "true", name: "- leading dash" },
      ],
    },
  }).text;
  assert.match(out, /- id: "4090"/, "number-like ids stay strings");
  assert.match(out, /name: "MCP: test"/, "colon-space forces quotes");
  assert.match(out, /- id: a\/b:free/, "slash and inner colon stay plain");
  assert.match(out, /name: simple-thing/);
  assert.match(out, /- id: "true"/, "bool-like stays a string");
  assert.match(out, /name: "- leading dash"/);
  const back = parseDshSettings(out);
  assert.equal(back.providers.p.models[0].id, "4090");
  assert.equal(back.providers.p.models[0].name, "MCP: test");
  assert.equal(back.providers.p.models[2].id, "true");
});

test("settings: a comment inside the block is refused, not dropped", () => {
  const withComment = SAMPLE.replace("    openrouter:\n", "    # my note\n    openrouter:\n");
  const p = parseDshSettings(withComment);
  assert.match(p.error, /comment/);
  assert.throws(() => writeDshSettings(withComment, {}), /comment/);
});

test("settings: anchors, tags and flow mappings are refused", () => {
  for (const bad of ["api: !!js process.env.X", "api: &anchor vulkan", "limits: {a: 1}"]) {
    const doc = SAMPLE.replace("      api: openai-completions\n", "      " + bad + "\n");
    assert.match(parseDshSettings(doc).error, /provider-sync will not/, bad);
    assert.throws(() => writeDshSettings(doc, {}), /provider-sync will not/);
  }
});

test("settings: a missing section is created, an empty one gets providers", () => {
  const fresh = writeDshSettings("", { p: { api: "openai-completions", models: [{ id: "x" }] } }).text;
  assert.match(fresh, /^llm-pi-ai:\n  providers:\n    p:\n/);
  assert.deepEqual(parseDshSettings(fresh).providers.p.models, [{ id: "x" }]);

  const noProviders = writeDshSettings("ui-onboarding:\n  done: true\nllm-pi-ai:\n", { p: { models: [] } }).text;
  assert.match(noProviders, /llm-pi-ai:\n  providers:\n    p:\n      models: \[\]\n/);
  assert.match(noProviders, /^ui-onboarding:\n  done: true\n/, "the rest survives");

  const empty = writeDshSettings("llm-pi-ai:\n  providers: {}\n", { p: { models: [] } }).text;
  assert.match(empty, /providers:\n    p:\n/);
});

test("settings: a flow-style providers value is refused", () => {
  const doc = "llm-pi-ai:\n  providers: {a: {}}\n";
  assert.throws(() => writeDshSettings(doc, { p: { models: [] } }), /will not rewrite it/);
  // exactly `{}` is what dsh's own writer emits for an empty map: accepted
  const empty = "llm-pi-ai:\n  providers: {}\n";
  assert.match(writeDshSettings(empty, { p: { models: [] } }).text, /providers:\n    p:\n/);
});

test("settings: duplicate or hidden provider sections are never mistaken for a free slot", () => {
  for (const doc of [
    "llm-pi-ai:\n  providers: {}\n'llm-pi-ai':\n  providers: {}\n",
    "llm-pi-ai:\n  'providers': {}\n  providers: {}\n",
    "llm-pi-ai:\n  <<: *base\n",
    "llm-pi-ai:\n  providers: {}\n    lab:\n      apiKeyEnv: KEY\n",
  ]) {
    assert.ok(parseDshSettings(doc).error);
    assert.throws(() => writeDshSettings(doc, { lab: { models: [] } }));
  }
});

const PATCH = `${PATCH_HEADER.join("\n")}

- id: ui-settings
  name: "@deepseek-ai/dsh-ui-settings"
  config:
    theme: dark
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      m4max:
        api: openai-completions
        baseURL: http://192.168.9.58:1234/v1
        models:
          - id: qwen
            contextWindow: 4096
`;

test("patch: finds the llm-pi-ai item and parses its providers", () => {
  const p = parseDshPatch(PATCH);
  assert.equal(p.error, null);
  assert.deepEqual(Object.keys(p.providers), ["m4max"]);
  assert.equal(p.providers.m4max.models[0].id, "qwen");
});

test("patch: rewriting replaces only the providers subtree", () => {
  const p = parseDshPatch(PATCH);
  p.providers.m4max.models.push({ id: "new", contextWindow: 8192 });
  const out = writeDshPatch(PATCH, p.providers).text;
  const cut = (t) => t.slice(0, t.indexOf("    providers:"));
  assert.equal(cut(out), cut(PATCH), "the other item and the header are byte-identical");
  const back = parseDshPatch(out);
  assert.deepEqual(back.providers.m4max.models.map((m) => m.id), ["qwen", "new"]);
  assert.equal(writeDshPatch(out, back.providers).text, out, "re-writing is stable");
});

test("patch: a fresh file gets the item, an empty [] marker is replaced", () => {
  const fresh = writeDshPatch(PATCH_HEADER.join("\n") + "\n", { p: { models: [] } }).text;
  assert.match(fresh, /\n- id: llm-pi-ai\n  name: "@deepseek-ai\/dsh-llm-pi-ai"\n  config:\n    providers:\n      p:\n        models: \[\]\n/);
  assert.match(fresh.split("\n")[0], /^# Your patch layer/, "the header survives");

  const marker = writeDshPatch("# hdr\n[]\n", { p: { models: [{ id: "x" }] } }).text;
  assert.doesNotMatch(marker, /\[\]/);
  assert.equal(parseDshPatch(marker).providers.p.models[0].id, "x");

  const appended = writeDshPatch("- id: other\n  config:\n    a: 1\n", { p: { models: [] } }).text;
  assert.match(appended, /- id: other\n  config:\n    a: 1\n- id: llm-pi-ai\n/);
});

test("patch: disabled is detected and reported", () => {
  const doc = `- id: llm-pi-ai\n  disabled: true\n  config:\n    providers:\n      p:\n        models: []\n`;
  assert.equal(parseDshPatch(doc).disabled, true);
});

test("patch: two llm-pi-ai items are refused as ambiguous", () => {
  const doc = `- id: llm-pi-ai\n  config:\n    providers:\n      a: {}\n- id: llm-pi-ai\n  config:\n    providers:\n      b: {}\n`;
  const p = parseDshPatch(doc);
  assert.match(p.error, /more than one llm-pi-ai patch item/);
  assert.throws(() => writeDshPatch(doc, {}), /more than one/);
});

test("patch: a nested llm-pi-ai inside an insert list is refused", () => {
  const doc = `- id: base\n  insert:\n    - id: llm-pi-ai\n      config:\n        providers: {}\n`;
  assert.match(parseDshPatch(doc).error, /insert: list/);
});

test("patch: a comment after a plain or quoted id stays on the original item", () => {
  for (const id of ["llm-pi-ai", "'llm-pi-ai'", '"llm-pi-ai"']) {
    const doc = PATCH.replace("- id: llm-pi-ai\n", `- id: ${id} # profile's "local" routes\n`);
    const parsed = parseDshPatch(doc);
    assert.equal(parsed.error, null);
    assert.deepEqual(Object.keys(parsed.providers ?? {}), ["m4max"]);
    assert.equal(writeDshPatch(doc, { ...parsed.providers, lab: { models: [] } }).text,
      doc + "      lab:\n        models: []\n");
  }
});

for (const [kind, doc] of [
  ["commented duplicate item", "- id: llm-pi-ai # first\n- id: llm-pi-ai\n"],
  ["duplicate id field", "- id: other\n  id: llm-pi-ai # effective id\n"],
  ["duplicate config", "- id: llm-pi-ai\n  config:\n    providers: {}\n  config:\n    providers: {}\n"],
  ["duplicate providers", "- id: llm-pi-ai\n  config:\n    providers: {}\n    providers: {}\n"],
  ["duplicate route", "- id: llm-pi-ai\n  config:\n    providers:\n      lab:\n        apiKeyEnv: FIRST\n      lab:\n        apiKeyEnv: SECOND\n"],
  ["flow item", "- {id: llm-pi-ai, config: {providers: {}}}\n"],
  ["aliased id", "- id: *plugin\n"],
  ["nested commented id", "- id: base\n  insert:\n    - name: plugin\n      id: llm-pi-ai # live\n"],
  ["mixed empty-list marker", "[]\n- id: llm-pi-ai\n"],
  ["continued id", "- id: llm-pi-ai\n    lab\n"],
  ["inline providers with children", "- id: llm-pi-ai\n  config:\n    providers: {}\n      old:\n        apiKeyEnv: KEY\n"],
  ["anchored route key", "- id: llm-pi-ai\n  config:\n    providers:\n      &owner lab:\n        apiKeyEnv: KEY\n"],
]) {
  test(`patch: ${kind} is refused before appending or replacing providers`, () => {
    assert.ok(parseDshPatch(doc).error);
    assert.throws(() => writeDshPatch(doc, { lab: { models: [] } }));
  });
}

test("patch: comments and exotic values inside the item are refused", () => {
  const commented = PATCH.replace("  name: \"@deepseek-ai/dsh-llm-pi-ai\"\n", "  # live\n  name: \"@deepseek-ai/dsh-llm-pi-ai\"\n");
  assert.match(parseDshPatch(commented).error, /comment/);
  const inlineCfg = PATCH.replace('  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n', '  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config: {}\n');
  assert.match(parseDshPatch(inlineCfg).error, /one line/);
  // a one-line empty providers map is what dsh's own writer produces for no
  // providers — it reads as empty and is expanded to block style on write
  const inlineProv = `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers: {}
`;
  const ip = parseDshPatch(inlineProv);
  assert.equal(ip.error, null);
  assert.deepEqual(ip.providers, {});
  assert.match(writeDshPatch(inlineProv, { p: { models: [] } }).text, /providers:\n      p:\n/);
});

test("store: parses refs and setDshStoreRef adds and replaces", () => {
  const doc = `version: 1
refs:
  M4MAX_API_KEY: sk-abc
  OPENROUTER_API_KEY: "sk-xy: z"
  BLOCK_API_KEY: |
    line one
    line two
`;
  const parsed = parseDshStore(doc);
  assert.equal(parsed.refs.get("M4MAX_API_KEY").value, "sk-abc");
  assert.equal(parsed.refs.get("OPENROUTER_API_KEY").value, "sk-xy: z");
  assert.equal(parsed.refs.get("BLOCK_API_KEY").opaque, true);

  const added = setDshStoreRef(doc, "NEW_API_KEY", "key with spaces").text;
  assert.match(added, /  NEW_API_KEY: key with spaces\n/);
  assert.equal(parseDshStore(added).refs.get("NEW_API_KEY").value, "key with spaces");
  assert.match(added, /M4MAX_API_KEY: sk-abc/, "existing refs untouched");

  const replaced = setDshStoreRef(doc, "M4MAX_API_KEY", "sk-new").text;
  assert.match(replaced, /  M4MAX_API_KEY: sk-new\n/);
  assert.doesNotMatch(replaced, /sk-abc/);

  const overwritten = setDshStoreRef(doc, "BLOCK_API_KEY", "sk-one-line").text;
  assert.doesNotMatch(overwritten, /line one/, "multi-line continuation lines are replaced too");
  assert.equal(parseDshStore(overwritten).refs.get("BLOCK_API_KEY").value, "sk-one-line");

  const fresh = setDshStoreRef("", "A_API_KEY", "sk").text;
  assert.equal(fresh, "version: 1\nrefs:\n  A_API_KEY: sk\n");
});

test("store: a key with a line break is refused", () => {
  assert.throws(() => setDshStoreRef("", "A_API_KEY", "a\nb"), /line break/);
});

test("store: records are read as well as refs", () => {
  const doc = `version: 1
refs:
  A_API_KEY: sk-ref
records:
  llm-pi-ai/openrouter:
    kind: api-key
    key: sk-record
  llm-pi-ai/acme:
    kind: api-key
    env:
      ACME_TOKEN: secret
  llm-pi-ai/oauth-route:
    kind: grant
    payload:
      type: oauth
      token: x
`;
  const { refs, records } = parseDshStore(doc);
  assert.equal(refs.get("A_API_KEY").value, "sk-ref");
  assert.equal(records.get("llm-pi-ai/openrouter").kind, "api-key");
  assert.equal(records.get("llm-pi-ai/openrouter").key, "sk-record");
  assert.deepEqual(records.get("llm-pi-ai/acme").env, ["ACME_TOKEN"]);
  assert.equal(records.get("llm-pi-ai/oauth-route").kind, "grant");
  assert.equal(records.get("llm-pi-ai/oauth-route").key, undefined, "a grant holds no api key");
});

test("store: a record written on one line is not guessed", () => {
  const one = parseDshStore("version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/a: {kind: api-key, key: sk}\n");
  assert.equal(one.records.get("llm-pi-ai/a").opaque, true);
});

test("store: a ref value keeps a trailing comment out of the key", () => {
  const p = parseDshStore("version: 1\nrefs:\n  A_API_KEY: sk-real # the openrouter one\n");
  assert.equal(p.refs.get("A_API_KEY").value, "sk-real");
});

test("store: a new ref joins an existing section at its own indent", () => {
  const wide = setDshStoreRef("version: 1\nrefs:\n    A_API_KEY: sk\n", "B_API_KEY", "sk2").text;
  assert.match(wide, / {4}B_API_KEY: sk2\n/);
  assert.equal(parseDshStore(wide).refs.get("B_API_KEY").value, "sk2", "still a valid mapping");
});

test("store: refs and records coexist when a new ref is added", () => {
  const doc = "version: 1\nrecords:\n  llm-pi-ai/a:\n    kind: api-key\n    key: sk\n";
  const out = setDshStoreRef(doc, "A_API_KEY", "sk2").text;
  assert.match(out, /^version: 1\nrefs:\n  A_API_KEY: sk2\nrecords:\n/m);
  const p = parseDshStore(out);
  assert.equal(p.refs.get("A_API_KEY").value, "sk2");
  assert.equal(p.records.get("llm-pi-ai/a").key, "sk", "the record survived");
});

test("store: an inline empty refs map is expanded, a valued one is refused", () => {
  const out = setDshStoreRef("version: 1\nrefs: {}\n", "A_API_KEY", "sk").text;
  assert.equal(out, "version: 1\nrefs:\n  A_API_KEY: sk\n");
  assert.throws(() => setDshStoreRef("version: 1\nrefs: {B_API_KEY: sk}\n", "A_API_KEY", "sk"),
    /refs: is written on one line/);
});

test("dq quotes anything YAML would read as a non-string", () => {
  assert.equal(dq("http://127.0.0.1:1234/v1"), "http://127.0.0.1:1234/v1");
  assert.equal(dq("m4max"), "m4max");
  assert.equal(dq("4090"), '"4090"');
  assert.equal(dq("true"), '"true"');
  assert.equal(dq("on"), '"on"');
  assert.equal(dq("a: b"), '"a: b"');
  assert.equal(dq("ends:"), '"ends:"');
  assert.equal(dq(""), '""');
});

test("dshRefName follows dsh's own ID_upper_API_KEY convention", () => {
  assert.equal(dshRefName("m4max"), "M4MAX_API_KEY");
  assert.equal(dshRefName("ivan3090-lan"), "IVAN3090_LAN_API_KEY");
  assert.equal(dshRefName("my.provider v2"), "MY_PROVIDER_V2_API_KEY");
  assert.equal(dshRefName("4090"), "_4090_API_KEY");
  assert.equal(dshRefName("üü"), "PROVIDER_API_KEY");
});

test("PROVIDER_ID matches the loader entry dsh itself writes", () => {
  assert.equal(PROVIDER_ID, "llm-pi-ai");
});

test("store deletion removes one ref and leaves every other line alone", () => {
  const text = "version: 1\nrefs:\n  A_API_KEY: sk-a\n  B_API_KEY: sk-b\n";
  const out = deleteDshStoreRef(text, "A_API_KEY");
  assert.equal(out.removed, true);
  assert.equal(out.text, "version: 1\nrefs:\n  B_API_KEY: sk-b\n");
  assert.equal(deleteDshStoreRef(out.text, "A_API_KEY").removed, false);
});

test("store deletion never splits an opaque multi-line value", () => {
  const text = "version: 1\nrefs:\n  A_API_KEY: |\n    line one\n    line two\n  B_API_KEY: sk-b\n";
  const out = deleteDshStoreRef(text, "A_API_KEY");
  assert.equal(out.text, "version: 1\nrefs:\n  B_API_KEY: sk-b\n");
  assert.match(out.text, /B_API_KEY: sk-b/);
});

test("store record deletion removes the whole block and keeps its neighbours", () => {
  const text = `version: 1
refs:
  A_API_KEY: sk-a
records:
  llm-pi-ai/one:
    kind: api-key
    key: sk-one
  llm-pi-ai/two:
    kind: grant
`;
  const out = deleteDshStoreRecord(text, "llm-pi-ai/one");
  assert.equal(out.removed, true);
  assert.doesNotMatch(out.text, /llm-pi-ai\/one/);
  assert.match(out.text, /llm-pi-ai\/two:\n    kind: grant/);
  assert.equal(deleteDshStoreRecord(out.text, "llm-pi-ai/one").removed, false);
});

test("an inline record body is refused, not partially deleted", () => {
  assert.throws(() => deleteDshStoreRecord("records:\n  llm-pi-ai/x: {kind: grant}\n", "llm-pi-ai/x"),
    /written on one line/);
});

test("credential edits locate quoted keys and skip key-like lines inside another secret", () => {
  const doc = "version: 1\nrefs:\n  MULTI: |\n    NESTED: literal data\n  'QUOTED_KEY': first\n";
  assert.equal(parseDshStore(doc).refs.get("QUOTED_KEY")?.value, "first");
  assert.equal(deleteDshStoreRef(doc, "NESTED").removed, false);
  const added = setDshStoreRef(doc, "NESTED", "stored").text;
  assert.match(added, /  MULTI: \|\n    NESTED: literal data\n/);
  assert.equal(parseDshStore(added).refs.get("NESTED").value, "stored");
  assert.doesNotMatch(deleteDshStoreRef(added, "QUOTED_KEY").text, /QUOTED_KEY/);
});

test("the last credential in a section leaves an empty mapping and surrounding comments intact", () => {
  const doc = "version: 1\nrefs: # keys\n  KEY: value\n# sign-ins\nrecords: {}\n";
  assert.equal(deleteDshStoreRef(doc, "KEY").text, "version: 1\nrefs: {} # keys\n# sign-ins\nrecords: {}\n");
});

test("a nested grant payload is not the record's credential dependency map", () => {
  const doc = "version: 1\nrecords:\n  llm-pi-ai/lab:\n    kind: grant\n    payload:\n      env:\n        PRIVATE_KEY: data\n";
  assert.deepEqual(parseDshStore(doc).records.get("llm-pi-ai/lab").env, []);
});

test("a quoted credential can have a comment that contains quotes", () => {
  const doc = 'version: 1\nrefs:\n  KEY: "value # inside" # "account"\n';
  assert.equal(parseDshStore(doc).refs.get("KEY").value, "value # inside");
});

test("an opaque record prevents edits without hiding a readable sibling sign-in", () => {
  const doc = "version: 1\nrecords:\n  other-scope/other: {kind: grant}\n  llm-pi-ai/lab:\n    kind: api-key\n    key: fixture\n";
  const parsed = parseDshStore(doc);
  assert.equal(parsed.records.get("llm-pi-ai/lab")?.key, "fixture");
  assert.ok(parsed.error);
  assert.throws(() => setDshStoreRef(doc, "KEY", "value"));
});
