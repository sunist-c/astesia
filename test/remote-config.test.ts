import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

type RunOptions = {
  url?: string; token?: string; local?: true | ""; scenario?: string; workspace?: string;
  closed?: true; respond?: (res: ServerResponse) => void;
  signal?: NodeJS.Signals; signalAfter?: NodeJS.Signals;
};
const OLD_TRACE = "old-trace\n";
const MODEL = { provider: "test-provider", model: "test-model", baseUrl: "http://127.0.0.1:1", api: "openai-completions", apiKey: "sk-test-apikey-0001" };
const ARGV = ["--mode", "rpc", "--no-approve", "--no-extensions", "--no-session"];

async function run(t: TestContext, config: unknown, options: RunOptions = {}) {
  const root = mkdtempSync(resolve(tmpdir(), "astesia-remote-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [workspace, tmp, prompt, localConfig, trace, recordPath] =
    ["workspace", "tmp", "prompt.md", "model.json", "trace.jsonl", "record.json"].map((n) => join(root, n));
  for (const dir of [workspace, tmp]) mkdirSync(dir);
  for (const [path, body] of [[prompt, "Run test task.\n"], [localConfig, JSON.stringify(MODEL)], [trace, OLD_TRACE]]) writeFileSync(path, body);
  const requests: { method?: string; url?: string; headers: IncomingHttpHeaders }[] = [];
  let timer: NodeJS.Timeout | undefined, sendSignal = () => {}, sentAt = 0;
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    if (options.signal && !timer) timer = setTimeout(() => sendSignal(), 2_000);
    if (options.respond) return options.respond(res);
    const ok = req.url === "/cfg";
    res.writeHead(ok ? 200 : 404).end(ok ? JSON.stringify(config) : undefined);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    const url = "url" in options ? options.url : `http://127.0.0.1:${(server.address() as AddressInfo).port}/cfg`;
    if (options.closed) await once(server.close(), "close");
    const args = ["--workspace", options.workspace ? join(root, options.workspace) : workspace,
      "--prompt", prompt, "--trace", trace, "--pi", "test/fixtures/fake-pi.mjs"];
    if (options.local !== undefined) args.push("--model-config", options.local === true ? localConfig : "");
    const { ASTESIA_CONFIG_URL: _, ASTESIA_CONFIG_TOKEN: __, ...baseEnv } = process.env;
    const env: NodeJS.ProcessEnv = { ...baseEnv, TMPDIR: tmp, FAKE_PI_RECORD: recordPath, FAKE_PI_SCENARIO: options.scenario ?? "crash" };
    if (url !== undefined) env.ASTESIA_CONFIG_URL = url;
    if (options.token !== undefined) env.ASTESIA_CONFIG_TOKEN = options.token;
    const start = performance.now();
    const child = spawn(process.execPath, ["src/cli.ts", ...args], { env, stdio: ["ignore", "pipe", "pipe"], timeout: 25_000, killSignal: "SIGKILL" });
    if (options.signal) sendSignal = () => child.kill(options.signal);
    if (options.signalAfter) timer = setInterval(() => {
      if (performance.now() - start >= 10_000) { clearInterval(timer); child.kill("SIGKILL"); return; }
      try { JSON.parse(readFileSync(recordPath, "utf8")); } catch { return; }
      clearInterval(timer);
      sentAt = performance.now();
      child.kill(options.signalAfter);
    }, 20);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c) => { stderr += c; });
    const [code, signal] = await once(child, "close");
    assert.deepEqual(readdirSync(tmp), [], "isolation directory left behind");
    const elapsedMs = performance.now() - start;
    if (code === 2 || signal) {
      assert.equal(stdout, "");
      assert.equal(existsSync(recordPath), false, "Pi started before validation");
      assert.equal(readFileSync(trace, "utf8"), OLD_TRACE);
      if (code === 2) assert.match(stderr, /^pi-driver: usage:/m);
    } else {
      assert.match(stdout, /^[^\r\n]+\n$/);
      assert.equal(JSON.parse(stdout).ok, false);
    }
    const record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : undefined;
    return { code, signal, stdout, stderr, record, requests, elapsedMs, signalMs: sentAt ? performance.now() - sentAt : undefined };
  } finally {
    if (options.signalAfter) clearInterval(timer); else clearTimeout(timer);
    server.closeAllConnections();
    if (server.listening) await once(server.close(), "close");
  }
}

