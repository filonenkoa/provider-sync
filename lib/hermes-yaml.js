// Hermes provider YAML — pure functions only: no fs, no http, no state.
// Everything here is line-based on purpose. The config belongs to the user, so
// comments, blank lines and untouched sections must survive byte for byte.

// Compare the URL the HTTP client actually uses, including its nondefault
// port and case-sensitive path and query. Only the loopback alias and the
// conventional trailing slash or /v1 are interchangeable across harnesses.
export function normUrl(base) {
  if (typeof base !== "string" || !base) return "";
  let url;
  try { url = new URL(base); } catch { return base; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return base;
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/+v1$/, "");
  // URL serializes a root path as "/"; omit it without touching the suffix.
  return url.href.replace(/^(https?:\/\/[^/]+)\/(?=[?#]|$)/, "$1");
}
// a plain YAML scalar is not necessarily a string: 123, 1.5, true, yes, on, off,
// null and ~ all resolve to a number/bool/null, which would turn a model id key
// into something Hermes cannot look up. Quote anything ambiguous; JSON quoting
// is always valid YAML, so over-quoting is harmless.
const YAML_BOOL = /^(?:true|false|y|n|yes|no|on|off)$/i;
const YAML_NULL = /^(?:~|null)$/i;
const YAML_NUM = /^[-+]?(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:[eE][-+]?\d+)?$/;
const YAML_ODD = /^[-+]?(?:\.(?:inf|nan)|0x[\da-f_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?::[0-5]?\d)+(?:\.[\d_]*)?)$/i;
const YAML_DATE = /^\d{4}-\d{1,2}-\d{1,2}(?:$|[Tt ])/;
const resolvesToNonString = (s) => YAML_BOOL.test(s) || YAML_NULL.test(s) || YAML_NUM.test(s) || YAML_ODD.test(s) || YAML_DATE.test(s);
// Keep ordinary names, URLs and model ids readable. JSON escapes most control
// characters; also escape the line breaks and non-printables YAML treats specially.
export function yq(value) {
  const s = String(value);
  if (/^[A-Za-z0-9_.-][A-Za-z0-9_.@/ +():?&=%-]*$/.test(s) && s === s.trim()
    && !/^(?:-|---|\.\.\.)(?: |$)|:(?: |$)/.test(s) && !resolvesToNonString(s)) return s;
  return JSON.stringify(s).replace(/[\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]/g, (c) =>
    "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}
export const ind = (n) => " ".repeat(n);
const indentOf = (l) => l.length - l.trimStart().length;
const isComment = (line) => line.trimStart().startsWith("#");
const isTrivia = (line) => !line.trim() || isComment(line);

// Only content lines establish YAML indentation. Include internal comments in
// the range but leave trailing comments and blank lines outside a splice.
function nestedEnd(lines, idx, parentInd, limit = lines.length, indentless = false) {
  let end = idx + 1;
  for (let k = end; k < limit; k++) {
    const line = lines[k];
    if (isTrivia(line)) continue;
    const indent = indentOf(line);
    const sequenceItem = indentless && /^-(?:[ \t]|$)/.test(line.slice(indent));
    if (indent < parentInd || (indent === parentInd && !sequenceItem)) break;
    end = k + 1;
  }
  return end;
}
const quotedScalar = /^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*')/;

// Keep the spacing before an inline comment when replacing its scalar. A hash
// in a quoted scalar, or one not separated from a plain scalar, is literal.
function scalarComment(raw) {
  if (!raw.includes("#")) return "";
  const text = raw.trimStart();
  const quoted = text.match(quotedScalar);
  const tail = quoted ? text.slice(quoted[0].length) : raw;
  return tail.match(/(?:^|[ \t]+)#.*$/)?.[0] || "";
}
const scalarText = (raw) => raw.slice(0, raw.length - scalarComment(raw).length).trim();

// Translate YAML-only escapes to JSON escapes, one escape at a time: "\\x41"
// is a literal backslash followed by x41. PyYAML uses \x and \U for Unicode.
const yamlEscapes = {
  0: "\\u0000", a: "\\u0007", v: "\\u000b", e: "\\u001b", " ": " ", "\t": "\\t",
  N: "\\u0085", _: "\\u00a0", L: "\\u2028", P: "\\u2029",
};
export function deq(raw) {
  const s = scalarText(raw);
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      const json = s.replace(/\\(?:x([\da-fA-F]{2})|U([\da-fA-F]{8})|(.))/g, (escape, byte, wide, ch) => {
        if (byte) return "\\u00" + byte;
        if (wide) return JSON.stringify(String.fromCodePoint(parseInt(wide, 16))).slice(1, -1);
        return yamlEscapes[ch] ?? escape;
      });
      return JSON.parse(json);
    } catch { return s; }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

// Find the separator after the whole key: ids may contain colons, even ": "
// inside a quoted key. Flow maps also accept JSON's `"key":value` spelling.
function keyValue(text) {
  const quoted = text.match(quotedScalar);
  if (quoted) {
    const rest = text.slice(quoted[0].length).match(/^\s*:\s*(.*)$/);
    return rest ? { key: deq(quoted[0]), value: rest[1] } : null;
  }
  const pair = text.match(/^(.+?):(?:[ \t]+(.*))?$/);
  return pair ? { key: pair[1].trimEnd(), value: pair[2] ?? "" } : null;
}
// Split only at the outer collection's commas. Quotes start a quoted scalar
// at the beginning of a node; inside a plain scalar (Bob's model) they are data.
function flowParts(text, open) {
  const t = String(text).trim();
  if (!t.startsWith(open) || /[\r\n]/.test(t)) return null;
  const closers = [open === "[" ? "]" : "}"];
  const parts = [];
  let start = 1, token = "start";
  for (let i = 1; i < t.length; i++) {
    const c = t[i];
    if (c === " " || c === "\t") continue;
    if (c === ":" && (token === "closed" || /[ \t]/.test(t[i + 1]))) {
      token = "start";
      continue;
    }
    if (c === "," || c === "]" || c === "}") {
      if (closers.length === 1) {
        const part = t.slice(start, i).trim();
        if (part) parts.push(part);
        else if (c === ",") return null;
        start = i + 1;
      }
      if (c === ",") { token = "start"; continue; }
      if (c !== closers.pop()) return null;
      if (!closers.length) return /^(?:[ \t]+#.*)?$/.test(t.slice(i + 1)) ? parts : null;
      token = "closed";
      continue;
    }
    if (token === "closed" || (c === "#" && (token === "start" || /[ \t]/.test(t[i - 1])))) return null;
    if (token === "start" && (c === "!" || c === "&")) {
      // A tag or anchor can precede a quoted scalar without starting its text.
      const property = t.slice(i).match(/^(?:!<[^>\s]+>|[!&][^\s,[\]{}]*)(?=[ \t])/);
      if (property) { i += property[0].length - 1; continue; }
    }
    if (c === "{" || c === "[") {
      closers.push(c === "[" ? "]" : "}");
      token = "start";
    } else if (token === "start" && (c === '"' || c === "'")) {
      const quoted = t.slice(i).match(quotedScalar);
      if (!quoted) return null;
      i += quoted[0].length - 1;
      token = "closed";
    } else {
      token = "plain";
    }
  }
  return null;
}

export function parseFlowMap(text) {
  return flowParts(text, "{")?.map(keyValue).filter(Boolean) ?? null;
}

// Keep the raw spelling of each element; callers reading scalar ids use deq.
export function parseFlowList(text) {
  return flowParts(text, "[");
}

// Read direct children only: a nested `options.provider` does not select a
// route. A line index lets a block-form fallback list be read in place.
function* routingFields(lines, start, end, indent = null) {
  for (let i = start; i < end; i++) {
    if (isTrivia(lines[i])) continue;
    const level = indentOf(lines[i]);
    indent ??= level;
    if (level !== indent) continue;
    const pair = keyValue(lines[i].slice(indent));
    if (pair) yield { ...pair, line: i };
  }
}

function fallbackRoutes(lines, header, value) {
  const rows = [];
  const add = (item, children = []) => {
    const first = keyValue(item);
    const fields = parseFlowMap(item) ?? [first, ...children];
    const row = { provider: first || item.startsWith("{") ? null : deq(item), model: null };
    for (const field of fields)
      if (field && (field.key === "provider" || field.key === "model")) row[field.key] = deq(field.value);
    if (row.provider) rows.push(row);
  };
  const flow = parseFlowList(value);
  if (flow) {
    for (const item of flow) add(item);
  } else if (header != null && !scalarText(value)) {
    const end = nestedEnd(lines, header, indentOf(lines[header]), lines.length, true);
    for (let i = header + 1; i < end; i++) {
      if (isTrivia(lines[i])) continue;
      const m = /^( *)(-(?:[ \t]+|$))(.*)$/.exec(lines[i]);
      if (!m) continue;
      const next = nestedEnd(lines, i, m[1].length, end);
      const fieldIndent = m[3] ? m[1].length + m[2].length : null;
      add(m[3], routingFields(lines, i + 1, next, fieldIndent));
      i = next - 1;
    }
  }
  return rows;
}

// These sections route Hermes requests. `remove` can report a dangling
// reference, but must never edit either the selection or the fallback chain.
export function hermesRoutingRefs(text) {
  const lines = text.split(/\r?\n/);
  const out = { provider: null, defaultModel: null, fallbacks: [] };
  for (const root of routingFields(lines, 0, lines.length, 0)) {
    if (root.key === "fallback_providers")
      for (const row of fallbackRoutes(lines, root.line, root.value)) out.fallbacks.push({ ...row, path: root.key });
    if (root.key !== "model") continue;
    const end = nestedEnd(lines, root.line, 0);
    const fields = parseFlowMap(root.value) ?? routingFields(lines, root.line + 1, end);
    for (const { key, value, line } of fields) {
      if (key === "provider") out.provider = deq(value);
      if (key === "default") out.defaultModel = deq(value);
      if (key === "fallback_providers") {
        for (const row of fallbackRoutes(lines, line, value)) out.fallbacks.push({ ...row, path: "model.fallback_providers" });
      }
    }
  }
  return out;
}

// Hermes v12 accepts both spellings of its endpoint/default-model fields.
// Keep the normalized names internal, but remember which spelling the file
// used so a write never turns `api` into `base_url` (or the reverse).
const FIELD_TARGETS = {
  name: "name",
  base_url: "base_url", api: "base_url", url: "base_url",
  api_key: "api_key", key_env: "key_env", api_key_env: "key_env", key_cmd: "key_cmd",
  model: "model", default_model: "model",
  models_discovered: "modelsDiscovered",
  discover_models: "discoverModels",
  free_only: "freeOnly",
  enabled: "enabled",
  transport: "transport", api_mode: "transport",
};
const FIELD_NAMES = Object.keys(FIELD_TARGETS).join("|");
const fieldLine = new RegExp("^(" + FIELD_NAMES + "):(?:\\s+(.*))?$");
const aliasOrder = { base_url: ["api", "url", "base_url"], model: ["default_model", "model"] };
const boolValue = (v) => /^(true|yes|1|on)$/i.test(v);
function assignField(entry, field, raw) {
  const target = FIELD_TARGETS[field];
  if (!target) return false;
  const v = deq(raw);
  if (target === "base_url" || target === "model") {
    const source = target === "base_url" ? "baseField" : "modelField";
    const order = aliasOrder[target];
    // Hermes tries nonempty values first. Within each group the spelling,
    // never the order of lines in the file, determines the field to write.
    const value = YAML_NULL.test(scalarText(raw)) ? "" : v;
    if (!value && entry[target]) return true;
    if (entry[source] && !!value === !!entry[target] && order.indexOf(field) > order.indexOf(entry[source])) return true;
    entry[target] = value;
    entry[source] = field;
  } else if (target === "key_env") { entry.key_env = v; entry.keyEnvField = field; }
  else if (target === "enabled") entry.enabled = !/^(false|no|0|off)$/i.test(v);
  else if (target === "modelsDiscovered" || target === "discoverModels" || target === "freeOnly") entry[target] = boolValue(v);
  else entry[target] = v;
  return true;
}
// models inside a flow entry: {m1: {context_length: 4096}, m2: {}}
function flowModels(value) {
  const pairs = parseFlowMap(value);
  if (!pairs) return { models: [], ok: false };
  const models = [];
  for (const { key, value: v } of pairs) {
    const inner = parseFlowMap(v);
    if (!inner) return { models, ok: false }; // a shape we must not rewrite blindly
    let ctx = null, extra = false;
    for (const f of inner) {
      if (f.key === "context_length") ctx = parseInt(f.value);
      else extra = true;
    }
    models.push({ id: key, ctx, extra });
  }
  return { models, ok: true };
}

// PyYAML commonly writes an indentless sequence: model dashes at the same
// indentation as `models:` still belong to that field, up to its next sibling.
function readEntryModels(entry, lines, idx, raw) {
  const inline = scalarText(raw);
  if (inline && !/^(?:\{\s*\}|\[\s*\])$/.test(inline)) return '"models:" has an inline value provider-sync will not rewrite';
  entry.modelsIdx = idx;
  entry.blockEnd = idx + 1;
  if (inline) {
    entry.modelsShape = inline.startsWith("[") ? "list" : "map";
    return null;
  }
  const fi = entry.fldInd;
  const end = nestedEnd(lines, idx, fi, entry.end, true);
  if (lines.slice(idx + 1, end).some(isComment)) return 'a comment inside "models:" would be lost on rewrite';
  entry.blockEnd = end;
  const { shape, mdlInd, ctxInd } = modelsLayout(lines, idx + 1, end, fi);
  Object.assign(entry, { modelsShape: shape, mdlInd, ctxInd });
  const models = shape === "list"
    ? parseModelsList(lines, idx + 1, end, mdlInd)
    : parseModelsBlock(lines, idx + 1, end, mdlInd, ctxInd);
  if (!models) return '"models:" contains a model row provider-sync cannot read in full';
  entry.models = models;
  return null;
}

// Field writers replace a single line. A continuation or nested collection
// must never be left behind as part of the new endpoint, credential or default.
function scalarProblem(lines, idx, entry, field) {
  if (nestedEnd(lines, idx, entry.fldInd, entry.end, true) > idx + 1)
    return `"${field}:" has a multiline or nested value provider-sync will not rewrite`;
  return null;
}

export function parseHermes(text) {
  const lines = text.split(/\r?\n/);
  const header = /^custom_providers:(?=\s|$)/;
  const start = lines.findIndex((l) => header.test(l));
  if (start < 0) return null;
  const refuse = (error) => ({ lines, entries: [], unparsedEntries: [], error });
  if (lines.some((l, i) => i > start && header.test(l)))
    return refuse("custom_providers: appears more than once — provider-sync will not rewrite it");
  const rootValue = scalarText(lines[start].slice("custom_providers:".length));
  const inlineEmpty = /^\[\s*\]$/.test(rootValue);
  if (rootValue && !inlineEmpty)
    return refuse("custom_providers: has a value on the same line — provider-sync will not rewrite it");
  const entries = [];
  const unparsedEntries = [];
  let listInd = null;
  let dashes = 0; // list items we could not parse — appending next to them would corrupt the yaml
  let i = start + 1;
  while (i < lines.length) {
    const m = lines[i].match(/^( *)- +(.*)$/);
    if (!m) {
      if (lines[i].trim() === "" || lines[i].trimStart().startsWith("#")) { i++; continue; }
      if (/^\S/.test(lines[i])) break;
      if (inlineEmpty) return refuse("custom_providers: has fields after an inline list");
      i++; continue;
    }
    if (inlineEmpty) return refuse("custom_providers: has entries after an inline list");
    const li = m[1].length;
    if (listInd === null) listInd = li;
    if (li > listInd) { i++; continue; } // a list nested inside the previous entry
    if (li < listInd) break; // the custom_providers list ended
    // an entry may start with any field — editors and other tools sort fields
    // alphabetically (base_url/api_key first); name is read from wherever it is
    const e2 = nestedEnd(lines, i, li);
    // The first field starts after the dash and its spaces. In particular its
    // children are not sibling fields when the dash itself introduces `models:`.
    const firstInd = lines[i].length - m[2].length;
    let fi = firstInd;
    if (!/^models:(?=\s|$)/.test(m[2])) {
      // Some old files indent the following fields more than the first key.
      // Keep reading them (list reports these; add refuses to append there).
      const next = lines.slice(i + 1, e2).find((l) => !isTrivia(l));
      if (next && keyValue(next.trimStart())) fi = indentOf(next);
    }
    // a flow entry ("- {name: x, base_url: y}") is read but never rewritten:
    // our surgical edits are indent based and cannot patch inside braces
    if (m[2].trim().startsWith("{")) {
      const pairs = parseFlowMap(m[2].trim()) || [];
      const entry = {
        idx: i, end: e2, name: null, flow: true, listInd: li, fldInd: li + 2, mdlInd: li + 4, ctxInd: li + 6,
        base_url: null, baseField: null, api_key: null, key_env: null, keyEnvField: null, model: null, modelField: null,
        modelsIdx: -1, blockEnd: -1, models: [], modelsOk: false, modelsDiscovered: false,
        modelsShape: "map", enabled: true, section: "custom_providers",
      };
      for (const { key, value } of pairs) {
        if (key === "models") { const r = flowModels(value); entry.models = r.models; entry.modelsOk = r.ok; }
        else assignField(entry, key, value);
      }
      if (!entry.name) entry.name = entry.base_url || `unnamed (line ${i + 1})`;
      entries.push(entry);
      i = e2;
      continue;
    }
    // the dash line itself may carry the first field, e.g. "- base_url: ...";
    // only known provider fields count — an unknown key is still "not understood"
    if (!fieldLine.test(m[2]) && !/^models:(?=\s|$)/.test(m[2])) { dashes++; i = e2; continue; }
    const entry = {
      idx: i, end: e2, name: null, listInd: li, fldInd: fi, mdlInd: fi + 2, ctxInd: fi + 4,
      base_url: null, baseField: null, api_key: null, key_env: null, keyEnvField: null, model: null, modelField: null,
      modelsIdx: -1, blockEnd: -1, models: [], modelsDiscovered: false, modelsShape: "map", modelsOk: true,
      enabled: true, section: "custom_providers",
    };
    let note = null;
    for (let k = i; k < e2; k++) {
      if (k !== i && indentOf(lines[k]) !== fi) continue;
      const field = k === i ? m[2] : lines[k].slice(fi);
      let problem;
      if (/^models:(?=\s|$)/.test(field)) {
        problem = readEntryModels(entry, lines, k, field.slice("models:".length));
      } else {
        const fm = field.match(fieldLine);
        if (!fm) continue; // unknown fields are left untouched
        problem = scalarProblem(lines, k, entry, fm[1]);
        if (!problem) assignField(entry, fm[1], fm[2] ?? "");
      }
      if (problem && !note) note = `custom_providers: line ${k + 1}: ${problem}`;
    }
    // display code expects a name; fall back to the base URL, then to the line number
    if (!entry.name) entry.name = entry.base_url || `unnamed (line ${i + 1})`;
    if (!note) entries.push(entry);
    else {
      dashes++;
      unparsedEntries.push({ key: entry.name, idx: i, note });
    }
    i = e2;
  }
  const li = listInd ?? 2;
  return { lines, entries, start, inlineEmpty, listInd: li, fldInd: entries[0]?.fldInd ?? li + 2, listEnd: i, unparsed: dashes, unparsedEntries, eol: text.includes("\r\n") ? "\r\n" : "\n", section: "custom_providers" };
}

export function parseModelsBlock(lines, a, b, mdl, ctx) {
  const models = [];
  const ctxRe = new RegExp("^ {" + ctx + "}context_length:\\s*(\\d+)(?:[ \\t]+#.*)?\\s*$");
  let i = a;
  while (i < b) {
    const l = lines[i];
    if (l.trim() === "") { i++; continue; }
    if (indentOf(l) !== mdl) { i++; continue; }
    const pair = keyValue(l.slice(mdl));
    if (!pair) return null;
    const id = pair.key;
    let ctxv = null, extra = false; // extra: fields provider-sync does not preserve (only context_length is kept)
    if (pair.value && !pair.value.startsWith("#")) {
      const fields = parseFlowMap(pair.value);
      if (!fields) return null; // omitting this id would delete it on the next catalog write
      for (const f of fields) {
        if (f.key === "context_length" && /^\d+$/.test(f.value)) ctxv = Number(f.value);
        else extra = true;
      }
    } else {
      for (let k = i + 1; k < b; k++) {
        if (lines[k].trim() === "") continue;
        const c2 = lines[k].match(ctxRe);
        if (c2) { ctxv = parseInt(c2[1]); continue; }
        if (indentOf(lines[k]) <= mdl) break;
        extra = true;
      }
    }
    let e = i + 1;
    while (e < b && lines[e].trim() !== "" && indentOf(lines[e]) > mdl) e++;
    models.push({ id, ctx: ctxv, extra });
    i = e;
  }
  return models;
}

// the canonical v12 spelling: a block list of model ids, each item optionally
// written as a mapping with `id` and `context_length`
//   models:
//     - qwen3.6:27b
//     - id: alpha
//       context_length: 4096
// `listInd` is the indentation of the dash itself.
export function parseModelsList(lines, a, b, listInd) {
  const models = [];
  const itemRe = new RegExp("^ {" + listInd + "}- +(.*)$");
  let i = a;
  while (i < b) {
    const l = lines[i];
    if (l.trim() === "" || indentOf(l) !== listInd) { i++; continue; }
    const m = l.match(itemRe);
    if (!m || isTrivia(m[1])) return null;
    const raw = m[1];
    const first = keyValue(raw);
    if (first) {
      // PyYAML can sort a row's fields, putting context_length before id.
      const fields = [first];
      const fi = l.length - raw.length;
      let e = i + 1;
      while (e < b && (lines[e].trim() === "" || indentOf(lines[e]) > listInd)) {
        if (indentOf(lines[e]) === fi && lines[e].trim()) fields.push(keyValue(lines[e].slice(fi)));
        e++;
      }
      let id = null, ctx = null, extra = false;
      for (const field of fields) {
        if (field?.key === "id") id = deq(field.value);
        else if (field?.key === "context_length" && /^\d+$/.test(scalarText(field.value))) ctx = Number(scalarText(field.value));
        else extra = true;
      }
      models.push({ id: id ?? raw.trim(), ctx, extra: extra || id == null });
      i = e;
      continue;
    }
    models.push({ id: deq(raw), ctx: null, extra: false });
    i++;
  }
  return models;
}

// decide whether a models block is Hermes' mapping form or its list form, and
// which indentation the entries actually use (files are hand-edited)
export function modelsLayout(lines, a, b, baseInd) {
  for (let i = a; i < b; i++) {
    const l = lines[i];
    if (l.trim() === "") continue;
    const li = indentOf(l);
    if (/^- /.test(l.trimStart())) return { shape: "list", mdlInd: li, ctxInd: li + 2 };
    const child = lines.slice(i + 1, b).find((row) => row.trim() && indentOf(row) > li);
    return { shape: "map", mdlInd: li, ctxInd: child ? indentOf(child) : li + 2 };
  }
  return { shape: "map", mdlInd: baseInd + 2, ctxInd: baseInd + 4 };
}

export function renderModels(models, mdl = 6, ctx = 8, shape = "map") {
  const lines = [];
  if (shape === "list") {
    for (const m of models)
      if (m.ctx != null) lines.push(`${ind(mdl)}- id: ${yq(m.id)}`, `${ind(ctx)}context_length: ${m.ctx}`);
      else lines.push(`${ind(mdl)}- ${yq(m.id)}`);
    return lines;
  }
  for (const m of models)
    if (m.ctx != null) lines.push(`${ind(mdl)}${yq(m.id)}:`, `${ind(ctx)}context_length: ${m.ctx}`);
    else lines.push(`${ind(mdl)}${yq(m.id)}: {}`);
  return lines;
}
// A list item's first key is on the dash line; a dictionary entry's header is
// the provider id. In both cases the fields themselves start at fldInd.
function fieldIndex(lines, e, key) {
  const end = nestedEnd(lines, e.idx, e.listInd);
  const prefix = key + ":";
  if (e.section === "custom_providers" && lines[e.idx].replace(/^ *- +/, "").startsWith(prefix)) return e.idx;
  for (let k = e.idx + 1; k < end; k++) {
    if (indentOf(lines[k]) === e.fldInd && lines[k].startsWith(prefix, e.fldInd)) return k;
  }
  return -1;
}

export function replaceFieldValue(line, yamlValue) {
  const fieldEnd = line.indexOf(":") + 1; // every field we set has a plain, colon-free name
  return line.slice(0, fieldEnd) + (yamlValue ? " " + yamlValue : "") + scalarComment(line.slice(fieldEnd));
}

// Replace only the catalog. Keep any existing discovery marker in its original
// position (which may be before the catalog or on the dash line).
export function hermesSetModels(lines, e, models) {
  if (e.flow) return lines; // flow-style entry: readable, never rewritten
  const cachedCtx = new Map(e.models.map((m) => [m.id, m.ctx]));
  const catalog = models.map((m) => ({ id: m.id, ctx: m.ctx ?? cachedCtx.get(m.id) }));
  const body = renderModels(catalog, e.mdlInd, e.ctxInd, e.modelsShape);
  const empty = e.modelsShape === "list" ? "[]" : "{}";
  const value = body.length ? "" : empty;
  if (e.inlineEmpty) lines[e.idx] = lines[e.idx].replace(/:\s*\{\s*\}([ \t]*(?:#.*)?)$/, ":$1");
  const marker = fieldIndex(lines, e, "models_discovered");
  if (marker >= 0) lines[marker] = replaceFieldValue(lines[marker], "true");
  else body.push(`${ind(e.fldInd)}models_discovered: true`);
  if (e.modelsIdx >= 0) {
    lines[e.modelsIdx] = replaceFieldValue(lines[e.modelsIdx], value);
    lines.splice(e.modelsIdx + 1, e.blockEnd - e.modelsIdx - 1, ...body);
  } else {
    const at = marker > e.idx ? marker : e.end;
    lines.splice(at, 0, `${ind(e.fldInd)}models:${value ? " " + value : ""}`, ...body);
  }
  return lines;
}

// set (or insert) a scalar field of an entry; located by content so it stays
// correct after a models-region splice shifted the line numbers
export function hermesSetField(lines, e, key, value) {
  if (e.flow) return; // see hermesSetModels
  const idx = fieldIndex(lines, e, key);
  if (idx >= 0) {
    lines[idx] = replaceFieldValue(lines[idx], yq(value));
    return;
  }
  const base = fieldIndex(lines, e, e.baseField || (e.section === "providers" ? "api" : "base_url"));
  let at = base >= 0 ? base + 1 : e.idx + 1;
  if (base < 0 && e.section === "custom_providers") {
    // The dash may carry a whole models block; never split it from its rows.
    at = nestedEnd(lines, e.idx, e.listInd);
  }
  lines.splice(at, 0, `${ind(e.fldInd)}${key}: ${yq(value)}`);
}

// ---------- providers: (the v12+ mapping Hermes itself writes) ----------
// Hermes migrates the legacy `custom_providers:` list into a root `providers:`
// mapping on its next config version and drops the list, so a tool that only
// speaks the list stops managing Hermes the day that happens. The mapping is
// the same entry under a dict key, with the same field names, and the same
// line-surgical treatment: only an entry's own `models:` block is rewritten.
const dictValue = (raw, where) => {
  if (/^[&*!|>]/.test(raw))
    throw new Error(`${where} is written in a form provider-sync will not rewrite (anchor, alias, tag or block scalar)`);
  if (/^[{[]/.test(raw) && /[}\]]$/.test(raw))
    throw new Error(`${where} uses flow syntax — provider-sync will not rewrite it`);
};

export function parseHermesProviders(text) {
  const lines = text.split(/\r?\n/);
  const header = /^providers:(?=\s|$)/;
  const start = lines.findIndex((l) => header.test(l));
  if (start < 0) return null;
  const refuse = (error) => ({ present: true, error, lines, entries: [] });
  if (lines.some((l, i) => i > start && header.test(l))) return refuse("providers: appears more than once — provider-sync will not rewrite it");
  const rootValue = scalarText(lines[start].slice("providers:".length));
  const inlineEmpty = /^\{\s*\}$/.test(rootValue);
  if (rootValue && !inlineEmpty) return refuse("providers: has a value on the same line — provider-sync will not rewrite it");
  const entries = [];
  let keyInd = null;
  let end = lines.length;
  let unparsed = 0;
  const unparsedEntries = [];
  for (let k = start + 1; k < lines.length; k++) {
    const l = lines[k];
    if (l.trim() === "" || l.trimStart().startsWith("#")) continue;
    const i2 = indentOf(l);
    if (i2 === 0) { end = k; break; }
    if (inlineEmpty) return refuse("providers: has indented entries after an inline mapping — provider-sync will not rewrite it");
    if (keyInd === null) keyInd = i2;
    if (i2 > keyInd) continue; // a nested list inside the previous entry
    if (l.includes("\t")) return { present: true, error: `providers: line ${k + 1}: a tab character — provider-sync will not rewrite it`, lines, entries: [] };
    const pair = keyValue(l.slice(i2));
    if (!pair) {
      unparsed++;
      unparsedEntries.push({ key: null, idx: k, note: `providers: line ${k + 1}: not a key: value entry — provider-sync will not rewrite it` });
      continue;
    }
    const key = pair.key;
    const e2 = nestedEnd(lines, k, i2);
    const firstField = lines.slice(k + 1, e2).find((f) => !isTrivia(f));
    const fi = firstField ? indentOf(firstField) : i2 + 2;
    const entry = {
      key, idx: k, end: e2, listInd: i2, fldInd: fi, mdlInd: fi + 2, ctxInd: fi + 4,
      name: null, base_url: null, baseField: null, api_key: null, key_env: null, keyEnvField: null,
      key_cmd: null, model: null, modelField: null, enabled: true,
      modelsIdx: -1, blockEnd: -1, models: [], modelsShape: "map", modelsOk: true,
      modelsDiscovered: false, flow: false, section: "providers",
    };
    const entryValue = scalarText(pair.value);
    if (/^\{\s*\}$/.test(entryValue)) {
      entry.inlineEmpty = true;
      entry.name = key;
      entries.push(entry);
      k = e2 - 1;
      continue;
    }
    if (entryValue) {
      // one bad entry must not hide its siblings: record it and keep parsing
      unparsed++;
      unparsedEntries.push({
        key, idx: k,
        note: `providers: line ${k + 1}: the entry "${key}" is written on one line — provider-sync will not rewrite it`,
      });
      k = e2 - 1;
      continue;
    }
    let lerr = null;
    try {
      for (let j = k + 1; j < e2; j++) {
        const f = lines[j];
        if (f.trim() === "") continue;
        if (isComment(f)) {
          if (indentOf(f) <= i2) continue;
          throw new Error(`providers: line ${j + 1}: a comment inside the "${key}" entry — provider-sync rewrites that entry's models and will not drop it`);
        }
        if (indentOf(f) !== fi) continue; // a nested block of some field: left untouched
        const field = f.slice(fi);
        if (/^models:(?=\s|$)/.test(field)) {
          const problem = readEntryModels(entry, lines, j, field.slice("models:".length));
          if (problem) throw new Error(`providers: line ${j + 1}: ${problem}`);
          continue;
        }
        const fm = field.match(fieldLine);
        if (!fm) continue; // an unknown field: tolerated, never rewritten
        const problem = scalarProblem(lines, j, entry, fm[1]);
        if (problem) throw new Error(`providers: line ${j + 1}: ${problem}`);
        const value = scalarText(fm[2] ?? "");
        if (!value && !aliasOrder[FIELD_TARGETS[fm[1]]])
          throw new Error(`providers: line ${j + 1}: "${fm[1]}:" holds a nested block provider-sync does not manage`);
        dictValue(value, `providers: line ${j + 1}`);
        assignField(entry, fm[1], value);
      }
    } catch (e) { lerr = e.message; }
    if (lerr) {
      unparsed++;
      unparsedEntries.push({ key, idx: k, note: lerr });
      k = e2 - 1;
      continue;
    }
    if (!entry.name) entry.name = key || entry.base_url;
    entries.push(entry);
    k = e2 - 1;
  }
  return {
    lines, entries, unparsed, unparsedEntries,
    keyInd: keyInd ?? 2,
    sectionEnd: end,
    start,
    inlineEmpty,
    present: true,
    section: "providers",
    error: null,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
}

// render one new entry of the v12+ `providers:` mapping, ready to splice under
// it. Field names follow the canonical v12 spelling Hermes itself writes; an
// existing entry keeps whatever spelling it already has (the writer only ever
// replaces values, never field names).
export function renderProviderEntry(key, { name, base, keyValue, keyEnv, model, models }, keyInd = 2) {
  const fi = keyInd + 2;
  return [
    `${ind(keyInd)}${yq(key)}:`,
    `${ind(fi)}name: ${yq(name)}`,
    `${ind(fi)}api: ${yq(base)}`,
    `${ind(fi)}api_key: ${!keyEnv && keyValue ? yq(keyValue) : "dummy"}`,
    ...(keyEnv ? [`${ind(fi)}key_env: ${yq(keyEnv)}`] : []),
    ...(model ? [`${ind(fi)}default_model: ${yq(model)}`] : []),
    `${ind(fi)}models:${models.length ? "" : " {}"}`,
    ...renderModels(models, fi + 2, fi + 4),
    `${ind(fi)}models_discovered: true`,
  ];
}

// add a new entry to the mapping, creating the root `providers:` section when
// the file has none (it is a documented root key, default `{}`)
export function writeHermesProviders(text, key, spec) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const p = parseHermesProviders(text);
  const block = renderProviderEntry(key, spec, p?.keyInd ?? 2);
  if (!p) {
    const at = lines.length;
    const cut = at && lines[at - 1].trim() === "" ? at - 1 : at;
    // a blank line separates a freshly created section from the one before it
    const gap = cut > 0 ? [""] : [];
    return { text: [...lines.slice(0, cut), ...gap, "providers:", ...block, ""].join(eol), created: true };
  }
  if (p.error) throw new Error(p.error);
  if (p.inlineEmpty) lines[p.start] = replaceFieldValue(lines[p.start], "");
  let at = p.inlineEmpty ? p.start + 1 : p.sectionEnd;
  while (at > 0 && lines[at - 1].trim() === "") at--;
  lines.splice(at, 0, ...block);
  return { text: lines.join(eol), created: false };
}

// One Hermes config carries two provider surfaces: the v12+ `providers:` map
// and the legacy `custom_providers:` list. Hermes reads and merges both, so a
// tool that manages only one silently loses the other half. Parse both, and
// keep a flat `entries` view for callers that just walk providers.
export function parseHermesConfig(text) {
  const docs = [];
  const dict = parseHermesProviders(text);
  if (dict) docs.push({ form: "dict", section: "providers", entries: dict.entries, error: dict.error ?? null, unparsed: dict.unparsed ?? 0, unparsedEntries: dict.unparsedEntries ?? [], keyInd: dict.keyInd ?? 2, sectionEnd: dict.sectionEnd });
  const list = parseHermes(text);
  if (list) docs.push({ form: "list", section: "custom_providers", entries: list.entries, error: list.error ?? null, unparsed: list.unparsed ?? 0, unparsedEntries: list.unparsedEntries, start: list.start, inlineEmpty: list.inlineEmpty, listInd: list.listInd, fldInd: list.fldInd, listEnd: list.listEnd });
  for (const d of docs) for (const e of d.entries) e.section = d.section;
  return {
    lines: text.split(/\r?\n/),
    eol: text.includes("\r\n") ? "\r\n" : "\n",
    docs,
    entries: docs.flatMap((d) => d.entries),
  };
}
