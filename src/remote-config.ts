import type { RunConfig } from "./isolation.ts";

export async function fetchRemoteConfig(url: string, token: string | undefined): Promise<RunConfig> {
  // TODO(skeleton): Fetch and validate the remote configuration before opening the trace.
  throw new Error("TODO(skeleton): implement fetchRemoteConfig");
}