test("configuration sources and request headers", async (t) => {
  const cfg = { schemaVersion: 1, model: MODEL };
  const invalid: [RunOptions, RegExp][] = [
    ...[undefined, "", "   "].map((url): [RunOptions, RegExp] => [{ url }, /^pi-driver: .*--model-config.*ASTESIA_CONFIG_URL/]),
    [{ local: true }, /^pi-driver: .*mutually exclusive/],
    [{ local: "", url: undefined }, /^pi-driver: .*missing value/],
  ];
  for (const [opts, pattern] of invalid) {
    const res = await run(t, cfg, opts);
    assert.deepEqual([res.code, res.signal, res.requests.length], [2, null, 0], JSON.stringify(opts));
    assert.match(res.stderr.split("\n")[0] ?? "", pattern, JSON.stringify(opts));
  }
  const valid: RunOptions[] = [
    ...[undefined, "", "   "].map((url) => ({ url, local: true as const, token: "tok-canary-0001" })),
    ...["tok-canary-0002", "", "   ", undefined].map((token) => ({ token })),
  ];
  for (const opts of valid) {
    const res = await run(t, cfg, opts);
    const label = JSON.stringify(opts);
    assert.deepEqual([res.code, res.signal, res.record.argv, res.record.env.PI_OFFLINE], [1, null, ARGV, "1"], label);
    assert.ok(!Object.hasOwn(res.record.env, "ASTESIA_CONFIG_TOKEN"), label);
    const auth = opts.token?.trim() ? `Bearer ${opts.token.trim()}` : undefined;
    const requests = res.requests.map((r) => [r.method, r.url, r.headers.accept, r.headers.authorization]);
    assert.deepEqual(requests, opts.local ? [] : [["GET", "/cfg", "application/json", auth]], label);
    if (opts.local) assert.equal(dirname(res.record.env.PI_CODING_AGENT_DIR), dirname(res.record.env.TMPDIR), label);
    for (const s of [MODEL.apiKey, opts.token?.trim()]) if (s) assert.ok(!res.stderr.includes(s) && !res.stdout.includes(s), label);
  }
});

test("remote transport failures and signals", async (t) => {
  const check = async (opts: RunOptions, reqs: number, msg: string, banned: string[], min = 0, max = 25_000) => {
    const res = await run(t, { schemaVersion: 1, model: MODEL }, opts);
    assert.deepEqual([res.code, res.signal, res.requests.length], [2, null, reqs]);
    assert.equal(res.stderr.split("\n")[0], `pi-driver: ${msg}`);
    assert.match(res.stderr, /^pi-driver: .*\npi-driver: usage:/);
    assert.ok(res.elapsedMs >= min && res.elapsedMs <= max, `${res.elapsedMs}ms`);
    for (const s of [...banned, opts.token]) if (s) assert.ok(!res.stderr.includes(s), s);
  };
  for (const url of ["ftp://127.0.0.1:9/cfg", "not-a-url", "file:///etc/passwd", "http:localhost"]) {
    await check({ url }, 0, "ASTESIA_CONFIG_URL must be an http(s) URL", [url, "TypeError", "Failed to parse URL"]);
  }
  await check({ closed: true, token: "tok-canary-0011" }, 0, "failed to fetch remote config", ["ECONNREFUSED", "TypeError"], 0, 3_000);
  await check({ token: "tok-canary-0003", respond: () => {} }, 1, "remote config request timed out", [], 9_000, 15_000);
  for (const status of [401, 404, 500]) {
    const respond = (r: ServerResponse) => { r.writeHead(status); r.write("canary-body-0004"); };
    await check({ token: "tok-canary-0004", respond }, 1, `failed to fetch remote config: HTTP ${status}`, ["canary-body-0004"], 0, 5_000);
  }
  const banned = ["canary-apikey-0005", "canary-top-0005", "not json at all", "Unexpected token", "JSON.parse", "at position"];
  for (const [body, message] of [
    ['{"schemaVersion":1,"model":{"apiKey":"canary-apikey-0005"', "remote config is not valid JSON"],
    ["not json at all", "remote config is not valid JSON"],
    ['[{"canaryTop":"canary-top-0005"}]', "remote config must be a JSON object"],
  ]) {
    await check({ token: "tok-canary-0005", respond: (r) => r.end(body) }, 1, message, banned);
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const res = await run(t, { schemaVersion: 1, model: MODEL }, { signal, respond: () => {} });
    assert.deepEqual([res.code, res.signal, res.requests.length], [null, signal, 1], signal);
  }
});

