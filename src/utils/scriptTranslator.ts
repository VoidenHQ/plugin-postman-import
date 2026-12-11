/**
 * Best-effort translation of a Postman `pm.*` pre-request/test script into
 * Voiden's `voiden.*` scripting API (see the voiden-scripting skill for the
 * full target API). Translation only happens if the ENTIRE script resolves
 * to recognized, safe patterns — if any line contains something this module
 * doesn't understand (unsupported control flow, an unrecognized chai matcher,
 * unsupported response/pm calls, custom helper functions, ...), the WHOLE
 * script is left untranslated and falls back to commented-out rendering.
 * Never a half-translated, half-commented script.
 *
 * Chai matcher → voiden.assert operator mapping is shared conceptually with
 * bruno-importer's and insomnia-importer's translators — all three tools
 * embed the same Chai.js BDD library, only the wrapping function names
 * (`pm.test`/`test`/`insomnia.test`, `pm.expect`/`expect`/`insomnia.expect`)
 * and field-access syntax differ.
 */

// Postman collapses 4 variable scopes (environment/collection/global/local)
// into Voiden's single runtime-variable store — a real simplification, not
// a perfect equivalent, but the only R/W store voiden.* scripting exposes.
const PM_VAR_SCOPES = ['environment', 'collectionVariables', 'globals', 'variables'];

// Chai matcher name → voiden.assert operator. `.to.match(regex)` is handled
// separately (translateMatchStatement below), not through this map — its
// argument is a regex literal, not a plain expression, so it needs its own
// extraction logic. Confirmed against voiden-scripting's actual runtime
// (plugins/voiden-scripting/src/lib/scriptEngine.ts's evaluateAssertion):
// the "matches" operator does `new RegExp(String(expected)).test(String(actual))`
// — `expected` must be the regex's plain source text (no `/.../ ` delimiters,
// no flags), not a RegExp object (`String(/foo/)` would stringify to the
// literal text `"/foo/"`, delimiters included, which `new RegExp(...)` would
// then treat as literal slash characters to match — silently wrong).
// Keys here are the plain matcher text as it actually appears in source code
// (e.g. "be.below", dot not escaped) — these double as regex capture-group
// lookup keys, so they must match exactly what `RegExpMatchArray` returns.
// Escaping for the regex ALTERNATION itself happens separately, in
// escapeForAlternation() below — never store an escaped key here.
const CHAI_MATCHER_MAP: Record<string, string> = {
  eql: '==',
  equal: '===',
  'be.above': '>',
  'be.greaterThan': '>',
  'be.at.least': '>=',
  'be.gte': '>=',
  'be.below': '<',
  'be.lessThan': '<',
  'be.at.most': '<=',
  'be.lte': '<=',
  include: 'contains',
  contain: 'contains',
};
// Negation only supported where unambiguous.
const CHAI_NOT_MATCHER_MAP: Record<string, string> = {
  eql: '!=',
  equal: '!==',
};
// Property-style matchers — no parens/argument.
const CHAI_PROPERTY_MATCHERS: Record<string, string> = {
  'be.true': 'truthy',
  'be.ok': 'truthy',
  'be.false': 'falsy',
};

function escapeForAlternation(keys: string[]): string {
  return keys.map((k) => k.replace(/\./g, '\\.')).join('|');
}

const MATCHER_ALTERNATION = escapeForAlternation(Object.keys(CHAI_MATCHER_MAP));

const ALLOWED_REQUEST_OBJECT_KEYS = new Set([
  'url',
  'method',
  'header',
  'headers',
  'body',
  'queryParams',
  'pathParams',
  'timeout',
  'followRedirects',
  'contentType',
]);

function skipStringLiteral(source: string, quoteIndex: number): number {
  const quote = source[quoteIndex];
  for (let i = quoteIndex + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (quote === '`' && ch === '$' && source[i + 1] === '{') {
      const exprEnd = findMatchingDelimiter(source, i + 1, '{', '}');
      if (exprEnd === -1) return source.length - 1;
      i = exprEnd;
      continue;
    }
    if (ch === quote) return i;
  }
  return source.length - 1;
}

function canStartRegexLiteral(source: string, slashIndex: number): boolean {
  for (let i = slashIndex - 1; i >= 0; i--) {
    const ch = source[i];
    if (/\s/.test(ch)) continue;
    if ('(=,:![!&|?{};\n\r'.includes(ch)) return true;
    const prevWord = source.slice(Math.max(0, i - 8), i + 1);
    return /\b(return|case|throw|typeof|void|delete|in|of)$/.test(prevWord);
  }
  return true;
}

function skipRegexLiteral(source: string, slashIndex: number): number {
  let inClass = false;
  for (let i = slashIndex + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') { inClass = true; continue; }
    if (ch === ']') { inClass = false; continue; }
    if (!inClass && ch === '/') {
      while (i + 1 < source.length && /[a-zA-Z]/.test(source[i + 1])) i++;
      return i;
    }
    if (ch === '\n') return slashIndex;
  }
  return slashIndex;
}

/**
 * Find the matching closing delimiter (`)`, `}`, `]`), skipping string literals,
 * template `${...}` interpolations, regex literals, and line/block comments.
 */
function findMatchingDelimiter(
  source: string,
  openIndex: number,
  openChar: '(' | '{' | '[',
  closeChar: ')' | '}' | ']',
): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringLiteral(source, i);
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) return -1;
      i = nl;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    if (ch === '/' && canStartRegexLiteral(source, i)) {
      const end = skipRegexLiteral(source, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text: string, delimiter = ','): string[] {
  const parts: string[] = [];
  let start = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringLiteral(text, i);
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === delimiter && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }

  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Transform JS source outside string literals and comments, keeping strings and
 * comments verbatim so identifiers inside quotes are never accidentally mutated.
 */
function mapOutsideStringsAndComments(source: string, transform: (chunk: string) => string): string {
  let result = '';
  let plainStart = 0;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      result += transform(source.slice(plainStart, i));
      const end = skipStringLiteral(source, i);
      result += source.slice(i, end + 1);
      plainStart = end + 1;
      i = end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      result += transform(source.slice(plainStart, i));
      const nl = source.indexOf('\n', i + 2);
      const end = nl === -1 ? source.length : nl;
      result += source.slice(i, end);
      plainStart = end;
      i = end - 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      result += transform(source.slice(plainStart, i));
      const endClose = source.indexOf('*/', i + 2);
      const end = endClose === -1 ? source.length : endClose + 2;
      result += source.slice(i, end);
      plainStart = end;
      i = end - 1;
    }
  }

  result += transform(source.slice(plainStart));
  return result;
}

function stripStringsAndComments(source: string): string {
  let code = '';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipStringLiteral(source, i);
      code += ' ';
      i = end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl - 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const endClose = source.indexOf('*/', i + 2);
      if (endClose === -1) break;
      i = endClose + 1;
      continue;
    }
    code += ch;
  }
  return code;
}

