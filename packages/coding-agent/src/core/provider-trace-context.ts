// Propagates the active provider trace through async serial fetch work.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Api } from "@earendil-works/pi-ai";

export interface ActiveProviderTrace<TApi extends Api = Api> {
	traceId: string;
	api: TApi;
	provider: string;
	model: string;
}

const activeTrace = new AsyncLocalStorage<ActiveProviderTrace>();

/** Run an operation with the current provider trace available to nested fetch calls. */
export function runWithProviderTrace<T>(trace: ActiveProviderTrace, operation: () => T): T {
	return activeTrace.run(trace, operation);
}

/** Return the provider trace surrounding the current async operation. */
export function getActiveProviderTrace(): ActiveProviderTrace | undefined {
	return activeTrace.getStore();
}