test("invalid remote configuration", async (t) => {
  const probeDir = mkdtempSync(resolve(tmpdir(), "astesia-skill-probe-"));
  t.after(() => rmSync(probeDir, { recursive: true, force: true }));
  const coreModel = { ...MODEL, baseUrl: "https://canary-base-0007.invalid/v1", apiKey: "canary-apikey-0007" }, url = "https://example.invalid";
  const root = { path: "SKILL.md", content: "canary-skill-0009" }, demo = { name: "demo", files: [root] };
  const srv = (v: unknown) => ({ mcp: { mcpServers: { svc: v } } }), files = (list: unknown) => ({ skills: [{ name: "demo", files: list }] });
  const f = (path: string, content: unknown = root.content) => ({ path, content });
  type InvalidCase = [patch: Record<string, unknown>, field: string, kind: string];
  const check = async (base: Record<string, unknown>, banned: string[], cases: InvalidCase[]) => {
    for (const [patch, field, kind] of cases) {
      const label = `${field}: ${JSON.stringify(patch)}`, res = await run(t, { ...base, ...patch });
      assert.deepEqual([res.code, res.signal, res.requests.length], [2, null, 1], label);
      assert.match(res.stderr.split("\n")[0] ?? "", new RegExp(`^pi-driver: ${field.replace(/[.[\]]/g, "\\$&")} .*${kind}`), label);
      for (const s of banned) assert.ok(!res.stderr.includes(s), `${label}: leaked ${s}`);
    }
  };
  await check({ schemaVersion: 1, model: coreModel, ...srv("bad") }, [coreModel.apiKey, coreModel.baseUrl, "mcp"], [
    ...[2, "1", null, undefined].map((schemaVersion): InvalidCase => [{ schemaVersion }, "schemaVersion", "\\b1\\b"]),
    ...[undefined, null, []].map((model): InvalidCase => [{ model }, "model", "object"]),
    [{ model: { ...coreModel, baseUrl: undefined } }, "model.baseUrl", "non-empty string"],
    [{ model: { ...coreModel, apiKey: "" } }, "model.apiKey", "non-empty string"],
  ]);
  await check({ schemaVersion: 1, model: { ...MODEL, apiKey: "canary-apikey-0008" } }, ["canary-apikey-0008", "canary-hdr-0008", "canary-env-0008", "12345"], [
    [{ mcp: [] }, "mcp", "object"], [{ mcp: { mcpServers: [] } }, "mcp.mcpServers", "object"], [srv("canary-hdr-0008"), "mcp.mcpServers.svc", "object"],
    [srv({}), "mcp.mcpServers.svc", "command.*url"], [srv({ command: "npx", url }), "mcp.mcpServers.svc", "command.*url"],
    [srv({ command: "" }), "mcp.mcpServers.svc.command", "non-empty string"],
    [srv({ url, headers: ["canary-hdr-0008"] }), "mcp.mcpServers.svc.headers", "object"],
    [srv({ url, headers: { X: "canary-hdr-0008", N: 12345 } }), "mcp.mcpServers.svc.headers", "string"],
    [srv({ command: "npx", env: { A: "canary-env-0008", B: { n: 1 } } }), "mcp.mcpServers.svc.env", "string"],
  ]);
  await check({ schemaVersion: 1, model: { ...MODEL, apiKey: "canary-apikey-0009" } }, ["canary-apikey-0009", root.content, probeDir], [
    [{ skills: {} }, "skills", "array"], [{ skills: ["demo"] }, "skills[0]", "object"], [{ skills: [demo, demo] }, "skills[1].name", "duplicated"],
    ...[undefined, []].map((list): InvalidCase => [files(list), "skills[0].files", "non-empty array"]),
    [files([f("SKILL.md", { t: root.content })]), "skills[0].files[0].content", "string"],
    ...["a/b", "..", ".", ""].map((name): InvalidCase => [{ skills: [{ ...demo, name }] }, "skills[0].name", "segment"]),
    ...["docs/guide.md", "docs/SKILL.md"].map((p): InvalidCase => [files([f(p)]), "skills[0].files", "SKILL\\.md"]),
    [files([root, root]), "skills[0].files[1].path", "duplicated"], [files([root, f(join(probeDir, "escape.md"))]), "skills[0].files[1].path", "relative"],
    ...["../escape.md", "a//b.md", "./b.md"].map((p): InvalidCase => [files([root, f(p)]), "skills[0].files[1].path", "invalid segment"]),
    [files([root, f("a"), f("a/b.md")]), "skills[0].files[2].path", "conflict"],
    [files([root, f("a/b.md"), f("a")]), "skills[0].files[2].path", "conflict"],
  ]);
  assert.deepEqual(readdirSync(probeDir), []);
});

