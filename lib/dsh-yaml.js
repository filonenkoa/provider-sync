// dsh (DeepSeek Harness) provider yaml — pure functions only: no fs, no http,
// no state. provider-sync edits two documents:
//
//   settings.yaml     the pre-0.2 document; dsh imports it into the active
//                     profile at its next boot. Owned region: the
//                     llm-pi-ai.providers block.
//   cordis.patch.yml  the profile's live patch layer (a top-level list of
//                     loader patch items). Owned region: config.providers of
//                     the `- id: llm-pi-ai` item.
//
// Both are edited surgically, line by line: only the providers subtree is
// regenerated, everything around it survives byte for byte. The subset of
// YAML accepted inside that subtree is deliberately small — block mappings,
// block lists, one-line flow lists and scalars. Anything else (comments,
// anchors, aliases, tags, block scalars, flow mappings) refuses to rewrite
// with a reason instead of being dropped silently.

export const PROVIDER_ID = "llm-pi-ai";
export const ENTRY_NAME = "@deepseek-ai/dsh-llm-pi-ai";
// the comment header dsh puts on a fresh profile patch layer
export const PATCH_HEADER = [
  "# Your patch layer for this dsh profile, applied after every bundle layer:",
  "# a top-level YAML array of loader patch entries (id-targeted config",
  "# overrides, disables, and insert lists; `!!js` expressions allowed).",
];

class DshError extends Error {}

const pad = (n) => " ".repeat(n);
const indentOf = (l) => l.length - l.trimStart().length;
const nextNonBlank = (lines, i, end) => {
  while (i < end && lines[i].trim() === "") i++;
  return i;
};
function nextContent(lines, i, end) {
  while (i < end && (!lines[i].trim() || lines[i].trimStart().startsWith("#"))) i++;
  return i;
}
const trimBlankEnd = (lines, a, b) => {
  while (b > a && lines[b - 1].trim() === "") b--;
  return b;
};
const joinEol = (arr, eol) => {
  if (!arr.length) return "";
  let t = arr.join(eol);
  if (!t.endsWith(eol)) t += eol;
  return t;
};
const err = (where, ln, why) => new DshError(`${where}: line ${ln + 1}: ${why}`);

// a plain YAML scalar is not necessarily a string — quote anything ambiguous.
// JSON quoting is always valid YAML, so over-quoting is harmless.
const YAML_BOOL = /^(?:true|false|y|n|yes|no|on|off)$/i;
const YAML_NULL = /^(?:~|null)$/i;
const YAML_NUM = /^[-+]?(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:[eE][-+]?\d+)?$/;
const YAML_ODD = /^(?:[-+]?\.(?:inf|nan)|0[xX][0-9a-fA-F]+|0[oO][0-7]+)$/i;
const resolvesToNonString = (s) => YAML_BOOL.test(s) || YAML_NULL.test(s) || YAML_NUM.test(s) || YAML_ODD.test(s);
// dsh's own writer leaves URLs, ids and names with spaces plain; keep that
// style where the value is plainly safe, quote everything else
const PLAIN_BODY = /^[A-Za-z0-9_.\/@+\-() :]*$/;
export function dq(s) {
  s = String(s);
  if (
    s !== "" && s === s.trim() && /^[A-Za-z0-9_]/.test(s) && PLAIN_BODY.test(s) &&
    !/:\s/.test(s) && !s.endsWith(":") && !resolvesToNonString(s)
  ) return s;
  return JSON.stringify(s);
}

