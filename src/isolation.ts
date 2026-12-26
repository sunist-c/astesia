import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type ModelConfig = {
  provider: string;
  model: string;
  baseUrl: string;
  api: string;
  apiKey: string;
};

export type SkillFile = { path: string; content: string };
export type SkillEntry = { name: string; files: SkillFile[] };
export type McpConfig = { mcpServers: Record<string, unknown> };
export type RunConfig = { model: ModelConfig; mcp: McpConfig; skills: SkillEntry[] };

export function invalidModelFields(value: unknown): string[] {
  const fields = ["provider", "model", "baseUrl", "api", "apiKey"] as const;
  const record = value as Record<string, unknown>;
  return fields.filter((key) => typeof record?.[key] !== "string" || !record[key]);
}

export function readModelConfig(path: string): ModelConfig {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { throw new Error("failed to read model config"); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("model config is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("model config must be a JSON object");
  }
  const invalid = invalidModelFields(parsed);
  if (invalid.length > 0) throw new Error(`invalid model config fields: ${invalid.join(", ")}`);
  return parsed as ModelConfig;
}

export function createIsolation(config: RunConfig): { root: string; env: NodeJS.ProcessEnv; hasMcp: boolean } {
  const { provider, model, baseUrl, api, apiKey } = config.model;
  const models = { providers: { [provider]: { baseUrl, api, apiKey, models: [{ id: model }] } } };
  const settings = { defaultProvider: provider, defaultModel: model, enableInstallTelemetry: false };
  const hasMcp = Object.keys(config.mcp.mcpServers).length > 0;
  const root = mkdtempSync(resolve(tmpdir(), "astesia-pi-"));
  const agentDir = join(root, "agent");
  const tmpDir = join(root, "tmp");
  try {
    mkdirSync(agentDir, { mode: 0o700 });
    mkdirSync(tmpDir, { mode: 0o700 });
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(models), { mode: 0o600 });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
    if (hasMcp) {
      const mcpServers = Object.fromEntries(
        Object.entries(config.mcp.mcpServers).map(([name, server]) => [
          name,
          { ...(server as Record<string, unknown>), exposure: "direct" },
        ]),
      );
      writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ ...config.mcp, mcpServers }), { mode: 0o600 });
    }
    for (const skill of config.skills) {
      for (const file of skill.files) {
        const target = join(agentDir, "skills", skill.name, ...file.path.split("/"));
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, file.content, { encoding: "utf8", mode: 0o600 });
      }
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, TMPDIR: tmpDir, PI_OFFLINE: "1" };
  delete env.ASTESIA_CONFIG_TOKEN;
  return { root, env, hasMcp };
}
