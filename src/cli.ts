import { closeSync, fsyncSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createIsolation, readModelConfig, type RunConfig } from "./isolation.ts";
import { failureReason, runPi, type PiRunResult } from "./pi-rpc.ts";
import { fetchRemoteConfig } from "./remote-config.ts";

const USAGE = "usage: node src/cli.ts --workspace <dir> --prompt <file> --trace <file> [--model-config <file>] [--pi <path>]\n" +
  "Provide either --model-config or the ASTESIA_CONFIG_URL environment variable.";

type Redact = (text: string) => string;
type CliInputs = {
  workspace: string;
  promptText: string;
  modelConfigPath?: string;
  configUrl: string;
  tracePath: string;
  piPath: string;
};

function parseInputs(args: string[]): CliInputs {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      workspace: { type: "string" },
      prompt: { type: "string" },
      trace: { type: "string" },
      "model-config": { type: "string" },
      pi: { type: "string" },
    },
  });
  const { workspace: workspaceArg, prompt, trace, "model-config": modelConfigPath, pi } = values;
  if (!workspaceArg) throw new Error("missing required option --workspace");
  if (!prompt) throw new Error("missing required option --prompt");
  if (!trace) throw new Error("missing required option --trace");
  if (modelConfigPath === "") throw new Error("missing value for --model-config");
  if (pi === "") throw new Error("missing value for --pi");
  const configUrl = process.env.ASTESIA_CONFIG_URL?.trim() ?? "";
  if (modelConfigPath && configUrl) throw new Error("--model-config and ASTESIA_CONFIG_URL are mutually exclusive");
  if (!modelConfigPath && !configUrl) throw new Error("missing --model-config or ASTESIA_CONFIG_URL");
  const workspace = resolve(workspaceArg);
  if (!statSync(workspace).isDirectory()) throw new Error(`workspace is not a directory: ${workspace}`);
  const promptText = readFileSync(prompt, "utf8");
  if (!promptText.trim()) throw new Error(`prompt file is empty: ${prompt}`);
  return { workspace, promptText, modelConfigPath, configUrl, tracePath: resolve(trace), piPath: pi ? resolve(pi) : "pi" };
}

function createRedactor(token: string | undefined, config?: RunConfig): Redact {
  const secrets = new Set<string>();
  const trimmedToken = token?.trim();
  if (trimmedToken) secrets.add(trimmedToken);
  if (config?.model.apiKey) secrets.add(config.model.apiKey);
  for (const server of Object.values(config?.mcp.mcpServers ?? {})) {
    const { headers, env } = server as { headers?: Record<string, string>; env?: Record<string, string> };
    for (const [key, value] of Object.entries(headers ?? {})) {
      if (value.length >= 8) secrets.add(value);
      if (key.toLowerCase() === "authorization") {
        const credential = value.trimStart().replace(/^\S+\s+/, "").trimEnd();
        if (credential) secrets.add(credential);
      }
    }
    for (const value of Object.values(env ?? {})) {
      if (value.length >= 8) secrets.add(value);
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  if (ordered.length === 0) return (text) => text;
  return (text) => ordered.reduce((redacted, secret) => redacted.replaceAll(secret, "***"), text);
}

function writeDiagnostic(message: string, redact: Redact): void {
  const lines = redact(message).replace(/\r?\n$/, "").split(/\r?\n/);
  process.stderr.write(lines.map((line) => `pi-driver: ${line}\n`).join(""));
}

async function runIsolated(inputs: CliInputs, config: RunConfig, traceFd: number, redact: Redact) {
  const { piPath, workspace, promptText } = inputs;
  const controller = new AbortController();
  const interrupt = (signal: NodeJS.Signals) => {
    controller.abort(signal);
    writeDiagnostic(`received ${signal}, stopping pi`, redact);
  };
  const { root, env, hasMcp } = createIsolation(config);
  try {
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    return await runPi({ piPath, workspace, env, hasMcp, redact, promptText, traceFd, signal: controller.signal });
  } finally {
    rmSync(root, { recursive: true, force: true });
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

async function main(): Promise<0 | 1 | 2> {
  const token = process.env.ASTESIA_CONFIG_TOKEN?.trim();
  let redact = createRedactor(token);
  let inputs: CliInputs;
  let config: RunConfig;
  let traceFd: number;
  try {
    inputs = parseInputs(process.argv.slice(2));
    config = inputs.modelConfigPath
      ? { model: readModelConfig(inputs.modelConfigPath), mcp: { mcpServers: {} }, skills: [] }
      : await fetchRemoteConfig(inputs.configUrl, token);
    redact = createRedactor(token, config);
    traceFd = openSync(inputs.tracePath, "w");
  } catch (error) {
    writeDiagnostic(error instanceof Error ? error.message : String(error), redact);
    writeDiagnostic(USAGE, redact);
    return 2;
  }

  let result: PiRunResult;
  try {
    try {
      result = await runIsolated(inputs, config, traceFd, redact);
      fsyncSync(traceFd);
    } finally {
      closeSync(traceFd);
    }
  } catch (error) {
    writeDiagnostic(error instanceof Error ? error.message : String(error), redact);
    return 1;
  }

  const reason = failureReason(result);
  const ok = reason === null;
  const { settled, aborted, exitCode, signal, durationMs, detail, stderrTail } = result;
  process.stdout.write(JSON.stringify({
    ok, reason, settled, aborted, piExitCode: exitCode, piSignal: signal, durationMs, tracePath: inputs.tracePath,
  }) + "\n");
  if (!ok) {
    writeDiagnostic(`run failed: ${reason}${detail ? ": " + detail : ""}`, redact);
    if (stderrTail) writeDiagnostic(`pi stderr (tail):\n${stderrTail}`, redact);
  }
  return ok ? 0 : 1;
}

process.exitCode = await main();