test("credential redaction", async (t) => {
  const headers = { "X-Api": "12345678", authorization: "Bearer sec-123" }, env = { LONG: "canary-env-0013", PAIR: "sk-abcdefghij" };
  const cfg = { schemaVersion: 1, model: { ...MODEL, apiKey: "sk-abc" }, mcp: { mcpServers: { svc1: { command: "npx", headers, env } } } };
  const res = await run(t, cfg, { token: "tok-canary-0013", scenario: "probe-stderr" });
  assert.deepEqual([res.code, res.signal, res.requests.length], [1, null, 1]);
  assert.match(res.stderr, /probe (?:\*\*\* ){6}tail/);
  for (const s of ["sk-abc", "canary-env-0013", "12345678", "sec-123", "sk-abcdefghij", "tok-canary-0013", "defghij"]) assert.ok(!res.stderr.includes(s), s);
  const miss = await run(t, cfg, { local: true, url: undefined, token: "tok-canary-0014", workspace: "missing-tok-canary-0014" });
  assert.deepEqual([miss.code, miss.signal, miss.requests.length], [2, null, 0]);
  assert.ok(!miss.stderr.includes("tok-canary-0014") && /^pi-driver: ENOENT: [^\n]*missing-\*\*\*[^\n]*\npi-driver: usage:/.test(miss.stderr), miss.stderr);
});

test("isolated capabilities and cleanup", async (t) => {
  const skill = { name: "demo", files: [{ path: "SKILL.md", content: "# Demo\nbody\n" }, { path: "docs/guide.md", content: "guide line 1\nline 2\n" }] };
  const mcp = { mcpServers: { http1: { url: "https://example.invalid/mcp", xPassthrough: "keep-me-0011" }, stdio1: { command: "npx", exposure: "hidden" } } };
  const res = await run(t, { schemaVersion: 1, model: MODEL, xUnknown: "canary-unknown-0011", mcp, skills: [skill] }, { token: "tok-canary-0011" });
  assert.deepEqual([res.code, res.signal], [1, null]);
  assert.deepEqual(res.record.mcp.mcpServers, { http1: { ...mcp.mcpServers.http1, exposure: "direct" }, stdio1: { command: "npx", exposure: "direct" } });
  assert.equal(res.record.skills["demo/docs/guide.md"], skill.files[1].content);
  assert.doesNotMatch(res.stderr, /canary-unknown-0011|keep-me-0011/);
  assert.ok(!existsSync(dirname(res.record.env.PI_CODING_AGENT_DIR)));
  assert.deepEqual([res.record.env.PI_OFFLINE, Object.hasOwn(res.record.env, "ASTESIA_CONFIG_TOKEN")], ["1", false]);
  const dirs = [".", "agent", "tmp", "agent/skills", "agent/skills/demo", "agent/skills/demo/docs"];
  const files = ["agent/models.json", "agent/settings.json", "agent/mcp.json", "agent/skills/demo/SKILL.md", "agent/skills/demo/docs/guide.md"];
  for (const p of dirs) assert.deepEqual(res.record.tree[p], { mode: 0o700, dir: true, file: false, link: false }, p);
  for (const p of files) assert.deepEqual(res.record.tree[p], { mode: 0o600, dir: false, file: true, link: false }, p);
  for (const [mcp, hasMcp] of [[undefined, false], [{ mcpServers: {} }, false], [{ mcpServers: { s: { command: "npx" } } }, true]] as const) {
    const r = await run(t, { schemaVersion: 1, model: MODEL, mcp });
    assert.deepEqual([r.code, r.signal, r.record.argv], [1, null, hasMcp ? [...ARGV, "-e", "builtin:mcp"] : ARGV]);
    assert.equal(Object.hasOwn(r.record, "mcp"), hasMcp);
    assert.equal(Object.hasOwn(r.record.tree, "agent/mcp.json"), hasMcp);
  }
  for (const signalAfter of ["SIGINT", "SIGTERM"] as const) {
    const r = await run(t, { schemaVersion: 1, model: { ...MODEL, apiKey: "canary-apikey-0015" } }, { signalAfter, scenario: "sleep" });
    assert.deepEqual([r.code, r.signal], [1, null], signalAfter);
    assert.ok(r.signalMs !== undefined && r.signalMs < 5_000, signalAfter);
    assert.ok(!existsSync(dirname(r.record.env.PI_CODING_AGENT_DIR)), signalAfter);
    assert.doesNotMatch(r.stderr + r.stdout, /canary-apikey-0015/);
  }
});
