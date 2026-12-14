// ---------- verdict repair helpers ----------

/** Remove just the `<think>` and `</think>` tags, keeping the think content. Recovers
 *  the case where the model opened a JSON object inside the think block
 *  (e.g. `{"ok": false,`) and continued it after `</think>` (e.g. `"instruction": "..."}`)
 *  without re-emitting the opening `{`. */
export function unwrapThinkTags(raw) {
  return raw.replace(/<think>|<\/think>/g, "");
}

/** Strip every `<think>`…`</think>` block from `raw`, including the content. Useful as a
 *  last-resort variant when think content creates stray balanced `{}` that
 *  shadow the verdict JSON. */
export function stripThinkBlocks(raw) {
  return raw.replace(/<think>[\s\S]*?<\/think>/g, "");
}

/** Replace literal control characters (U+0000-U+001F) inside JSON string
 *  literals with their escape sequences. Models occasionally emit raw
 *  newlines or tabs inside string values when their output crosses a
 *  think-block boundary (e.g. `{"ok\n\n": true}` — the newlines are inside
 *  the string, but RFC 8259 forbids unescaped control chars in JSON strings).
 *  Quote- and escape-aware so we don't touch existing `\n` escape sequences
 *  or control chars that appear as JSON whitespace outside strings. */
export function repairControlCharsInStrings(s) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        esc = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inStr = false;
        continue;
      }
      if (code < 0x20) {
        if (ch === "\n") out += "\\n";
        else if (ch === "\r") out += "\\r";
        else if (ch === "\t") out += "\\t";
        else if (ch === "\b") out += "\\b";
        else if (ch === "\f") out += "\\f";
        else out += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') inStr = true;
    out += ch;
  }
  return out;
}

/** Strip whitespace from all keys of `obj`, returning a new object. Recovers
 *  cases where a model emitted `{"ok\n\n": true}` and after escape-repair
 *  the JSON key becomes `"ok"` + literal whitespace characters. */
export function normalizeKeys(obj) {
  const out = Object.create(null);
  for (const [k, v] of Object.entries(obj)) {
    out[k.replace(/\s+/g, "")] = v;
  }
  return out;
}

/** Every balanced `{...}` in `raw`, quote/escape aware, in closing order.
 *  Nested objects are emitted too: a truncated outer object (model ran out of
 *  tokens mid-verdict) never closes, so the inner ones are all that is left. */
export function jsonCandidates(raw) {
  const out = [];
  const stack = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") stack.push(i);
    else if (ch === "}" && stack.length > 0) {
      const start = stack.pop();
      if (stack.length < 16) out.push(raw.slice(start, i + 1));
    }
  }
  return out;
}
