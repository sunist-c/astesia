import { invalidModelFields, type McpConfig, type ModelConfig, type RunConfig, type SkillEntry } from "./isolation.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function fetchRemoteConfig(url: string, token: string | undefined): Promise<RunConfig> {
  let parsedUrl: URL;
  try { parsedUrl = new URL(url); } catch { throw new Error("ASTESIA_CONFIG_URL must be an http(s) URL"); }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") throw new Error("ASTESIA_CONFIG_URL must be an http(s) URL");

  const headers: Record<string, string> = { Accept: "application/json" };
  const trimmedToken = token?.trim();
  if (trimmedToken) headers.Authorization = `Bearer ${trimmedToken}`;

  const signal = AbortSignal.timeout(10_000);
  const fetchError = (error: unknown) =>
    signal.aborted || (error instanceof Error && error.name === "TimeoutError")
      ? new Error("remote config request timed out")
      : new Error("failed to fetch remote config");

  let response: Response;
  try { response = await fetch(parsedUrl.href, { method: "GET", headers, signal }); } catch (error) { throw fetchError(error); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`failed to fetch remote config: HTTP ${response.status}`);
  }
  let raw: string;
  try { raw = await response.text(); } catch (error) { throw fetchError(error); }
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error("remote config is not valid JSON"); }

  if (!isRecord(data)) throw new Error("remote config must be a JSON object");
  if (data.schemaVersion !== 1) throw new Error("schemaVersion must be 1");
  if (!isRecord(data.model)) throw new Error("model must be an object");
  const badModelField = invalidModelFields(data.model)[0];
  if (badModelField) throw new Error(`model.${badModelField} must be a non-empty string`);

  let mcp: McpConfig = { mcpServers: {} };
  if (Object.hasOwn(data, "mcp")) {
    if (!isRecord(data.mcp)) throw new Error("mcp must be an object");
    if (!isRecord(data.mcp.mcpServers)) throw new Error("mcp.mcpServers must be an object");
    for (const [name, server] of Object.entries(data.mcp.mcpServers)) {
      const prefix = `mcp.mcpServers.${name}`;
      if (!isRecord(server)) throw new Error(`${prefix} must be an object`);
      const hasCommand = Object.hasOwn(server, "command");
      const hasUrl = Object.hasOwn(server, "url");
      if (hasCommand === hasUrl) throw new Error(`${prefix} must specify exactly one of command or url`);
      const endpoint = hasCommand ? "command" : "url";
      if (typeof server[endpoint] !== "string" || !server[endpoint]) throw new Error(`${prefix}.${endpoint} must be a non-empty string`);
      for (const field of ["headers", "env"] as const) {
        if (!Object.hasOwn(server, field)) continue;
        const map = server[field];
        if (!isRecord(map)) throw new Error(`${prefix}.${field} must be an object`);
        if (Object.values(map).some((value) => typeof value !== "string")) throw new Error(`${prefix}.${field} must contain only string values`);
      }
    }
    mcp = data.mcp as McpConfig;
  }

  let skills: SkillEntry[] = [];
  if (Object.hasOwn(data, "skills")) {
    if (!Array.isArray(data.skills)) throw new Error("skills must be an array");
    const skillNames = new Set<string>();
    for (let i = 0; i < data.skills.length; i++) {
      const skill: unknown = data.skills[i];
      if (!isRecord(skill)) throw new Error(`skills[${i}] must be an object`);
      const name = skill.name;
      if (typeof name !== "string" || !name || name === "." || name === ".." || name.includes("/")) throw new Error(`skills[${i}].name must be a valid single path segment`);
      if (skillNames.has(name)) throw new Error(`skills[${i}].name is duplicated`);
      skillNames.add(name);
      if (!Array.isArray(skill.files) || skill.files.length === 0) throw new Error(`skills[${i}].files must be a non-empty array`);
      const filePaths = new Set<string>();
      const dirPaths = new Set<string>();
      for (let j = 0; j < skill.files.length; j++) {
        const file: unknown = skill.files[j];
        const prefix = `skills[${i}].files[${j}]`;
        if (!isRecord(file)) throw new Error(`${prefix} must be an object`);
        if (typeof file.path !== "string" || !file.path) throw new Error(`${prefix}.path must be a non-empty string`);
        if (typeof file.content !== "string") throw new Error(`${prefix}.content must be a string`);
        if (file.path.startsWith("/")) throw new Error(`${prefix}.path must be a relative path`);
        const segments = file.path.split("/");
        if (segments.some((seg) => !seg || seg === "." || seg === "..")) throw new Error(`${prefix}.path contains an invalid segment`);
        if (filePaths.has(file.path)) throw new Error(`${prefix}.path is duplicated`);
        if (dirPaths.has(file.path)) throw new Error(`${prefix}.path conflicts with a directory path`);
        for (let depth = 1; depth < segments.length; depth++) {
          const dir = segments.slice(0, depth).join("/");
          if (filePaths.has(dir)) throw new Error(`${prefix}.path conflicts with a file path`);
          dirPaths.add(dir);
        }
        filePaths.add(file.path);
      }
      if (!filePaths.has("SKILL.md")) throw new Error(`skills[${i}].files must include SKILL.md`);
    }
    skills = data.skills as SkillEntry[];
  }

  return { model: data.model as ModelConfig, mcp, skills };
}
