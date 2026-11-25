// Appends JSONL traces for Responses API HTTP requests and stream events.
import type * as NodeFs from "node:fs";
import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import type { Api, Model, ProviderEnv } from "../types.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";

const RESPONSES_API_TRACE_ENV = "PI_RESPONSE_API_TRACE";
const RESPONSES_API_TRACE_FILE_ENV = "PI_RESPONSE_API_TRACE_FILE";
const DEFAULT_RESPONSES_API_TRACE_FILE = "pi-response-api.jsonl";
const TRACE_SCHEMA = "pi.response-api.trace.v1";

type TraceRecord = Record<string, unknown>;
type ProcessWithBuiltinModule = typeof process & {
	getBuiltinModule?: (id: "node:fs") => typeof NodeFs;
};
export type ResponsesApiTraceTransport = "http-sse" | "websocket";

/** Whether request and SSE tracing is enabled; tracing is on unless explicitly disabled. */
export function isResponsesApiTraceEnabled(env?: ProviderEnv): boolean {
	const value = getProviderEnvValue(RESPONSES_API_TRACE_ENV, env)?.trim().toLowerCase();
	return value !== "0" && value !== "false";
}

/** Writes an HTTP request trace with the normalized provider payload. */
export function traceResponsesApiRequest<TApi extends Api>(
	model: Model<TApi>,
	env: ProviderEnv | undefined,
	details: {
		method: "POST";
		transport: "http-sse";
		url: string;
		attempt?: number;
		body: unknown;
	},
): void {
	if (!isResponsesApiTraceEnabled(env)) return;
	writeTrace(
		{
			schema: TRACE_SCHEMA,
			timestamp: new Date().toISOString(),
			event: "http_request",
			api: model.api,
			provider: model.provider,
			model: model.id,
			...details,
		},
		env,
	);
}

/** Writes an HTTP response trace without headers, which can contain credentials. */
export function traceResponsesApiResponse<TApi extends Api>(
	model: Model<TApi>,
	env: ProviderEnv | undefined,
	details: {
		status: number;
		contentType?: string | null;
	},
): void {
	if (!isResponsesApiTraceEnabled(env)) return;
	writeTrace(
		{
			schema: TRACE_SCHEMA,
			timestamp: new Date().toISOString(),
			event: "http_response",
			api: model.api,
			provider: model.provider,
			model: model.id,
			transport: "http-sse",
			...details,
		},
		env,
	);
}

/** Writes one parsed Responses API SSE event and a convenience tool-call view when present. */
export function traceResponsesApiStreamEvent<TApi extends Api>(
	model: Model<TApi>,
	event: ResponseStreamEvent,
	transport: ResponsesApiTraceTransport,
	env?: ProviderEnv,
): void {
	if (!isResponsesApiTraceEnabled(env)) return;
	const toolCall = getToolCallTrace(event);
	writeTrace(
		{
			schema: TRACE_SCHEMA,
			timestamp: new Date().toISOString(),
			event: "sse_event",
			api: model.api,
			provider: model.provider,
			model: model.id,
			transport,
			type: event.type,
			...(toolCall ? { toolCall } : {}),
			data: event,
		},
		env,
	);
}

function getToolCallTrace(event: ResponseStreamEvent): TraceRecord | undefined {
	if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
		const item = event.item;
		if (item.type === "function_call") {
			return {
				kind: "function_call",
				phase: event.type === "response.output_item.added" ? "start" : "done",
				callId: item.call_id,
				name: item.name,
				arguments: item.arguments,
			};
		}
		if (item.type === "custom_tool_call") {
			return {
				kind: "custom_tool_call",
				phase: event.type === "response.output_item.added" ? "start" : "done",
				callId: item.call_id,
				name: item.name,
				input: item.input,
			};
		}
		return undefined;
	}

	if (event.type === "response.function_call_arguments.delta") {
		return {
			kind: "function_call",
			phase: "delta",
			itemId: event.item_id,
			delta: event.delta,
		};
	}
	if (event.type === "response.function_call_arguments.done") {
		return {
			kind: "function_call",
			phase: "arguments_done",
			itemId: event.item_id,
			arguments: event.arguments,
		};
	}
	if (event.type === "response.custom_tool_call_input.delta") {
		return {
			kind: "custom_tool_call",
			phase: "delta",
			itemId: event.item_id,
			delta: event.delta,
		};
	}
	if (event.type === "response.custom_tool_call_input.done") {
		return {
			kind: "custom_tool_call",
			phase: "input_done",
			itemId: event.item_id,
			input: event.input,
		};
	}
	return undefined;
}

function writeTrace(record: TraceRecord, env: ProviderEnv | undefined): void {
	const traceFile = getProviderEnvValue(RESPONSES_API_TRACE_FILE_ENV, env)?.trim() || DEFAULT_RESPONSES_API_TRACE_FILE;
	const fs =
		typeof process === "undefined" ? undefined : (process as ProcessWithBuiltinModule).getBuiltinModule?.("node:fs");
	if (!fs) {
		console.error(JSON.stringify(record));
		return;
	}
	try {
		fs.appendFileSync(traceFile, `${JSON.stringify(record)}\n`, "utf8");
	} catch (error) {
		// Logging must not fail a model request.
		console.error(`Failed to write Responses API trace to ${traceFile}: ${String(error)}`);
	}
}
