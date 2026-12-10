import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { transform } from "esbuild";

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function loadTs(relPath) {
  const source = await readFile(join(ROOT_DIR, relPath), "utf8");
  const { code } = await transform(source, { format: "esm", loader: "ts", target: "node20" });
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

const { translatePostmanScript } = await loadTs("src/utils/scriptTranslator.ts");

function assertCompilesAsScript(body) {
  assert.doesNotThrow(() => new AsyncFunction("voiden", "vd", body));
}

test("translates single-arg pm.sendRequest(url)", () => {
  const script = `pm.sendRequest("https://api.example.com/ping");`;
  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assert.equal(result.body, `await voiden.sendRequest("https://api.example.com/ping");`);
  assertCompilesAsScript(result.body);
});

test("translates URL string with unused err arrow callback", () => {
  const script = `
pm.sendRequest("https://api.example.com/token", (err, res) => {
  const data = res.json();
  pm.environment.set("ACCESS_TOKEN", data.access_token);
});`;
  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assertCompilesAsScript(result.body);
  assert.match(result.body, /const res = await voiden\.sendRequest\("https:\/\/api\.example\.com\/token"\);/);
  assert.match(result.body, /const data = res\.body;/);
  assert.match(result.body, /voiden\.variables\.set\("ACCESS_TOKEN", data\.access_token\);/);
  assert.doesNotMatch(result.body, /\btry\s*\{/);
});

test("normalizes inline multi-line Postman request object with header array, url.raw, and raw JSON body", () => {
  const script = `
pm.sendRequest({
  url: {
    raw: "{{BASE_URL}}/oauth/token"
  },
  method: "POST",
  header: [
    { key: "Authorization", value: "Basic abc" },
    { key: "X-Debug", value: "1", disabled: true }
  ],
  body: {
    mode: "raw",
    raw: JSON.stringify({ grant_type: "client_credentials" }),
    options: { raw: { language: "json" } }
  }
}, function (err, response) {
  if (err) {
    console.log(err);
    return;
  }
  const parsed = response.json();
  let code = response.code;
  pm.variables.set("TOKEN", parsed.access_token);
  pm.expect(code).to.eql(200);
});`;

  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assertCompilesAsScript(result.body);
  assert.match(result.body, /try \{/);
  assert.match(result.body, /const response = await voiden\.sendRequest\(/);
  assert.match(result.body, /url:\s*"\{\{BASE_URL\}\}\/oauth\/token"/);
  assert.match(result.body, /headers:\s*\[/);
  assert.match(result.body, /enabled:\s*false/);
  assert.doesNotMatch(result.body, /\bdisabled:/);
  assert.match(result.body, /body:\s*JSON\.stringify\(\{ grant_type: "client_credentials" \}\)/);
  assert.match(result.body, /contentType:\s*"application\/json"/);
  assert.match(result.body, /const parsed = response\.body;/);
  assert.match(result.body, /let code = response\.status;/);
  assert.match(result.body, /voiden\.variables\.set\("TOKEN", parsed\.access_token\);/);
  assert.match(result.body, /voiden\.assert\(code, "==", 200\);/);
  assert.match(result.body, /\} catch \(err\) \{/);
  assert.match(result.body, /voiden\.log\(err\);/);
  assert.doesNotMatch(result.body, /\breturn\b/);
});

test("normalizes header map object and urlencoded body mode", () => {
  const script = `
pm.sendRequest({
  url: "https://auth.example.com/token",
  method: "POST",
  header: {
    "X-Api-Key": pm.environment.get("API_KEY")
  },
  body: {
    mode: "urlencoded",
    urlencoded: [
      { key: "grant_type", value: "client_credentials" },
      { key: "scope", value: "read" },
      { key: "skip", value: "no", disabled: true }
    ]
  }
}, (err, res) => {
  pm.environment.set("TOK", res.text());
});`;

  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assertCompilesAsScript(result.body);
  assert.match(result.body, /headers:\s*\{\s*"X-Api-Key":\s*voiden\.variables\.get\("API_KEY"\)\s*\}/);
  assert.match(result.body, /body:\s*new URLSearchParams\(\[\["grant_type", "client_credentials"\], \["scope", "read"\]\]\)\.toString\(\)/);
  assert.match(result.body, /contentType:\s*"application\/x-www-form-urlencoded"/);
  assert.match(result.body, /voiden\.variables\.set\("TOK", res\.body\);/);
});

test("supports variable request argument and normalizes local object request declarations", () => {
  const script1 = `
const targetUrl = pm.environment.get("AUTH_URL");
pm.sendRequest(targetUrl, (err, res) => {
  pm.variables.set("PING", res.code);
});`;
  const r1 = translatePostmanScript(script1);
  assert.equal(r1.safe, true);
  assertCompilesAsScript(r1.body);
  assert.match(r1.body, /const targetUrl = voiden\.variables\.get\("AUTH_URL"\);/);
  assert.match(r1.body, /const res = await voiden\.sendRequest\(targetUrl\);/);

  const script2 = `
const reqConfig = {
  url: "{{BASE_URL}}/login",
  method: "POST",
  header: [{ key: "X-Client", value: "web" }],
  body: { mode: "raw", raw: '{"u":"alice"}' }
};
pm.sendRequest(reqConfig, (err, res) => {
  if (err) {
    console.log("fail", err);
    return;
  }
  pm.request.headers.add({ key: "Authorization", value: "Bearer " + res.json().token });
});`;
  const r2 = translatePostmanScript(script2);
  assert.equal(r2.safe, true);
  assertCompilesAsScript(r2.body);
  assert.match(r2.body, /headers:\s*\[\{ key: "X-Client", value: "web" \}\]/);
  assert.match(r2.body, /body:\s*'\{\"u\":\"alice\"\}'/);
  assert.match(r2.body, /const res = await voiden\.sendRequest\(reqConfig\);/);
  assert.match(r2.body, /voiden\.request\.headers\.push\(\{ key: "Authorization", value: "Bearer " \+ res\.body\.token \}\);/);
});

test("translates response properties, headers.get, pm.test, pm.expect, if/else err guard, and sequential calls", () => {
  const script = `
pm.sendRequest("https://api.example.com/a", (err, res) => {
  if (err) {
    console.log(err);
  } else {
    pm.test("First call", function () {
      pm.expect(res.code).to.eql(200);
      pm.expect(res.status).to.equal("OK");
      pm.expect(res.headers.get("content-type")).to.include("json");
      pm.expect(res.responseTime).to.be.below(500);
      pm.expect(res.responseSize).to.be.above(0);
    });
    pm.variables.set("TEXT_BODY", res.text());
  }
});

pm.sendRequest("https://api.example.com/b", (err, res) => {
  pm.environment.set("SECOND", res.json().id);
});`;

  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assertCompilesAsScript(result.body);
  assert.match(result.body, /voiden\.assert\(res\.status, "==", 200, "First call"\);/);
  assert.match(result.body, /voiden\.assert\(res\.statusText, "===", "OK", "First call"\);/);
  assert.match(result.body, /voiden\.assert\(res\.headers\["content-type"\], "contains", "json", "First call"\);/);
  assert.match(result.body, /voiden\.assert\(res\.time, "<", 500, "First call"\);/);
  assert.match(result.body, /voiden\.assert\(res\.size, ">", 0, "First call"\);/);
  assert.match(result.body, /voiden\.variables\.set\("TEXT_BODY", res\.body\);/);
  assert.match(result.body, /voiden\.variables\.set\("SECOND", res\.body\.id\);/);
});

test("supports if (!err) guard and does not rewrite response names inside strings", () => {
  const script = `
pm.sendRequest("https://api.example.com/check", (err, res) => {
  if (!err) {
    const label = "res.code was ok";
    console.log(label, res.code);
  }
});`;
  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assertCompilesAsScript(result.body);
  assert.match(result.body, /const label = "res\.code was ok";/);
  assert.match(result.body, /voiden\.log\(label, res\.status\);/);
});

test("supports single-line calls, single-line err guards, and avoids duplicate const res across sequential calls", () => {
  const singleLine = `pm.sendRequest({ url: "https://api.example.com/one", header: { "X-Id": "1" }, body: { mode: "raw", raw: "{}" } }, (err, res) => pm.variables.set("X", res.json().x));`;
  const rSingle = translatePostmanScript(singleLine);
  assert.equal(rSingle.safe, true);
  assertCompilesAsScript(rSingle.body);
  assert.match(rSingle.body, /headers:\s*\{ "X-Id": "1" \}/);
  assert.match(rSingle.body, /body:\s*"\{\}"/);
  assert.match(rSingle.body, /voiden\.variables\.set\("X", res\.body\.x\)/);

  const inlineReturnGuard = `
pm.sendRequest("https://api.example.com/guard", (err, res) => {
  if (err) return console.log("boom", err);
  pm.environment.set("VAL", res.json().val);
});`;
  const rGuard = translatePostmanScript(inlineReturnGuard);
  assert.equal(rGuard.safe, true);
  assertCompilesAsScript(rGuard.body);
  assert.match(rGuard.body, /catch \(err\) \{\s*voiden\.log\("boom", err\);\s*\}/);

  const sequentialUnusedErr = `
pm.sendRequest("https://api.example.com/first", (err, res) => {
  pm.variables.set("A", res.json().a);
});
pm.sendRequest("https://api.example.com/second", (err, res) => {
  pm.variables.set("B", res.json().b);
});`;
  const rSeq = translatePostmanScript(sequentialUnusedErr);
  assert.equal(rSeq.safe, true);
  assertCompilesAsScript(rSeq.body);
  assert.match(rSeq.body, /voiden\.variables\.set\("A", res\.body\.a\);/);
  assert.match(rSeq.body, /voiden\.variables\.set\("B", res\.body\.b\);/);
});

test("falls back to { safe: false } when unsupported constructs or unknown pm.* calls appear", () => {
  const unsupportedCases = [
    // Control flow inside callback other than err guard
    `pm.sendRequest("https://api.example.com", (err, res) => {
      if (res.code === 200) { pm.environment.set("OK", true); }
    });`,
    // Loop inside callback
    `pm.sendRequest("https://api.example.com", (err, res) => {
      for (const item of res.json()) { pm.environment.set(item.k, item.v); }
    });`,
    // Unknown pm.* API inside callback
    `pm.sendRequest("https://api.example.com", (err, res) => {
      pm.environment.replaceIn("OLD_TOKEN");
    });`,
    // Unknown pm.* API inside request headers
    `pm.sendRequest({
      url: "https://api.example.com",
      header: { Cookie: pm.cookies.get("sid") }
    }, (err, res) => {
      console.log(res.code);
    });`,
    // Unsupported response helper inside callback
    `pm.sendRequest("https://api.example.com", (err, res) => {
      const hasCt = res.headers.has("content-type");
      console.log(hasCt);
    });`,
    // Unsupported body.mode (formdata)
    `pm.sendRequest({
      url: "https://api.example.com/upload",
      method: "POST",
      body: { mode: "formdata", formdata: [{ key: "a", value: "1" }] }
    }, (err, res) => {
      console.log(res.code);
    });`,
    // Error branch accessing res (undefined in catch)
    `pm.sendRequest("https://api.example.com", (err, res) => {
      if (err) { console.log(res.code); }
      pm.environment.set("A", res.json().a);
    });`,
    // Mid-expression sendRequest
    `const x = pm.sendRequest("https://api.example.com");`,
    // Custom helper invocation inside callback
    `pm.sendRequest("https://api.example.com", (err, res) => {
      customHelper(res.json());
    });`,
  ];

  for (const script of unsupportedCases) {
    const res = translatePostmanScript(script);
    assert.equal(res.safe, false, `Expected safe: false for:\n${script}`);
    assert.equal(res.body, script);
  }
});

test("translates unset and clear for every variable scope", () => {
  const script = [
    `pm.environment.unset("token");`,
    `pm.collectionVariables.unset("a");`,
    `pm.globals.unset("b");`,
    `pm.variables.unset("c");`,
    `pm.environment.clear();`,
    `pm.variables.clear();`,
  ].join("\n");
  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assert.equal(result.body, [
    `voiden.variables.unset("token");`,
    `voiden.variables.unset("a");`,
    `voiden.variables.unset("b");`,
    `voiden.variables.unset("c");`,
    `voiden.variables.clear();`,
    `voiden.variables.clear();`,
  ].join("\n"));
  assertCompilesAsScript(result.body);
});

test("translates pm.request.headers.remove", () => {
  const script = `pm.request.headers.remove("X-Debug");`;
  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assert.equal(result.body, `voiden.request.headers.remove("X-Debug");`);
  assertCompilesAsScript(result.body);
});

test("translates unset inside a condition", () => {
  const script = `if (pm.environment.get("token")) { pm.environment.unset("token"); }`;
  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assert.equal(result.body, `if (voiden.variables.get("token")) { voiden.variables.unset("token"); }`);
});

test("translates unset inside a pm.sendRequest callback", () => {
  const script = `pm.sendRequest("https://api.example.com", (err, res) => {
  pm.environment.unset("OLD_TOKEN");
});`;
  const result = translatePostmanScript(script);
  assert.equal(result.safe, true);
  assert.match(result.body, /voiden\.variables\.unset\("OLD_TOKEN"\)/);
  assert.doesNotMatch(result.body, /pm\./);
  assertCompilesAsScript(result.body);
});
