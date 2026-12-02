import type { KernelReadApiService } from "@codecaine-ai/agent-kernel";
import type { KernelTraceReadQuery } from "@codecaine-ai/agent-kernel/read-api";

export function optionalReadService(getService: () => KernelReadApiService | null) {
  // TODO(port:A-CALLBACK): getContainerTrace: it uses `getContainerTrace` where the rule cannot yield an Effect, and a runner must not run inside an Effect
  // TODO(port:A-CALLBACK): listSessionContainers: it uses `listSessionContainers` where the rule cannot yield an Effect, and a runner must not run inside an Effect
  // TODO(port:A-CALLBACK): getBlob: it uses `getBlob` where the rule cannot yield an Effect, and a runner must not run inside an Effect
  // TODO(port:A-CALLBACK): getRunTurnContext: it uses `getRunTurnContext` where the rule cannot yield an Effect, and a runner must not run inside an Effect
  return {
    async getContainerTrace(containerId: string, query: KernelTraceReadQuery) {
      return (await getService()?.getContainerTrace(containerId, query)) ?? null;
    },
    async listSessionContainers(query: KernelTraceReadQuery) {
      return (
        (await getService()?.listSessionContainers?.(query)) ?? {
          trace_sessions: [],
        }
      );
    },
    async getBlob(hash: string) {
      return (await getService()?.getBlob?.(hash)) ?? null;
    },
    async getRunTurnContext(runId: string, turnNumber: number) {
      return (
        (await getService()?.getRunTurnContext?.(runId, turnNumber)) ?? null
      );
    },
  };
}