function hasIdentifierOutsideStringsAndComments(source: string, ident: string): boolean {
  const re = new RegExp(`\\b${ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  let found = false;
  mapOutsideStringsAndComments(source, (chunk) => {
    if (re.test(chunk)) found = true;
    return chunk;
  });
  return found;
}

function hasNonCommentCode(source: string): boolean {
  let code = '';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    code += ch;
  }
  return code.trim().length > 0;
}

interface ObjectEntry {
  key: string;
  rawKey: string;
  value: string;
}

function parseObjectLiteralEntries(objText: string): ObjectEntry[] | null {
  const trimmed = objText.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const inner = trimmed.slice(1, -1);
  const items = splitTopLevel(inner);
  const entries: ObjectEntry[] = [];

  for (const item of items) {
    if (!item) continue;
    if (item.startsWith('...')) return null;

    let colonIdx = -1;
    let depthParen = 0;
    let depthBrace = 0;
    let depthBracket = 0;
    for (let i = 0; i < item.length; i++) {
      const ch = item[i];
      if (ch === "'" || ch === '"' || ch === '`') {
        i = skipStringLiteral(item, i);
        continue;
      }
      if (ch === '(') depthParen++;
      else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
      else if (ch === '{') depthBrace++;
      else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
      else if (ch === '[') depthBracket++;
      else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
      else if (ch === ':' && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        colonIdx = i;
        break;
      }
    }

    if (colonIdx === -1) {
      if (/^[A-Za-z_$][\w$]*$/.test(item)) {
        entries.push({ key: item, rawKey: item, value: item });
        continue;
      }
      return null;
    }

    const rawKey = item.slice(0, colonIdx).trim();
    const value = item.slice(colonIdx + 1).trim();
    const quotedMatch = rawKey.match(/^(['"])(.*)\1$/);
    const key = quotedMatch ? quotedMatch[2] : rawKey;
    if (!key || !value || rawKey.startsWith('[')) return null;
    entries.push({ key, rawKey, value });
  }

  return entries;
}

function unquoteStringLiteral(expr: string): string | null {
  const trimmed = expr.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function formatObjectEntries(entries: Array<{ rawKey: string; value: string }>, multiline: boolean, baseIndent = ''): string {
  if (entries.length === 0) return '{}';
  if (!multiline) {
    return `{ ${entries.map((e) => `${e.rawKey}: ${e.value}`).join(', ')} }`;
  }
  const innerIndent = `${baseIndent}  `;
  const lines = entries.map((e) => {
    const valLines = e.value.split(/\r?\n/);
    if (valLines.length <= 1) {
      return `${innerIndent}${e.rawKey}: ${e.value},`;
    }
    return `${innerIndent}${e.rawKey}: ${valLines.join('\n')},`;
  });
  return `{\n${lines.join('\n')}\n${baseIndent}}`;
}

function normalizeHeaderValue(valueExpr: string): string | null {
  const trimmed = valueExpr.trim();
  if (trimmed.startsWith('[')) {
    if (!trimmed.endsWith(']')) return null;
    const rawItems = splitTopLevel(trimmed.slice(1, -1));
    const normalizedItems: string[] = [];
    for (const item of rawItems) {
      if (!item) continue;
      if (item.startsWith('{') && item.endsWith('}')) {
        const entries = parseObjectLiteralEntries(item);
        if (!entries) return null;
        const outEntries: Array<{ rawKey: string; value: string }> = [];
        for (const e of entries) {
          if (e.key === 'key' || e.key === 'value' || e.key === 'enabled') {
            outEntries.push({ rawKey: e.rawKey, value: e.value });
          } else if (e.key === 'disabled') {
            if (e.value === 'true') outEntries.push({ rawKey: 'enabled', value: 'false' });
            else if (e.value === 'false') outEntries.push({ rawKey: 'enabled', value: 'true' });
            else outEntries.push({ rawKey: 'enabled', value: `!(${e.value})` });
          }
        }
        normalizedItems.push(formatObjectEntries(outEntries, false));
      } else {
        normalizedItems.push(item);
      }
    }
    const multiline = trimmed.includes('\n');
    return multiline
      ? `[\n${normalizedItems.map((it) => `    ${it}`).join(',\n')}\n  ]`
      : `[${normalizedItems.join(', ')}]`;
  }
  return trimmed;
}

function headersSpecifyContentType(headersExpr: string | undefined): boolean {
  if (!headersExpr) return false;
  return /['"]content-type['"]/i.test(headersExpr);
}

function buildUrlEncodedExpression(urlencodedVal: string): string | null {
  const trimmed = urlencodedVal.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const items = splitTopLevel(trimmed.slice(1, -1));
    const pairs: string[] = [];
    for (const item of items) {
      if (!item) continue;
      const entries = parseObjectLiteralEntries(item);
      if (!entries) {
        return `new URLSearchParams((Array.isArray(${trimmed}) ? ${trimmed} : []).filter((p) => !p.disabled).map((p) => [String(p.key ?? ""), String(p.value ?? "")])).toString()`;
      }
      const disabledEntry = entries.find((e) => e.key === 'disabled');
      if (disabledEntry?.value === 'true') continue;
      const keyEntry = entries.find((e) => e.key === 'key');
      const valEntry = entries.find((e) => e.key === 'value');
      if (!keyEntry) return null;
      const valExpr = valEntry ? valEntry.value : '""';
      pairs.push(`[${keyEntry.value}, ${valExpr}]`);
    }
    return `new URLSearchParams([${pairs.join(', ')}]).toString()`;
  }

  return `new URLSearchParams((Array.isArray(${trimmed}) ? ${trimmed} : []).filter((p) => !p.disabled).map((p) => [String(p.key ?? ""), String(p.value ?? "")])).toString()`;
}

/**
 * Normalize a Postman request object literal into Voiden's `VdSendRequestOptions`:
 * - `url: { raw }` -> `url: raw`
 * - `header` -> `headers`
 * - `body: { mode: 'raw', raw }` -> `body: raw`
 * - `body: { mode: 'urlencoded', urlencoded }` -> `body: new URLSearchParams(...).toString()` + `contentType`
 */
function normalizePostmanRequestObjectLiteral(objText: string, baseIndent = ''): string | null {
  const entries = parseObjectLiteralEntries(objText);
  if (!entries) return null;

  const multiline = objText.includes('\n');
  const normalizedEntries: Array<{ rawKey: string; value: string }> = [];
  let headerExprForCtCheck: string | undefined;
  let hasContentTypeField = false;
  let inferredContentType: string | undefined;

  for (const entry of entries) {
    if (!ALLOWED_REQUEST_OBJECT_KEYS.has(entry.key)) {
      return null;
    }

    if (entry.key === 'url') {
      const urlVal = entry.value.trim();
      if (urlVal.startsWith('{') && urlVal.endsWith('}')) {
        const urlEntries = parseObjectLiteralEntries(urlVal);
        const rawEntry = urlEntries?.find((u) => u.key === 'raw');
        if (!rawEntry) return null;
        normalizedEntries.push({ rawKey: 'url', value: rawEntry.value });
      } else {
        normalizedEntries.push({ rawKey: 'url', value: urlVal });
      }
      continue;
    }

    if (entry.key === 'header' || entry.key === 'headers') {
      const normalizedHeader = normalizeHeaderValue(entry.value);
      if (!normalizedHeader) return null;
      headerExprForCtCheck = normalizedHeader;
      normalizedEntries.push({ rawKey: 'headers', value: normalizedHeader });
      continue;
    }

    if (entry.key === 'body') {
      const bodyVal = entry.value.trim();
      if (bodyVal.startsWith('{') && bodyVal.endsWith('}')) {
        const bodyEntries = parseObjectLiteralEntries(bodyVal);
        if (!bodyEntries) return null;
        const modeEntry = bodyEntries.find((b) => b.key === 'mode');
        if (!modeEntry) {
          normalizedEntries.push({ rawKey: 'body', value: bodyVal });
          continue;
        }
        const mode = unquoteStringLiteral(modeEntry.value);
        if (mode === 'raw') {
          const rawEntry = bodyEntries.find((b) => b.key === 'raw');
          normalizedEntries.push({ rawKey: 'body', value: rawEntry ? rawEntry.value : '""' });
          const optionsEntry = bodyEntries.find((b) => b.key === 'options');
          if (optionsEntry && /language\s*:\s*['"]json['"]/.test(optionsEntry.value)) {
            inferredContentType = '"application/json"';
          }
          continue;
        }
        if (mode === 'urlencoded') {
          const urlencodedEntry = bodyEntries.find((b) => b.key === 'urlencoded');
          if (!urlencodedEntry) return null;
          const expr = buildUrlEncodedExpression(urlencodedEntry.value);
          if (!expr) return null;
          normalizedEntries.push({ rawKey: 'body', value: expr });
          inferredContentType = '"application/x-www-form-urlencoded"';
          continue;
        }
        return null;
      }
      normalizedEntries.push({ rawKey: 'body', value: bodyVal });
      continue;
    }

    if (entry.key === 'contentType') hasContentTypeField = true;
    normalizedEntries.push({ rawKey: entry.rawKey, value: entry.value });
  }

  if (inferredContentType && !hasContentTypeField && !headersSpecifyContentType(headerExprForCtCheck)) {
    normalizedEntries.push({ rawKey: 'contentType', value: inferredContentType });
  }

  const formatted = formatObjectEntries(normalizedEntries, multiline, baseIndent);
  if (hasForeignToken(stripStringsAndComments(formatted))) return null;
  return formatted;
}

function normalizePostmanRequestArg(
  rawArg: string,
  baseIndent = '',
): { expr: string; isInlineObject: boolean } | null {
  const substituted = substituteKnownCalls(rawArg.trim());
  if (!substituted) return null;

  if (substituted.startsWith('{') && substituted.endsWith('}')) {
    const normalized = normalizePostmanRequestObjectLiteral(substituted, baseIndent);
    if (!normalized) return null;
    return { expr: normalized, isInlineObject: true };
  }

  if (hasForeignToken(stripStringsAndComments(substituted))) return null;
  return { expr: substituted, isInlineObject: false };
}

interface ParsedCallback {
  errParam: string | null;
  resParam: string | null;
  bodyText: string;
}

function parseCallbackArg(rawCallback: string): ParsedCallback | null {
  const trimmed = rawCallback.trim();
  let paramsRaw = '';
  let afterParams = '';

  const arrowMatch = trimmed.match(/^(?:async\s+)?\(([^)]*)\)\s*=>\s*([\s\S]+)$/);
  if (arrowMatch) {
    paramsRaw = arrowMatch[1];
    afterParams = arrowMatch[2].trim();
  } else {
    const fnMatch = trimmed.match(/^(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)\s*([\s\S]+)$/);
    if (!fnMatch) return null;
    paramsRaw = fnMatch[1];
    afterParams = fnMatch[2].trim();
  }

  const params = paramsRaw.trim() ? paramsRaw.split(',').map((p) => p.trim()) : [];
  if (params.length > 2) return null;
  for (const p of params) {
    if (!/^[A-Za-z_$][\w$]*$/.test(p)) return null;
  }

  let bodyText = afterParams;
  if (afterParams.startsWith('{')) {
    const closeIdx = findMatchingDelimiter(afterParams, 0, '{', '}');
    if (closeIdx === -1 || afterParams.slice(closeIdx + 1).trim() !== '') return null;
    bodyText = afterParams.slice(1, closeIdx);
  }

  return {
    errParam: params[0] ?? null,
    resParam: params[1] ?? null,
    bodyText,
  };
}

/**
 * Translate Postman response accesses on the callback's response variable (`res`)
 * into Voiden's `ScriptResponse` fields. Rejects unsupported Postman `Response`
 * / header-list methods so we never emit broken runtime calls.
 */
function substituteCallbackResponseMembers(source: string, resParam: string | null): string | null {
  if (!resParam) return source;
  const escaped = resParam.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  let unsupported = false;
  const checkUnsupported = (chunk: string) => {
    const unsupportedRe = new RegExp(
      `\\b${escaped}\\.(?:headers\\.(?:has|all|add|remove|upsert|each|map|filter|toObject|getHeaders)\\b|cookies\\.|reason\\s*\\(|size\\s*\\(|stream\\s*\\(|dataURI\\s*\\(|to\\b)`,
    );
    if (unsupportedRe.test(chunk)) unsupported = true;
    return chunk;
  };
  mapOutsideStringsAndComments(source, checkUnsupported);
  if (unsupported) return null;

  let withHeaders = source;
  const headerGetRe = new RegExp(`\\b${escaped}\\.headers\\.get\\s*\\(`, 'g');
  let searchPos = 0;
  let built = '';
  for (;;) {
    headerGetRe.lastIndex = searchPos;
    const m = headerGetRe.exec(withHeaders);
    if (!m) {
      built += withHeaders.slice(searchPos);
      break;
    }
    const callIdx = m.index;
    if (isInsideStringOrComment(withHeaders, callIdx)) {
      built += withHeaders.slice(searchPos, headerGetRe.lastIndex);
      searchPos = headerGetRe.lastIndex;
      continue;
    }
    const openIdx = callIdx + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(withHeaders, openIdx, '(', ')');
    if (closeIdx === -1) return null;
    const innerArg = withHeaders.slice(openIdx + 1, closeIdx).trim();
    built += withHeaders.slice(searchPos, callIdx);
    built += `${resParam}.headers[${innerArg}]`;
    searchPos = closeIdx + 1;
  }
  withHeaders = built;

  const jsonTextRe = new RegExp(`\\b${escaped}\\.(?:json|text)\\s*\\(\\s*\\)`, 'g');
  const propMap: Record<string, string> = {
    code: 'status',
    status: 'statusText',
    responseTime: 'time',
    responseSize: 'size',
  };
  const propRe = new RegExp(`\\b${escaped}\\.(code|status|responseTime|responseSize)\\b`, 'g');

  return mapOutsideStringsAndComments(withHeaders, (chunk) =>
    chunk
      .replace(jsonTextRe, `${resParam}.body`)
      .replace(propRe, (_, prop) => `${resParam}.${propMap[prop] ?? prop}`),
  );
}

function isInsideStringOrComment(source: string, targetIndex: number): boolean {
  for (let i = 0; i < targetIndex; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipStringLiteral(source, i);
      if (end >= targetIndex) return true;
      i = end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      const end = nl === -1 ? source.length : nl;
      if (end > targetIndex) return true;
      i = end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      const end = close === -1 ? source.length : close + 1;
      if (end >= targetIndex) return true;
      i = end;
    }
  }
  return false;
}

interface ErrGuardExtraction {
  errBlock: string;
  successBlock: string;
}

function matchErrCondition(condition: string, errParam: string): 'if_err' | 'if_not_err' | null {
  const c = condition.trim();
  const escaped = errParam.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (
    new RegExp(`^${escaped}$`).test(c) ||
    new RegExp(`^Boolean\\(\\s*${escaped}\\s*\\)$`).test(c) ||
    new RegExp(`^${escaped}\\s*!==?\\s*(?:null|undefined)$`).test(c) ||
    new RegExp(`^(?:null|undefined)\\s*!==?\\s*${escaped}$`).test(c)
  ) {
    return 'if_err';
  }
  if (
    new RegExp(`^!\\s*${escaped}$`).test(c) ||
    new RegExp(`^!\\s*Boolean\\(\\s*${escaped}\\s*\\)$`).test(c) ||
    new RegExp(`^${escaped}\\s*===?\\s*(?:null|undefined)$`).test(c) ||
    new RegExp(`^(?:null|undefined)\\s*===?\\s*${escaped}$`).test(c)
  ) {
    return 'if_not_err';
  }
  return null;
}

function readNextStatementEnd(source: string, start: number): number {
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringLiteral(source, i);
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) return source.length;
      i = nl - 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return source.length;
      i = end + 1;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      if (ch === ';') return i + 1;
      if (ch === '\n') {
        const rest = source.slice(i + 1).trimStart();
        if (!rest.startsWith('.')) return i + 1;
      }
    }
  }
  return source.length;
}

