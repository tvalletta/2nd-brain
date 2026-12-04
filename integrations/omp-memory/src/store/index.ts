import { CarpathyStore } from "./carpathy.ts";
import { SecondBrainStore } from "./second-brain.ts";
import type { MemoryStore } from "./types.ts";

export type BackendName = "carpathy" | "second-brain";

export function createMemoryStore(backend?: BackendName): MemoryStore {
  const resolved = (backend ?? (process.env.OMP_MEMORY_BACKEND as BackendName | undefined) ?? "carpathy").trim().toLowerCase();
  switch (resolved) {
    case "carpathy":
      return new CarpathyStore();
    case "second-brain":
    case "2b":
      return new SecondBrainStore();
    default:
      throw new Error(`Unsupported memory backend: ${String(resolved)}`);
  }
}

export * from "./types.ts";
export { CarpathyStore } from "./carpathy.ts";
export { SecondBrainStore } from "./second-brain.ts";
export { McpHttpClient, parseMcpHttpBody } from "./mcp-http.ts";