// split "key: rest" at the colon that terminates a YAML key; null when the
// text is not a key line
function matchKey(content) {
  if (content[0] === '"' || content[0] === "'") {
    const q = content[0];
    let k = 1, raw = "";
    while (k < content.length) {
      const c = content[k];
      if (q === '"' && c === "\\") { raw += content.slice(k, k + 2); k += 2; continue; }
      if (c === q) {
        if (q === "'" && content[k + 1] === "'") { raw += "''"; k += 2; continue; }
        break;
      }
      raw += c; k++;
    }
    if (content[k] !== q || content[k + 1] !== ":") return null;
    let key;
    if (q === '"') { try { key = JSON.parse(`"${raw}"`); } catch { return null; } }
    else key = raw.replace(/''/g, "'");
    return { key, rest: content.slice(k + 2).trim() };
  }
  for (let k = 0; k < content.length; k++)
    if (content[k] === ":" && (k + 1 === content.length || content[k + 1] === " ")) {
      if (k === 0 || /^[&*!{\[?]/.test(content)) return null;
      return { key: content.slice(0, k), rest: content.slice(k + 1).trim() };
    }
  return null;
}

// Index just the direct fields of a block mapping. A value's children belong
// to it until the next field, so callers can inspect/splice a known field
// without treating a nested key as its sibling. Never pick one duplicate or
// assume an inherited/unknown key is absent.
function blockFields(lines, start, end, indent, where, dash = false) {
  const fields = new Map();
  let prev;
  for (let k = start; k < end; k++) {
    const l = lines[k];
    if (!l.trim() || l.trimStart().startsWith("#")) continue;
    const first = dash && k === start;
    const level = first ? 2 : indentOf(l);
    if (level > indent && prev) continue;
    if (level !== indent || (first && !/^- \S/.test(l)) || l.slice(0, indent).includes("\t"))
      throw err(where, k, "cannot locate the fields of this block mapping");
    const kv = matchKey(l.slice(indent));
    if (!kv || !/^[\w./@-]+$/.test(kv.key))
      throw err(where, k, "unsupported mapping key — provider-sync cannot inspect this layout");
    if (fields.has(kv.key)) throw err(where, k, "duplicate mapping key — provider-sync cannot inspect this layout");
    if (prev) prev.end = k;
    prev = { ...kv, lineIdx: k, end };
    fields.set(kv.key, prev);
  }
  return fields;
}

function childFields(lines, field, where) {
  const start = field.lineIdx + 1;
  const k = nextContent(lines, start, field.end);
  const indent = k < field.end ? indentOf(lines[k]) : null;
  return { indent, fields: blockFields(lines, start, field.end, indent, where) };
}

// split the inside of a one-line flow list on commas that are not inside
// quotes; null for anything nested, which provider-sync will not rewrite
function splitFlow(inner) {
  const parts = [];
  let cur = "", q = null;
  for (let k = 0; k < inner.length; k++) {
    const ch = inner[k];
    if (q) {
      cur += ch;
      if (q === '"' && ch === "\\") { cur += inner[++k] ?? ""; continue; }
      if (ch === q) { if (q === "'" && inner[k + 1] === "'") { cur += "'"; k++; continue; } q = null; }
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === "[" || ch === "]" || ch === "{" || ch === "}") return null;
    if (ch === ",") { parts.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (q) return null;
  if (cur.trim() !== "") parts.push(cur.trim());
  return parts.filter((p) => p !== "");
}

function parseScalar(s, ln, where) {
  s = s.trim();
  const c = s[0];
  if (c === '"') {
    let k = 1, closed = -1;
    while (k < s.length) {
      if (s[k] === "\\") { k += 2; continue; }
      if (s[k] === '"') { closed = k; break; }
      k++;
    }
    if (closed < 0) throw err(where, ln, "an unterminated double-quoted string");
    const tail = s.slice(closed + 1).trim();
    if (tail !== "") throw err(where, ln, "text after a value — provider-sync will not rewrite it");
    try { return JSON.parse(s.slice(0, closed + 1)); }
    catch { throw err(where, ln, "a double-quoted string with an escape provider-sync cannot decode"); }
  }
  if (c === "'") {
    let k = 1, out = "";
    for (;;) {
      if (k >= s.length) throw err(where, ln, "an unterminated single-quoted string");
      if (s[k] === "'") {
        if (s[k + 1] === "'") { out += "'"; k += 2; continue; }
        break;
      }
      out += s[k++];
    }
    const tail = s.slice(k + 1).trim();
    if (tail !== "") throw err(where, ln, "text after a value — provider-sync will not rewrite it");
    return out;
  }
  if (c === "[") {
    if (!s.endsWith("]")) throw err(where, ln, "a flow list provider-sync cannot read");
    const inner = s.slice(1, -1);
    if (inner.trim() === "") return [];
    const items = splitFlow(inner);
    if (items === null) throw err(where, ln, "a nested flow collection — provider-sync will not rewrite it");
    return items.map((t) => parseScalar(t, ln, where));
  }
  if (c === "{") throw err(where, ln, "a flow mapping ({...}) — provider-sync will not rewrite it");
  if (c === "&") throw err(where, ln, "a YAML anchor (&...) — provider-sync will not rewrite it");
  if (c === "*") throw err(where, ln, "a YAML alias (*...) — provider-sync will not rewrite it");
  if (c === "!") throw err(where, ln, "a YAML tag (!!js and friends) — provider-sync will not rewrite it");
  if (c === "|") throw err(where, ln, "a block scalar (|...) — provider-sync will not rewrite it");
  if (c === ">") throw err(where, ln, "a folded block scalar (>...) — provider-sync will not rewrite it");
  if (/(^|\s)#/.test(s)) throw err(where, ln, "a comment next to a value — provider-sync rewrites this block as a whole and will not drop it");
  if (/^[-+]?\d+$/.test(s)) { const n = Number(s); return Number.isSafeInteger(n) ? n : s; }
  if (/^[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?$/.test(s)) return Number(s);
  if (/^(?:true|True|TRUE)$/.test(s)) return true;
  if (/^(?:false|False|FALSE)$/.test(s)) return false;
  if (/^(?:~|null|Null|NULL)$/.test(s)) return null;
  return s;
}

// recursive descent over the block subset; every node is entered at the
// exact indentation of its first line, so files indented by anything (2, 4,
// tabs excluded) parse the same way
function parseNode(lines, i, indent, end, where) {
  const content = lines[i].slice(indent);
  if (content.startsWith("#")) throw err(where, i, "a comment — provider-sync rewrites this block as a whole and will not drop it");
  if (content.includes("\t")) throw err(where, i, "a tab character");
  if (/^-(\s|$)/.test(content)) return parseSeq(lines, i, indent, end, where);
  return parseMap(lines, i, indent, end, where);
}

function parseMap(lines, i, indent, end, where) {
  const obj = {};
  let j = i;
  while (j < end) {
    const l = lines[j];
    if (l.trim() === "") { j++; continue; }
    const ind = indentOf(l);
    if (ind < indent) break;
    if (ind > indent) throw err(where, j, `unexpected indentation (${ind} spaces inside a mapping at ${indent})`);
    const content = l.slice(indent);
    if (content.startsWith("#")) throw err(where, j, "a comment — provider-sync rewrites this block as a whole and will not drop it");
    if (content.includes("\t")) throw err(where, j, "a tab character");
    if (/^-(\s|$)/.test(content)) throw err(where, j, "a list item where a mapping key was expected");
    const kv = matchKey(content);
    if (!kv) throw err(where, j, "expected a plain mapping key — provider-sync will not rewrite it");
    if (Object.hasOwn(obj, kv.key) || kv.key === "<<" || kv.key === "__proto__")
      throw err(where, j, "duplicate or unsupported mapping key — provider-sync will not rewrite it");
    if (kv.rest === "") {
      const ni = nextNonBlank(lines, j + 1, end);
      if (ni < end && indentOf(lines[ni]) > indent) {
        const r = parseNode(lines, ni, indentOf(lines[ni]), end, where);
        obj[kv.key] = r.value;
        j = r.end;
      } else {
        obj[kv.key] = null;
        j++;
      }
    } else {
      obj[kv.key] = parseScalar(kv.rest, j, where);
      j++;
    }
  }
  return { value: obj, end: j };
}

function parseSeq(lines, i, indent, end, where) {
  const arr = [];
  let j = i;
  while (j < end) {
    const l = lines[j];
    if (l.trim() === "") { j++; continue; }
    const ind = indentOf(l);
    if (ind < indent) break;
    if (ind > indent) throw err(where, j, `unexpected indentation (${ind} spaces inside a list at ${indent})`);
    const content = l.slice(indent);
    if (content.startsWith("#")) throw err(where, j, "a comment — provider-sync rewrites this block as a whole and will not drop it");
    if (content.includes("\t")) throw err(where, j, "a tab character");
    if (!/^-(\s|$)/.test(content)) throw err(where, j, "a mapping key where a list item was expected");
    const rest = content.replace(/^-\s*/, "");
    if (rest === "") {
      const ni = nextNonBlank(lines, j + 1, end);
      if (ni < end && indentOf(lines[ni]) > indent) {
        const r = parseNode(lines, ni, indentOf(lines[ni]), end, where);
        arr.push(r.value);
        j = r.end;
      } else { arr.push(null); j++; }
      continue;
    }
    const kv = matchKey(rest);
    if (kv) {
      // a list item that starts with "key:" is a mapping whose first pair
      // sits on the dash line
      const obj = {};
      let k;
      if (kv.rest === "") {
        const ni = nextNonBlank(lines, j + 1, end);
        if (ni < end && indentOf(lines[ni]) > indent) {
          const r = parseNode(lines, ni, indentOf(lines[ni]), end, where);
          obj[kv.key] = r.value; k = r.end;
        } else { obj[kv.key] = null; k = j + 1; }
      } else { obj[kv.key] = parseScalar(kv.rest, j, where); k = j + 1; }
      const ni2 = nextNonBlank(lines, k, end);
      if (ni2 < end && indentOf(lines[ni2]) > indent && !/^-(\s|$)/.test(lines[ni2].slice(indentOf(lines[ni2])))) {
        const r2 = parseMap(lines, ni2, indentOf(lines[ni2]), end, where);
        if (Object.hasOwn(r2.value, kv.key)) throw err(where, ni2, "duplicate mapping key");
        Object.assign(obj, r2.value);
        j = r2.end;
      } else j = k;
      arr.push(obj);
      continue;
    }
    arr.push(parseScalar(rest, j, where));
    j++;
  }
  return { value: arr, end: j };
}

function parseRegion(lines, a, b, where) {
  const i = nextNonBlank(lines, a, b);
  if (i >= b) return null;
  const r = parseNode(lines, i, indentOf(lines[i]), b, where);
  const j = nextNonBlank(lines, r.end, b);
  if (j < b) throw err(where, j, "unexpected content after the block");
  return r.value;
}

const isScalar = (v) => v === null || typeof v !== "object";
const scalarText = (v) =>
  v === null ? "null" :
  typeof v === "number" ? String(v) :
  typeof v === "boolean" ? (v ? "true" : "false") :
  dq(String(v));

function emitNode(value, indent, out = []) {
  if (Array.isArray(value)) {
    if (!value.length) { out.push(pad(indent) + "[]"); return out; }
    for (const item of value) {
      if (isScalar(item)) { out.push(pad(indent) + "- " + scalarText(item)); continue; }
      const inner = emitNode(item, indent + 2);
      if (!inner.length) { out.push(pad(indent) + "- {}"); continue; }
      out.push(pad(indent) + "- " + inner[0].slice(indent + 2));
      for (let i = 1; i < inner.length; i++) out.push(inner[i]);
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      const key = dq(k);
      if (isScalar(v)) out.push(pad(indent) + key + ": " + scalarText(v));
      else if (Array.isArray(v) && v.length === 0) out.push(pad(indent) + key + ": []");
      else if (!Array.isArray(v) && Object.keys(v).length === 0) out.push(pad(indent) + key + ": {}");
      else { out.push(pad(indent) + key + ":"); emitNode(v, indent + 2, out); }
    }
  } else {
    out.push(pad(indent) + scalarText(value));
  }
  return out;
}

// ---------- settings.yaml (pre-0.2 document) ----------

// find the llm-pi-ai section and its providers block; null when the section
// is absent; throws (DshError) when it is present in a shape not safe to edit
function locateSettings(lines, where) {
  const section = blockFields(lines, 0, lines.length, 0, where).get(PROVIDER_ID);
  if (!section) return null;
  const secIdx = section.lineIdx;
  if (section.rest !== "")
    throw err(where, secIdx, "the llm-pi-ai key is not a plain block mapping — provider-sync will not touch it");
  const body = childFields(lines, section, where);
  const bodyIndent = body.indent ?? 2;
  return { secIdx, bodyIndent, ...providerBlock(lines, body.fields.get("providers"), where) };
}

function providerBlock(lines, prov, where) {
  if (!prov) return { provIdx: -1, b: -1, providers: null };
  const provIdx = prov.lineIdx;
  const b = trimBlankEnd(lines, provIdx + 1, prov.end);
  if (prov.rest !== "" && !(prov.rest === "{}" && b === provIdx + 1))
    throw err(where, provIdx, "providers: has a value on the same line — provider-sync will not rewrite it");
  const parsed = parseRegion(lines, provIdx + 1, b, where);
  if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed)))
    throw err(where, provIdx + 1, "providers is not a mapping — provider-sync will not touch it");
  return { provIdx, b, providers: parsed ?? {} };
}

export function parseDshSettings(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const where = "settings.yaml: the llm-pi-ai provider block";
  try {
    const loc = locateSettings(lines, where);
    if (!loc) return { present: false, providers: null, error: null, eol };
    return { present: true, providers: loc.providers, error: null, eol };
  } catch (e) {
    return { present: true, providers: null, error: e.message, eol };
  }
}

export function writeDshSettings(text, providers) {
  if (!providers || typeof providers !== "object" || Array.isArray(providers))
    throw new Error("internal: providers must be an object");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const where = "settings.yaml: the llm-pi-ai provider block";
  const empty = Object.keys(providers).length === 0;
  const loc = locateSettings(lines, where);
  if (!loc) {
    const at = trimBlankEnd(lines, 0, lines.length);
    const out = [
      ...lines.slice(0, at),
      ...(at > 0 ? [""] : []),
      "llm-pi-ai:",
      pad(2) + (empty ? "providers: {}" : "providers:"),
      ...(empty ? [] : emitNode(providers, 4)),
    ];
    return { text: joinEol(out, eol) };
  }
  const keyLine = pad(loc.bodyIndent) + (empty ? "providers: {}" : "providers:");
  const bodyLines = empty ? [] : emitNode(providers, loc.bodyIndent + 2);
  if (loc.provIdx >= 0) lines.splice(loc.provIdx, loc.b - loc.provIdx, keyLine, ...bodyLines);
  else lines.splice(loc.secIdx + 1, 0, keyLine, ...bodyLines);
  return { text: joinEol(lines, eol) };
}

// ---------- cordis.patch.yml (the live patch layer) ----------

// A comment after the id is outside the providers block and stays in place.
// Consume one complete scalar, never treating a tag, alias or expression as
// an unrelated plugin id to which a second llm-pi-ai item can be appended.
function patchId(raw, line) {
  const m = raw.match(/^("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[\w.@/-]+)(?:\s+#.*)?$/);
  if (!m) throw err("cordis.patch.yml", line, "cannot inspect the patch item id");
  return parseScalar(m[1], line, "cordis.patch.yml");
}

// locate the `- id: llm-pi-ai` item and its config.providers block; null when
// the file has no such item; throws when ours is present in a shape not safe
// to edit (or when the item cannot be located uniquely)
function locatePatch(lines) {
  const starts = [];
  let markerIdx = -1;
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k];
    if (l.trim() === "") continue;
    if (/^-(?:[ \t]|$)/.test(l)) {
      if (markerIdx >= 0) throw err("cordis.patch.yml", k, "patch items after an empty list marker");
      starts.push(k);
      continue;
    }
    if (!starts.length) {
      if (l.trim().startsWith("#")) continue;
      if (l.trim() === "[]" && markerIdx < 0) { markerIdx = k; continue; }
      throw err("cordis.patch.yml", k, "content before the first patch item that is not a comment and not [] — provider-sync will not touch this file");
    }
  }
  if (!starts.length) return null;
  const blocks = starts.map((s, i) => ({ s, e: i + 1 < starts.length ? starts[i + 1] : lines.length }));
  const ours = [];
  for (const b of blocks) {
    const pairs = blockFields(lines, b.s, b.e, 2, "cordis.patch.yml", true);
    const idP = pairs.get("id");
    const insert = pairs.get("insert");
    if (!idP && !insert) throw err("cordis.patch.yml", b.s, "cannot locate a patch item id or insert list");
    if (idP && nextContent(lines, idP.lineIdx + 1, idP.end) < idP.end)
      throw err("cordis.patch.yml", idP.lineIdx, "cannot inspect a multi-line patch item id");
    if (idP && patchId(idP.rest, idP.lineIdx) === PROVIDER_ID) ours.push({ ...b, pairs });
    if (insert) {
      if (insert.rest && insert.rest !== "[]") throw err("cordis.patch.yml", insert.lineIdx, "cannot inspect the insert: list");
      for (let k = insert.lineIdx + 1; k < insert.end; k++) {
        const content = lines[k].trim().replace(/^-\s+/, "");
        if (/^[{\[*&!]|^<<:/.test(content)) throw err("cordis.patch.yml", k, "cannot inspect the insert: list");
        const kv = matchKey(content);
        if (kv?.key === "id" && patchId(kv.rest, k) === PROVIDER_ID)
          throw err("cordis.patch.yml", k, "llm-pi-ai appears inside an insert: list — provider-sync cannot locate it uniquely");
      }
    }
  }
  if (ours.length > 1)
    throw new DshError("cordis.patch.yml: more than one llm-pi-ai patch item — provider-sync will not guess which one is live");
  if (!ours.length) return null;
  const ob = ours[0];
  for (let k = ob.s; k < ob.e; k++) {
    if (lines[k].includes("\t")) throw err("cordis.patch.yml", k, "a tab character inside the llm-pi-ai item");
    if (k > ob.s && lines[k].trim().startsWith("#"))
      throw err("cordis.patch.yml", k, "a comment inside the llm-pi-ai item — provider-sync rewrites this item's providers as a whole and will not drop it");
  }
  const insertP = ob.pairs.get("insert");
  if (insertP) throw err("cordis.patch.yml", insertP.lineIdx, "the llm-pi-ai item carries an insert: key — provider-sync will not rewrite it");
  const disP = ob.pairs.get("disabled");
  const disabled = !!disP && /^(true|yes|on|1)$/i.test(disP.rest.trim());
  const cfgP = ob.pairs.get("config");
  const base = { block: ob, disabled };
  if (!cfgP) return { ...base, cfgIdx: -1, cfgInd: 4, cEnd: ob.e, provIdx: -1, a: -1, b: -1, providers: null };
  if (cfgP.rest !== "")
    throw err("cordis.patch.yml", cfgP.lineIdx, "the llm-pi-ai config: is written on one line — provider-sync will not rewrite it");
  const cEnd = cfgP.end;
  const body = childFields(lines, cfgP, "cordis.patch.yml");
  const cfgInd = body.indent ?? 4;
  return { ...base, cfgIdx: cfgP.lineIdx, cfgInd, cEnd,
    ...providerBlock(lines, body.fields.get("providers"), "cordis.patch.yml: the llm-pi-ai config.providers block") };
}

export function parseDshPatch(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  try {
    const loc = locatePatch(lines);
    if (!loc) return { present: false, providers: null, disabled: false, error: null, eol };
    return { present: true, providers: loc.providers, disabled: loc.disabled, error: null, eol };
  } catch (e) {
    return { present: false, providers: null, disabled: false, error: e.message, eol };
  }
}

export function writeDshPatch(text, providers) {
  if (!providers || typeof providers !== "object" || Array.isArray(providers))
    throw new Error("internal: providers must be an object");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const empty = Object.keys(providers).length === 0;
  const loc = locatePatch(lines);
  if (!loc) {
    // no llm-pi-ai item yet: create one (replacing an empty [] marker if the
    // file has one, appending after the existing items otherwise)
    const block = [
      "- id: " + PROVIDER_ID,
      "  name: " + JSON.stringify(ENTRY_NAME),
      "  config:",
      "    " + (empty ? "providers: {}" : "providers:"),
      ...(empty ? [] : emitNode(providers, 6)),
    ];
    if (loc === null) {
      const firstItem = lines.findIndex((l) => /^-(?:[ \t]|$)/.test(l));
      let at = -1;
      if (firstItem < 0) at = lines.findIndex((l) => l.trim() === "[]");
      if (at >= 0) {
        lines.splice(at, 1, ...block);
        return { text: joinEol(lines, eol) };
      }
      const cut = trimBlankEnd(lines, 0, lines.length);
      lines.splice(cut, lines.length - cut, ...block, "");
      return { text: joinEol(lines, eol) };
    }
  }
  const keyLine = pad(loc.cfgInd) + (empty ? "providers: {}" : "providers:");
  const bodyLines = empty ? [] : emitNode(providers, loc.cfgInd + 2);
  if (loc.cfgIdx < 0) {
    lines.splice(loc.block.e, 0, "  config:", (empty ? "    providers: {}" : "    providers:"), ...(empty ? [] : emitNode(providers, 6)));
  } else if (loc.provIdx < 0) {
    lines.splice(loc.cEnd, 0, keyLine, ...bodyLines);
  } else {
    lines.splice(loc.provIdx, loc.b - loc.provIdx, keyLine, ...bodyLines);
  }
  return { text: joinEol(lines, eol) };
}

// ---------- .credentials.yaml (the credential store) ----------
// Two top-level sections, both read by dsh:
//   refs:     REF -> literal secret          (what a provider's apiKeyEnv names)
//   records:  <scope>/<id> -> tagged record  (what a sign-in writes; llm-pi-ai
//             scopes its records as "llm-pi-ai/<provider route>")
// A route with an apiKeyEnv authenticates from refs; a route without one
// authenticates from its own record. Both reach the same server, so both are
// read here — values are never printed.

const SCALAR_SECRET = (raw, next, ind) => {
  // a value provider-sync cannot read as one line (block scalar, continuation,
  // empty) is opaque rather than guessed
  if (raw === "" || /^[|>&*!#{\[]/.test(raw) || (next.trim() !== "" && indentOf(next) > ind)) return { opaque: true };
  const q = raw[0];
  if (q === '"' || q === "'") {
    // inside quotes a # is data; only a comment after the closing quote is not
    const match = raw.match(/^("(?:\\.|[^"\\])*"|'(?:''|[^'])*')(?:\s+#.*)?$/);
    if (!match) return { opaque: true };
    const lit = match[1];
    if (q === '"') {
      try { return { value: JSON.parse(lit) }; } catch { return { opaque: true }; }
    }
    return { value: lit.slice(1, -1).replace(/''/g, "'") };
  }
  // a plain scalar ends at an unquoted " #" comment: sending the comment as
  // part of the key would authenticate as nothing
  const value = raw.replace(/\s+#.*$/, "").trimEnd();
  return value === "" ? { opaque: true } : { value };
};

const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const STORE = ".credentials.yaml";

// Keep the names and boundaries of the same entries the reader understood.
// In particular a line inside a multi-line secret or a nested grant payload
// is never an addressable ref. Errors identify the location, not its value.
function storeFields(lines, field) {
  if (!field) return new Map();
  const inline = field.rest.replace(/(?:^|\s+)#.*$/, "");
  if (inline && inline !== "{}")
    throw err(STORE, field.lineIdx, `${field.key}: is written on one line — provider-sync will not rewrite it`);
  const { fields } = childFields(lines, field, STORE);
  if (inline && fields.size) throw err(STORE, field.lineIdx, "content beneath an inline mapping");
  return fields;
}

// A YAML anchor or alias anywhere in the store can make one record depend
// on bytes owned by a different entry. A literal block's content is data.
function checkStoreLinks(lines) {
  let literalIndent = -1;
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = indentOf(line);
    if (literalIndent >= 0 && indent > literalIndent) continue;
    literalIndent = -1;
    const body = line.trim();
    const content = body.replace(/^-\s+/, "");
    const kv = matchKey(content);
    const value = kv?.rest ?? content;
    if (/^[&*!]/.test(value) || (/^[{\[]/.test(value) && /[&*!]/.test(value)) || /^<<:/.test(content))
      throw err(STORE, k, "cannot inspect YAML anchors, aliases or tags in the credential store");
    if (/^[|>]/.test(value)) literalIndent = kv ? indent + body.length - content.length : indent;
  }
}

function storeLayout(text) {
  const lines = text.split(/\r?\n/);
  const layout = { lines, eol: text.includes("\r\n") ? "\r\n" : "\n", refs: new Map(), records: new Map(), error: null };
  const secret = (field) => {
    const next = nextContent(lines, field.lineIdx + 1, field.end);
    if (/^[{\[]/.test(field.rest) || ((!field.rest || field.rest.startsWith("#")) && next < field.end))
      throw err(STORE, field.lineIdx, "cannot inspect a non-scalar credential");
    return SCALAR_SECRET(field.rest, next < field.end ? lines[next] : "", indentOf(lines[field.lineIdx]));
  };
  try {
    layout.root = blockFields(lines, 0, lines.length, 0, STORE);
    for (const [name, field] of layout.root) {
      if (!["version", "refs", "records"].includes(name)) throw err(STORE, field.lineIdx, "unrecognized credential store layout");
      if (name === "version" && secret(field).value !== "1") throw err(STORE, field.lineIdx, "unrecognized credential store version");
    }
    layout.refFields = storeFields(lines, layout.root.get("refs"));
    layout.recordFields = storeFields(lines, layout.root.get("records"));
    for (const [name, field] of layout.refFields) {
      if (!REF_NAME.test(name)) throw err(STORE, field.lineIdx, "unrecognized credential reference name");
      layout.refs.set(name, secret(field));
    }
    for (const [name, record] of layout.recordFields) {
      const rec = { kind: null, env: [] };
      layout.records.set(name, rec);
      try {
        const fields = storeFields(lines, record);
        if (fields.has("kind")) rec.kind = secret(fields.get("kind")).value ?? null;
        if (rec.kind !== "grant" && rec.kind !== "api-key") throw err(STORE, record.lineIdx, "unrecognized credential record kind");
        if (fields.has("key")) {
          const key = secret(fields.get("key"));
          if (key.opaque) rec.opaque = true;
          else rec.key = key.value;
        }
        for (const [ref, field] of storeFields(lines, fields.get("env"))) {
          if (!REF_NAME.test(ref)) throw err(STORE, field.lineIdx, "unrecognized record credential reference");
          rec.env.push(ref);
        }
      } catch (e) {
        rec.opaque = true;
        layout.error ??= e.message;
      }
    }
    checkStoreLinks(lines);
  } catch (e) { layout.error = e.message; }
  return layout;
}

export function parseDshStore(text) {
  const { refs, records, error } = storeLayout(text);
  return { refs, records, error };
}

function editableStore(text) {
  const layout = storeLayout(text);
  if (layout.error) throw new DshError(layout.error);
  return layout;
}

// A following blank or sibling comment is not part of this credential.
function credentialEnd(lines, field) {
  let end = field.end;
  const indent = indentOf(lines[field.lineIdx]);
  while (end > field.lineIdx + 1) {
    const last = lines[end - 1];
    if (last.trim() && !(last.trimStart().startsWith("#") && indentOf(last) <= indent)) break;
    end--;
  }
  return end;
}

function storeHeader(line, empty) {
  return line.replace(/:\s*(?:\{\}\s*)?(#.*)?$/, (_, comment) => ":" + (empty ? " {}" : "") + (comment ? " " + comment : ""));
}

export function setDshStoreRef(text, name, value) {
  if (!REF_NAME.test(name))
    throw new Error(`"${name}" is not a credential reference name dsh can address`);
  if (typeof value !== "string" || /[\r\n]/.test(value))
    throw new Error("the key contains a line break — provider-sync will not write a multi-line credential");
  const line = `${name}: ${dq(value)}`;
  if (text.trim() === "") return { text: `version: 1\nrefs:\n  ${line}\n` };
  const { lines, eol, root, refFields } = editableStore(text);
  const refs = root.get("refs");
  const old = refFields.get(name);
  if (old) {
    const i = old.lineIdx;
    lines.splice(i, credentialEnd(lines, old) - i, pad(indentOf(lines[i])) + line);
  } else if (refs) {
    const first = refFields.values().next().value;
    lines[refs.lineIdx] = storeHeader(lines[refs.lineIdx], false);
    lines.splice(refs.lineIdx + 1, 0, pad(first ? indentOf(lines[first.lineIdx]) : 2) + line);
  } else {
    const version = root.get("version");
    lines.splice(version ? version.lineIdx + 1 : 0, 0, "refs:", "  " + line);
  }
  return { text: joinEol(lines, eol) };
}

// the reference name dsh's own settings UI generates for a provider's key:
// <ID>_API_KEY; like that UI, replace every run of non-alphanumerics with "_"
export function dshRefName(id) {
  let n = String(id).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!n) n = "PROVIDER";
  if (/^[0-9]/.test(n)) n = "_" + n;
  return n + "_API_KEY";
}

// Deleting a secret is the one store edit that must never guess: only a
// single-line `refs:` entry (plus its continuation lines, which are opaque and
// belong to it) or a whole `records:` block is removed. Anything written in a
// layout this reader does not recognize is left alone and reported.
function deleteStoreEntry(text, section, name) {
  const { lines, eol, root, refFields, recordFields } = editableStore(text);
  const fields = section === "refs" ? refFields : recordFields;
  const field = fields.get(name);
  if (!field) return { text, removed: false };
  lines.splice(field.lineIdx, credentialEnd(lines, field) - field.lineIdx);
  const at = root.get(section).lineIdx;
  if (fields.size === 1) lines[at] = storeHeader(lines[at], true);
  return { text: joinEol(lines, eol), removed: true };
}

export function deleteDshStoreRef(text, name) {
  return deleteStoreEntry(text, "refs", name);
}

export function deleteDshStoreRecord(text, recordKey) {
  return deleteStoreEntry(text, "records", recordKey);
}