function skipLeadingSpaceAndComments(source: string, pos: number): number {
  let i = pos;
  while (i < source.length) {
    if (/\s/.test(source[i])) { i++; continue; }
    if (source[i] === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) return source.length;
      i = nl + 1;
      continue;
    }
    if (source[i] === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return source.length;
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function extractLeadingErrGuard(bodyText: string, errParam: string): ErrGuardExtraction | null {
  const start = skipLeadingSpaceAndComments(bodyText, 0);
  const leadingPrefix = bodyText.slice(0, start).trim();
  const afterLead = bodyText.slice(start);

  const ifMatch = afterLead.match(/^if\s*\(/);
  if (!ifMatch) {
    return {
      errBlock: bodyText,
      successBlock: '',
    };
  }

  const openParen = ifMatch[0].length - 1;
  const closeParen = findMatchingDelimiter(afterLead, openParen, '(', ')');
  if (closeParen === -1) return null;

  const condition = afterLead.slice(openParen + 1, closeParen);
  const guardKind = matchErrCondition(condition, errParam);
  if (!guardKind) return null;

  const afterCondIdx = skipLeadingSpaceAndComments(afterLead, closeParen + 1);
  let thenBody = '';
  let afterThenIdx = afterCondIdx;
  if (afterLead[afterCondIdx] === '{') {
    const closeBrace = findMatchingDelimiter(afterLead, afterCondIdx, '{', '}');
    if (closeBrace === -1) return null;
    thenBody = afterLead.slice(afterCondIdx + 1, closeBrace);
    afterThenIdx = closeBrace + 1;
  } else {
    const stmtEnd = readNextStatementEnd(afterLead, afterCondIdx);
    thenBody = afterLead.slice(afterCondIdx, stmtEnd);
    afterThenIdx = stmtEnd;
  }

  const afterElseCheckIdx = skipLeadingSpaceAndComments(afterLead, afterThenIdx);
  let elseBody = '';
  let afterGuardIdx = afterThenIdx;
  if (/^else\b/.test(afterLead.slice(afterElseCheckIdx))) {
    const afterElseKw = skipLeadingSpaceAndComments(afterLead, afterElseCheckIdx + 4);
    if (/^if\b/.test(afterLead.slice(afterElseKw))) return null;
    if (afterLead[afterElseKw] === '{') {
      const closeElse = findMatchingDelimiter(afterLead, afterElseKw, '{', '}');
      if (closeElse === -1) return null;
      elseBody = afterLead.slice(afterElseKw + 1, closeElse);
      afterGuardIdx = closeElse + 1;
    } else {
      const stmtEnd = readNextStatementEnd(afterLead, afterElseKw);
      elseBody = afterLead.slice(afterElseKw, stmtEnd);
      afterGuardIdx = stmtEnd;
    }
  }

  const trailing = afterLead.slice(afterGuardIdx);
  const prependPrefix = (text: string) =>
    leadingPrefix && hasNonCommentCode(text) ? `${leadingPrefix}\n${text.trim()}` : text.trim();

  if (guardKind === 'if_err') {
    return {
      errBlock: thenBody.trim(),
      successBlock: prependPrefix([elseBody.trim(), trailing.trim()].filter(Boolean).join('\n')),
    };
  }

  return {
    errBlock: elseBody.trim(),
    successBlock: prependPrefix([thenBody.trim(), trailing.trim()].filter(Boolean).join('\n')),
  };
}

function stripTrailingBareReturn(errBlock: string): string {
  const lines = errBlock.split(/\r?\n/);
  const filtered: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const restHasCode = lines.slice(i + 1).some((l) => l.trim() !== '' && !l.trim().startsWith('//'));
    if (!restHasCode) {
      if (/^return\s*;?$/.test(t)) {
        continue;
      }
      const retExprMatch = t.match(/^return\s+([\s\S]+)$/);
      if (retExprMatch) {
        filtered.push(retExprMatch[1]);
        continue;
      }
    }
    filtered.push(lines[i]);
  }
  return filtered.join('\n').trim();
}

const DISALLOWED_CALLBACK_CONTROL_RE = /\b(if|else|for|while|do|switch|try|catch|finally|throw|with|function|class|return)\b|=>/;

/**
 * Translate statements inside a `pm.sendRequest` callback branch (`try` or `catch`)
 * using strict statement validation: allows comments, `pm.test`, Chai/Voiden assertions,
 * `voiden.*` mutations/calls, `const`/`let`/`var` declarations, and plain assignments.
 * Returns `null` if any unsupported construct or remaining `pm.*` token is found.
 */
function translateCallbackBranch(branchCode: string): string[] | null {
  const trimmedBranch = branchCode.trim();
  if (!trimmedBranch) return [];

  const substituted = substituteKnownCalls(trimmedBranch);
  const rawLines = joinChainedMethodLines(substituted.split(/\r?\n/));
  const out: string[] = [];
  let inTestBlock = false;
  let currentTestName: string | null = null;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (trimmed === '') { out.push(''); continue; }
    if (trimmed.startsWith('//')) { out.push(trimmed); continue; }

    if (braceDepth > 0 || parenDepth > 0 || bracketDepth > 0) {
      const codeOnly = stripStringsAndComments(trimmed);
      if (hasForeignToken(codeOnly) || DISALLOWED_CALLBACK_CONTROL_RE.test(codeOnly)) return null;
      out.push(trimmed);
      updateNestingDepths(trimmed, (dB, dP, dK) => {
        braceDepth += dB;
        parenDepth += dP;
        bracketDepth += dK;
      });
      continue;
    }

    if (!inTestBlock) {
      const openMatch = trimmed.match(TEST_OPEN_RE);
      if (openMatch) { inTestBlock = true; currentTestName = openMatch[2]; continue; }
    }
    if (inTestBlock && TEST_CLOSE_RE.test(trimmed)) { inTestBlock = false; currentTestName = null; continue; }

    const translatedLine = translateSingleStatement(trimmed, currentTestName);
    if (translatedLine !== null) {
      for (const piece of translatedLine.split('\n')) {
        out.push(piece);
      }
      continue;
    }

    const codeOnly = stripStringsAndComments(trimmed);
    if (hasForeignToken(codeOnly)) return null;
    if (/\bpm\.\w|\bpm\.test\(|\bpm\.expect\(/.test(codeOnly)) return null;
    if (DISALLOWED_CALLBACK_CONTROL_RE.test(codeOnly)) return null;

    const isAllowed =
      /^voiden\.[A-Za-z_.$[\]"']+\s*(\(|=)/.test(codeOnly) ||
      /^(?:const|let|var)\s+/.test(codeOnly) ||
      /^[A-Za-z_$][\w$.[\]]*\s*=(?!=)/.test(codeOnly);
    if (!isAllowed) return null;

    out.push(trimmed);
    updateNestingDepths(trimmed, (dB, dP, dK) => {
      braceDepth += dB;
      parenDepth += dP;
      bracketDepth += dK;
    });
  }

  if (inTestBlock || braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) return null;
  return out;
}

function updateNestingDepths(line: string, apply: (dBrace: number, dParen: number, dBracket: number) => void): void {
  let dBrace = 0;
  let dParen = 0;
  let dBracket = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringLiteral(line, i);
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === '{') dBrace++;
    else if (ch === '}') dBrace--;
    else if (ch === '(') dParen++;
    else if (ch === ')') dParen--;
    else if (ch === '[') dBracket++;
    else if (ch === ']') dBracket--;
  }
  apply(dBrace, dParen, dBracket);
}

function indentLines(lines: string[], prefix: string): string[] {
  return lines.map((line) => (line === '' ? '' : `${prefix}${line}`));
}

interface TranslatedSendRequest {
  code: string;
  normalizedVarDecl?: { varName: string; normalizedExpr: string };
}

function translateSendRequestCall(
  argsText: string,
  declaredInlineRequests: Map<string, { start: number; end: number; valueText: string; isConst: boolean; varName: string }>,
  declaredTopLevelNames: Set<string>,
): TranslatedSendRequest | null {
  const args = splitTopLevel(argsText);
  if (args.length < 1 || args.length > 2) return null;

  let reqExpr: string;
  let normalizedVarDecl: { varName: string; normalizedExpr: string } | undefined;

  const rawArg0 = args[0].trim();
  if (/^[A-Za-z_$][\w$]*$/.test(rawArg0) && declaredInlineRequests.has(rawArg0)) {
    const decl = declaredInlineRequests.get(rawArg0)!;
    const norm = normalizePostmanRequestArg(decl.valueText);
    if (!norm) return null;
    reqExpr = rawArg0;
    normalizedVarDecl = { varName: decl.varName, normalizedExpr: norm.expr };
  } else {
    const norm = normalizePostmanRequestArg(rawArg0);
    if (!norm) return null;
    reqExpr = norm.expr;
  }

  if (args.length === 1) {
    return {
      code: `await voiden.sendRequest(${reqExpr});`,
      normalizedVarDecl,
    };
  }

  const parsedCb = parseCallbackArg(args[1]);
  if (!parsedCb) return null;

  const { errParam, resParam, bodyText } = parsedCb;
  const errUsed = Boolean(errParam && hasIdentifierOutsideStringsAndComments(bodyText, errParam));
  const resUsed = Boolean(resParam && hasIdentifierOutsideStringsAndComments(bodyText, resParam));
  const callExpr = `await voiden.sendRequest(${reqExpr});`;

  if (!errUsed) {
    const rewrittenSuccess = substituteCallbackResponseMembers(bodyText, resParam);
    if (rewrittenSuccess === null) return null;
    const translatedLines = translateCallbackBranch(rewrittenSuccess);
    if (translatedLines === null) return null;

    const headLine = resParam && resUsed ? `const ${resParam} = ${callExpr}` : callExpr;
    const allLines = [headLine, ...translatedLines];

    if (resParam && resUsed && declaredTopLevelNames.has(resParam)) {
      return {
        code: ['{', ...indentLines(allLines, '  '), '}'].join('\n'),
        normalizedVarDecl,
      };
    }
    if (resParam && resUsed) {
      declaredTopLevelNames.add(resParam);
    }

    return {
      code: allLines.join('\n'),
      normalizedVarDecl,
    };
  }

  const extracted = extractLeadingErrGuard(bodyText, errParam!);
  if (!extracted) return null;

  if (resParam && hasIdentifierOutsideStringsAndComments(extracted.errBlock, resParam)) {
    return null;
  }
  if (hasIdentifierOutsideStringsAndComments(extracted.successBlock, errParam!)) {
    return null;
  }

  const rewrittenSuccess = substituteCallbackResponseMembers(extracted.successBlock, resParam);
  if (rewrittenSuccess === null) return null;

  const cleanedErrBlock = stripTrailingBareReturn(extracted.errBlock);
  const translatedSuccess = translateCallbackBranch(rewrittenSuccess);
  const translatedErr = translateCallbackBranch(cleanedErrBlock);
  if (translatedSuccess === null || translatedErr === null) return null;

  const tryHead = resParam && resUsed ? `const ${resParam} = ${callExpr}` : callExpr;
  const tryBody = [tryHead, ...translatedSuccess];
  const catchBody = translatedErr.some((l) => l.trim() !== '') ? translatedErr : ['// ignored error'];

  return {
    code: [
      'try {',
      ...indentLines(tryBody, '  '),
      `} catch (${errParam}) {`,
      ...indentLines(catchBody, '  '),
      '}',
    ].join('\n'),
    normalizedVarDecl,
  };
}

function findStatementSendRequestSpans(
  source: string,
): Array<{ start: number; end: number; argsText: string }> | null {
  const spans: Array<{ start: number; end: number; argsText: string }> = [];
  const callRe = /\bpm\.sendRequest\s*\(/g;
  let pos = 0;

  for (;;) {
    callRe.lastIndex = pos;
    const match = callRe.exec(source);
    if (!match) break;

    const idx = match.index;
    if (isInsideStringOrComment(source, idx)) {
      pos = callRe.lastIndex;
      continue;
    }

    let leftCursor = idx - 1;
    while (leftCursor >= 0 && (source[leftCursor] === ' ' || source[leftCursor] === '\t')) {
      leftCursor--;
    }
    if (leftCursor >= 0 && !'\n\r;{'.includes(source[leftCursor])) {
      return null;
    }

    const openParen = idx + match[0].length - 1;
    const closeParen = findMatchingDelimiter(source, openParen, '(', ')');
    if (closeParen === -1) return null;

    let stmtEnd = closeParen + 1;
    while (stmtEnd < source.length && (source[stmtEnd] === ' ' || source[stmtEnd] === '\t')) {
      stmtEnd++;
    }
    if (source[stmtEnd] === ';') {
      stmtEnd++;
    } else {
      const restOfLine = source.slice(stmtEnd).split(/\r?\n/)[0].trim();
      if (restOfLine && !restOfLine.startsWith('//')) {
        return null;
      }
    }

    spans.push({
      start: idx,
      end: stmtEnd,
      argsText: source.slice(openParen + 1, closeParen),
    });
    pos = stmtEnd;
  }

  return spans;
}

function collectTopLevelObjectDeclarations(
  source: string,
): Map<string, { start: number; end: number; valueText: string; isConst: boolean; varName: string }> {
  const map = new Map<string, { start: number; end: number; valueText: string; isConst: boolean; varName: string }>();
  const declRe = /(?:^|[\n\r;])\s*(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g;
  let pos = 0;

  for (;;) {
    declRe.lastIndex = pos;
    const match = declRe.exec(source);
    if (!match) break;

    const openBraceIdx = match.index + match[0].length - 1;
    if (isInsideStringOrComment(source, openBraceIdx)) {
      pos = declRe.lastIndex;
      continue;
    }

    const closeBraceIdx = findMatchingDelimiter(source, openBraceIdx, '{', '}');
    if (closeBraceIdx === -1) {
      pos = declRe.lastIndex;
      continue;
    }

    map.set(match[2], {
      start: openBraceIdx,
      end: closeBraceIdx + 1,
      valueText: source.slice(openBraceIdx, closeBraceIdx + 1),
      isConst: match[1] === 'const',
      varName: match[2],
    });
    pos = closeBraceIdx + 1;
  }

  return map;
}

/**
 * Apply all the direct pm.* → voiden.* substitutions that are safe anywhere
 * in an expression (not just as a whole statement) — variable get/set,
 * response/request field access, console.log. Runs BEFORE assert-line
 * matching so a variable call nested inside an expect() argument (e.g.
 * `pm.environment.get("uid")` inside `.to.eql("x" + pm.environment.get("uid"))`)
 * is already voiden.* by the time that line is checked.
 */
function substituteKnownCalls(text: string): string {
  let out = text;
  for (const scope of PM_VAR_SCOPES) {
    out = out.replace(new RegExp(`pm\\.${scope}\\.set\\(`, 'g'), 'voiden.variables.set(');
    out = out.replace(new RegExp(`pm\\.${scope}\\.get\\(`, 'g'), 'voiden.variables.get(');
    out = out.replace(new RegExp(`pm\\.${scope}\\.unset\\(`, 'g'), 'voiden.variables.unset(');
    out = out.replace(new RegExp(`pm\\.${scope}\\.clear\\(`, 'g'), 'voiden.variables.clear(');
  }
  out = out.replace(/pm\.response\.json\(\)/g, 'voiden.response.body');
  out = out.replace(/pm\.response\.text\(\)/g, 'voiden.response.body');
  out = out.replace(/pm\.response\.code\b/g, 'voiden.response.status');
  out = out.replace(/pm\.response\.status\b/g, 'voiden.response.statusText');
  out = out.replace(/pm\.response\.responseTime\b/g, 'voiden.response.time');
  out = out.replace(/pm\.response\.responseSize\b/g, 'voiden.response.size');
  out = out.replace(/pm\.response\.headers\.get\((.+?)\)/g, 'voiden.response.headers[$1]');
  out = out.replace(/pm\.request\.headers\.add\(/g, 'voiden.request.headers.push(');
  out = out.replace(/pm\.request\.headers\.remove\(/g, 'voiden.request.headers.remove(');
  out = out.replace(/pm\.request\.url\b/g, 'voiden.request.url');
  out = out.replace(/pm\.request\.method\b/g, 'voiden.request.method');
  out = out.replace(/pm\.request\.body\.raw\b/g, 'voiden.request.body');
  out = out.replace(/console\.log\(/g, 'voiden.log(');
  return out;
}

// A captured sub-expression (the "actual" or "arg" inside expect(...)) must
// itself be free of any remaining pm.* token before the match is accepted —
// matching the outer expect(...).to.X(...) shape is not enough on its own.
// Without this, something like
// `pm.expect(pm.response.headers.get("x")).to.eql(y)` — a call this module
// doesn't substitute — would shape-match and get accepted with a literal,
// untranslated pm.* call left inside the "safe" output, exactly the
// half-translated result this module exists to prevent.
function hasForeignToken(expr: string): boolean {
  return /\bpm\.\w/.test(expr);
}

/**
 * Translate one `pm.expect(EXPR).to.MATCHER(ARG)` / `.to.be.true` statement.
 * Returns null if unrecognized. `testName` is the enclosing `pm.test("...",
 * ...)`'s description, if any — carried through as `voiden.assert`'s
 * message argument so it isn't silently lost (Postman's own test runner
 * surfaces that string per-assertion in its report; dropping it would make
 * a failure harder to place than the original script was).
 */
function translateExpectStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();

  for (const [matcher, op] of Object.entries(CHAI_PROPERTY_MATCHERS)) {
    const re = new RegExp(`^pm\\.expect\\((.+)\\)\\s*\\.to\\.${matcher.replace(/\./g, '\\.')}\\s*;?$`);
    const m = trimmed.match(re);
    if (m) {
      if (hasForeignToken(m[1])) return null;
      const messageArg = testName !== null ? `, undefined, ${JSON.stringify(testName)}` : '';
      return `voiden.assert(${m[1]}, "${op}"${messageArg});`;
    }
  }

  const callRe = new RegExp(`^pm\\.expect\\((.+?)\\)\\s*\\.to\\.(not\\.)?(${MATCHER_ALTERNATION})\\((.*)\\)\\s*;?$`);
  const m = trimmed.match(callRe);
  if (!m) return null;
  const [, actual, notPrefix, matcher, arg] = m;
  const op = notPrefix ? CHAI_NOT_MATCHER_MAP[matcher] : CHAI_MATCHER_MAP[matcher];
  if (!op) return null; // negation not supported for this particular matcher
  if (hasForeignToken(actual) || hasForeignToken(arg)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${actual}, "${op}", ${arg}${messageArg});`;
}

/** Postman's `pm.response.to.have.status(n)` shorthand — no expect()/test() involved. */
function translateStatusShorthand(line: string, testName: string | null): string | null {
  const m = line.trim().match(/^pm\.response\.to\.have\.status\((.+?)\)\s*;?$/);
  if (!m) return null;
  if (hasForeignToken(m[1])) return null;
  const message = testName ?? `Status is ${m[1].replace(/["'`]/g, '')}`;
  return `voiden.assert(voiden.response.status, "==", ${m[1]}, ${JSON.stringify(message)});`;
}

/**
 * Postman's `pm.response.to.be.json` shorthand — a bare Chai property-getter
 * statement (no call, no expect() wrapper) that validates the response's
 * Content-Type. Approximated as a header-contains check rather than
 * re-parsing the body (Voiden's response.body is already parsed if JSON, so
 * there's nothing left to re-validate there).
 */
function translateJsonShorthand(line: string, testName: string | null): string | null {
  const m = line.trim().match(/^pm\.response\.to\.be\.json\s*;?$/);
  if (!m) return null;
  const message = testName ?? 'Response is JSON';
  return `voiden.assert(voiden.response.headers["content-type"], "contains", "json", ${JSON.stringify(message)});`;
}

/**
 * `pm.expect(EXPR).to.(not.)have.property(ARG)` — Chai's property-existence
 * matcher. Approximated via voiden.assert's "truthy"/"falsy" on a bracket
 * access, since there's no dedicated "has property" operator. This is not a
 * perfect equivalent — a property present but holding a falsy value (`0`,
 * `""`, `false`) would read as "missing" here — but it's the right call for
 * the overwhelmingly common case (checking a key exists on a JSON body).
 */
function translatePropertyStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^pm\.expect\((.+?)\)\s*\.to\.(not\.)?have\.property\((.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, notPrefix, arg] = m;
  if (hasForeignToken(actual) || hasForeignToken(arg)) return null;
  const op = notPrefix ? 'falsy' : 'truthy';
  const messageArg = testName !== null ? `, undefined, ${JSON.stringify(testName)}` : '';
  return `voiden.assert((${actual})[${arg}], "${op}"${messageArg});`;
}

/**
 * `pm.expect(EXPR).to.be.within(MIN, MAX)` — Chai's inclusive-range matcher
 * (the shape behind Postman's own common `.to.be.within(200, 299)` status-
 * range idiom). There's no single `voiden.assert` operator for "between", so
 * this expands into two calls (`>=` MIN and `<=` MAX) that must both pass —
 * equivalent to the original range check. The negated form
 * (`.to.not.within(...)`, meaning "outside the range") isn't handled: that's
 * an OR of two conditions, which can't be expressed as two independent
 * `voiden.assert` calls that both need to pass, so it correctly falls
 * through to the unrecognized-construct path instead.
 */
function translateWithinStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^pm\.expect\((.+?)\)\s*\.to\.be\.within\((.+?),\s*(.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, min, max] = m;
  if (hasForeignToken(actual) || hasForeignToken(min) || hasForeignToken(max)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${actual}, ">=", ${min}${messageArg});\nvoiden.assert(${actual}, "<=", ${max}${messageArg});`;
}

/**
 * `pm.expect(EXPR).to.match(/pattern/)` — Chai's regex-match matcher.
 * Only a literal, flag-less regex argument translates (`/pattern/`, no
 * `/pattern/i` etc.) — voiden.assert's "matches" operator does
 * `new RegExp(String(expected)).test(String(actual))`, which has no way to
 * carry regex flags through, so a flagged regex would silently lose its
 * flag's meaning if translated; a non-literal argument (a variable holding a
 * RegExp) is also left alone since `String(aRegexObject)` includes the
 * `/.../ ` delimiters, which would corrupt the pattern.
 */
function translateMatchStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^pm\.expect\((.+?)\)\s*\.to\.match\(\s*\/(.+)\/\s*\)\s*;?$/);
  if (!m) return null;
  const [, actual, pattern] = m;
  if (hasForeignToken(actual)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${actual}, "matches", ${JSON.stringify(pattern)}${messageArg});`;
}

/**
 * `pm.expect(EXPR).to.(not.)be.null` / `.to.(not.)be.undefined` /
 * `.to.(not.)exist`. Chai's `.exist`/`.not.exist` check "not null AND not
 * undefined" — expressible exactly with voiden.assert's loose `!=`/`==`
 * against `null`, since JS's loose equality treats `null == undefined` as
 * true. `.null`/`.undefined` are strict checks, so they use `===`/`!==`.
 */
function translateExistenceStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const patterns: Array<[RegExp, string, 'null' | 'undefined']> = [
    [/^pm\.expect\((.+?)\)\s*\.to\.not\.be\.null\s*;?$/, '!==', 'null'],
    [/^pm\.expect\((.+?)\)\s*\.to\.be\.null\s*;?$/, '===', 'null'],
    [/^pm\.expect\((.+?)\)\s*\.to\.not\.be\.undefined\s*;?$/, '!==', 'undefined'],
    [/^pm\.expect\((.+?)\)\s*\.to\.be\.undefined\s*;?$/, '===', 'undefined'],
    [/^pm\.expect\((.+?)\)\s*\.to\.not\.exist\s*;?$/, '==', 'null'],
    [/^pm\.expect\((.+?)\)\s*\.to\.exist\s*;?$/, '!=', 'null'],
  ];
  for (const [re, op, literal] of patterns) {
    const m = trimmed.match(re);
    if (!m) continue;
    if (hasForeignToken(m[1])) return null;
    const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
    return `voiden.assert(${m[1]}, "${op}", ${literal}${messageArg});`;
  }
  return null;
}

// typeof-safe type names only — "array"/"object"/"null"/"date" etc. can't be
// distinguished by `typeof` alone (typeof [] === typeof {} === "object"), so
// `.to.be.a("array")` etc. are deliberately excluded here and fall through
// to the unrecognized-construct fallback instead of risking a wrong check.
const TYPEOF_SAFE_TYPES = new Set(['string', 'number', 'boolean', 'function', 'undefined', 'bigint', 'symbol']);

/** `pm.expect(EXPR).to.be.a("string")` / `.to.be.an("number")` — Chai's type matcher, typeof-safe subset only. */
function translateTypeofStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^pm\.expect\((.+?)\)\s*\.to\.be\.an?\(\s*(['"])(.+?)\2\s*\)\s*;?$/);
  if (!m) return null;
  const [, actual, , typeName] = m;
  if (hasForeignToken(actual)) return null;
  if (!TYPEOF_SAFE_TYPES.has(typeName)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(typeof (${actual}), "==", ${JSON.stringify(typeName)}${messageArg});`;
}

/** `pm.expect(EXPR).to.have.lengthOf(n)` — exact for both strings and arrays, both of which carry a real `.length`. */
function translateLengthOfStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^pm\.expect\((.+?)\)\s*\.to\.have\.lengthOf\((.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, len] = m;
  if (hasForeignToken(actual) || hasForeignToken(len)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert((${actual}).length, "==", ${len}${messageArg});`;
}

/**
 * `pm.expect(EXPR).to.be.oneOf([...])` — Chai's array-membership matcher.
 * voiden.assert's "contains" operator checks `actual.includes(expected)`
 * when `actual` is an array, so this translates by swapping which side is
 * "actual" — the options array becomes voiden.assert's `actual`, and the
 * value being checked becomes its `expected`.
 */
function translateOneOfStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^pm\.expect\((.+?)\)\s*\.to\.be\.oneOf\((.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, options] = m;
  if (hasForeignToken(actual) || hasForeignToken(options)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${options}, "contains", ${actual}${messageArg});`;
}

/**
 * `pm.expect(EXPR).to.be.closeTo(expected, delta)` — Chai's approximate-
 * number matcher. No single voiden.assert operator for "close to", so this
 * expands into the same two-sided range check `.within` uses, with the
 * bounds computed as arithmetic expressions in the *generated* code (not
 * evaluated here) — `expected - delta` and `expected + delta`.
 */
function translateCloseToStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^pm\.expect\((.+?)\)\s*\.to\.be\.closeTo\((.+?),\s*(.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, expected, delta] = m;
  if (hasForeignToken(actual) || hasForeignToken(expected) || hasForeignToken(delta)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${actual}, ">=", (${expected}) - (${delta})${messageArg});\nvoiden.assert(${actual}, "<=", (${expected}) + (${delta})${messageArg});`;
}

// Captures the test's description text (group 2) so callers can thread it
// through as each assertion's voiden.assert message argument.
const TEST_OPEN_RE = /^pm\.test\(\s*(['"])(.*?)\1\s*,\s*(function\s*\([^)]*\)|\([^)]*\)\s*=>)\s*\{\s*$/;
const TEST_CLOSE_RE = /^\}\s*\)\s*;?\s*$/;

/**
 * Join a chained-method continuation (a line ending mid-expression, with the
 * next line starting with `.`) back into one logical line before per-line
 * matching — real-world formatting often wraps a long `expect(...)` chain
 * across lines (confirmed in a real Kong/insomnia example fixture using the
 * same shape: `expect(...)\n  .to.eql(...)`), which the per-line matchers
 * below can't see across otherwise. Purely mechanical — not general JS
 * parsing — so it only fixes this one specific, common shape.
 */
function joinChainedMethodLines(lines: string[]): string[] {
  const joined: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const prev = joined[joined.length - 1];
    if (prev !== undefined && trimmed.startsWith('.') && !/[;{}]\s*(\/\/.*)?$/.test(prev)) {
      joined[joined.length - 1] = `${prev} ${trimmed}`;
    } else {
      joined.push(line);
    }
  }
  return joined;
}

function translateSingleStatement(trimmed: string, testName: string | null): string | null {
  return (
    translateStatusShorthand(trimmed, testName) ??
    translateJsonShorthand(trimmed, testName) ??
    translatePropertyStatement(trimmed, testName) ??
    translateWithinStatement(trimmed, testName) ??
    translateMatchStatement(trimmed, testName) ??
    translateExistenceStatement(trimmed, testName) ??
    translateTypeofStatement(trimmed, testName) ??
    translateLengthOfStatement(trimmed, testName) ??
    translateOneOfStatement(trimmed, testName) ??
    translateCloseToStatement(trimmed, testName) ??
    translateExpectStatement(trimmed, testName)
  );
}

/**
 * Translate a Postman pre-request/test script into Voiden's `voiden.*` scripting API.
 * Returns `{ body, safe: true }` with a live `voiden.*` script when every statement resolves;
 * `{ body: rawScript, safe: false }` when anything was unrecognized, signaling the caller
 * to fall back to the commented-out rendering instead.
 *
 * @param rawScript Raw Postman pre-request or test script text.
 * @returns Translated script text and safety flag (`true` if 100% translated).
 * @example
 * const { body, safe } = translatePostmanScript('pm.environment.set("id", pm.response.json().id);');
 */
export function translatePostmanScript(rawScript: string): { body: string; safe: boolean } {
  const sendSpans = findStatementSendRequestSpans(rawScript);
  if (sendSpans === null) {
    return { body: rawScript, safe: false };
  }

  let preprocessed = rawScript;
  if (sendSpans.length > 0) {
    const objectDecls = collectTopLevelObjectDeclarations(rawScript);
    const declaredTopLevelNames = new Set<string>();
    const replacements: Array<{ start: number; end: number; text: string }> = [];

    for (const span of sendSpans) {
      const translated = translateSendRequestCall(span.argsText, objectDecls, declaredTopLevelNames);
      if (!translated) {
        return { body: rawScript, safe: false };
      }
      if (translated.normalizedVarDecl) {
        const decl = objectDecls.get(translated.normalizedVarDecl.varName);
        if (decl && decl.end < span.start) {
          replacements.push({
            start: decl.start,
            end: decl.end,
            text: translated.normalizedVarDecl.normalizedExpr,
          });
        }
      }
      replacements.push({ start: span.start, end: span.end, text: translated.code });
    }

    const uniqueByStart = new Map<number, { start: number; end: number; text: string }>();
    for (const r of replacements) {
      const existing = uniqueByStart.get(r.start);
      if (!existing) {
        uniqueByStart.set(r.start, r);
      } else if (existing.end !== r.end || existing.text !== r.text) {
        return { body: rawScript, safe: false };
      }
    }
    const ordered = Array.from(uniqueByStart.values()).sort((a, b) => b.start - a.start);
    for (let i = 0; i < ordered.length - 1; i++) {
      if (ordered[i + 1].end > ordered[i].start) {
        return { body: rawScript, safe: false };
      }
    }
    for (const r of ordered) {
      preprocessed = `${preprocessed.slice(0, r.start)}${r.text}${preprocessed.slice(r.end)}`;
    }
  }

  const substituted = substituteKnownCalls(preprocessed);
  const lines = joinChainedMethodLines(substituted.split(/\r?\n/));
  const out: string[] = [];
  let inTestBlock = false;
  let currentTestName: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine;
    const trimmed = line.trim();

    if (trimmed === '') { out.push(''); continue; }
    if (trimmed.startsWith('//')) { out.push(line); continue; }

    if (!inTestBlock) {
      const openMatch = trimmed.match(TEST_OPEN_RE);
      if (openMatch) { inTestBlock = true; currentTestName = openMatch[2]; continue; } // drop pm.test(...) { wrapper, keep its name
    }
    if (inTestBlock && TEST_CLOSE_RE.test(trimmed)) { inTestBlock = false; currentTestName = null; continue; } // drop closing });

    const translatedLine = translateSingleStatement(trimmed, currentTestName);
    if (translatedLine) { out.push(translatedLine); continue; }

    // Anything with no remaining foreign token (pm.*, still-open test(/expect() calls)
    // is already fully substituted plain JS / voiden.* — safe to keep as-is.
    // require(...)/import are left as-is deliberately: Voiden's JS scripting
    // engine runs each script in a real Node.js subprocess (see
    // voiden-scripting's scriptEngine.ts — spawned with `cwd: projectPath`,
    // a real require() passed into the script function), so a plain
    // `require('moment')`-style call is exactly as usable here as it is in
    // Postman itself, resolving against the active Voiden project's own
    // node_modules. Whether that specific package is actually installed in
    // the project is a runtime concern for the user, not a translation-
    // safety concern for this module.
    if (!/\bpm\.\w|\bpm\.test\(|\bpm\.expect\(/.test(trimmed)) { out.push(line); continue; }

    // Unrecognized construct — bail out for the whole script.
    return { body: rawScript, safe: false };
  }

  if (inTestBlock) return { body: rawScript, safe: false }; // unterminated block — regex mismatch, don't risk it

  return { body: out.join('\n'), safe: true };
}
