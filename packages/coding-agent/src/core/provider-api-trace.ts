// Appends JSONL request, response, and SSE traces for non-Responses providers.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Api, FetchFunction, Model, ProviderEnv } from "@earendil-works/pi-ai";

const RESPONSES_API_TRACE_ENV = "PI_RESPONSE_API_TRACE";
const RESPONSES_API_TRACE_FILE_ENV = "PI_RESPONSE_API_TRACE_FILE";
const DEFAULT_RESPONSES_API_TRACE_FILE = "pi-response-api.jsonl";
const TRACE_SCHEMA = "pi.provider-api.trace.v1";
const RESPONSE_APIS = new Set<Api>(["openai-responses", "azure-openai-responses", "openai-codex-responses"]);

type TraceRecord = Record<string, unknown>;

/** Wraps a non-Responses provider fetch with default-on JSONL tracing. */
export function traceProviderFetch<TApi extends Api>(
	model: Model<TApi>,
	env: ProviderEnv | undefined,
	fetch: FetchFunction = globalThis.fetch,
): FetchFunction {
	if (RESPONSE_APIS.has(model.api) || !isTraceEnabled(env)) return fetch;

	return async (input, init) => {
		const method = init?.method?.toUpperCase() ?? "GET";
		writeTrace(
			{
				schema: TRACE_SCHEMA,
				timestamp: new Date().toISOString(),
				event: "http_request",
				api: model.api,
				provider: model.provider,
				model: model.id,
				method,
				url: getRequestUrl(input),
				body: parseRequestBody(init?.body),
			},
			env,
		);

		const response = await fetch(input, init);
		const contentType = response.headers.get("content-type");
		writeTrace(
			{
				schema: TRACE_SCHEMA,
				timestamp: new Date().toISOString(),
				event: "http_response",
				api: model.api,
				provider: model.provider,
				model: model.id,
				status: response.status,
				contentType,
			},
			env,
		);
		return traceResponseBody(model, response, contentType, env);
	};
}

function traceResponseBody<TApi extends Api>(
	model: Model<TApi>,
	response: Response,
	contentType: string | null,
	env: ProviderEnv | undefined,
): Response {
	if (!response.body || !contentType?.toLowerCase().includes("text/event-stream")) return response;

	const [body, tracedBody] = response.body.tee();
	void readSSE(model, tracedBody, env);
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

async function readSSE<TApi extends Api>(
	model: Model<TApi>,
	body: ReadableStream<Uint8Array>,
	env: ProviderEnv | undefined,
): Promise<void> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			buffer += decoder.decode(value, { stream: !done });
			buffer = buffer.replace(/\r\n/g, "\n");
			let frameEnd = buffer.indexOf("\n\n");
			while (frameEnd !== -1) {
				traceSSEFrame(model, buffer.slice(0, frameEnd), env);
				buffer = buffer.slice(frameEnd + 2);
				frameEnd = buffer.indexOf("\n\n");
			}
			if (done) {
				if (buffer.trim()) traceSSEFrame(model, buffer, env);
				break;
			}
		}
	} finally {
		reader.releaseLock();
	}
}

function traceSSEFrame<TApi extends Api>(model: Model<TApi>, frame: string, env: ProviderEnv | undefined): void {
	const data = frame
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trim())
		.join("\n")
		.trim();
	if (!data || data === "[DONE]") return;

	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		parsed = data;
	}
	const record = isRecord(parsed) ? parsed : undefined;
	const type =
		typeof record?.type === "string" ? record.type : typeof record?.object === "string" ? record.object : "message";
	const toolCalls = getToolCalls(record);
	writeTrace(
		{
			schema: TRACE_SCHEMA,
			timestamp: new Date().toISOString(),
			event: "sse_event",
			api: model.api,
			provider: model.provider,
			model: model.id,
			type,
			...(toolCalls.length > 0 ? { toolCalls } : {}),
			data: parsed,
		},
		env,
	);
}

function getToolCalls(record: TraceRecord | undefined): TraceRecord[] {
	if (!Array.isArray(record?.choices)) return [];
	const toolCalls: TraceRecord[] = [];
	for (const choice of record.choices) {
		if (!isRecord(choice) || !isRecord(choice.delta) || !Array.isArray(choice.delta.tool_calls)) continue;
		for (const toolCall of choice.delta.tool_calls) {
			if (!isRecord(toolCall)) continue;
			const fn = isRecord(toolCall.function) ? toolCall.function : undefined;
			toolCalls.push({
				index: toolCall.index,
				id: toolCall.id,
				name: fn?.name,
				arguments: fn?.arguments,
			});
		}
	}
	return toolCalls;
}

function parseRequestBody(body: RequestInit["body"]): unknown {
	if (body === null || body === undefined) return undefined;
	if (typeof body === "string") return parseJsonOrText(body);
	if (body instanceof Uint8Array) return parseJsonOrText(new TextDecoder().decode(body));
	if (body instanceof ArrayBuffer) return parseJsonOrText(new TextDecoder().decode(body));
	return { kind: body.constructor.name };
}

function parseJsonOrText(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function getRequestUrl(input: string | URL | Request): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

function isTraceEnabled(env: ProviderEnv | undefined): boolean {
	const value = env?.[RESPONSES_API_TRACE_ENV] ?? process.env[RESPONSES_API_TRACE_ENV];
	const normalized = value?.trim().toLowerCase();
	return normalized !== "0" && normalized !== "false";
}

function writeTrace(record: TraceRecord, env: ProviderEnv | undefined): void {
	const configuredFile =
		env?.[RESPONSES_API_TRACE_FILE_ENV] ??
		process.env[RESPONSES_API_TRACE_FILE_ENV] ??
		DEFAULT_RESPONSES_API_TRACE_FILE;
	const traceFile = resolve(configuredFile);
	try {
		mkdirSync(dirname(traceFile), { recursive: true });
		appendFileSync(traceFile, `${JSON.stringify(record)}\n`, "utf8");
	} catch (error) {
		// Observability must not fail a provider request.
		console.error(`Failed to write provider API trace to ${traceFile}: ${String(error)}`);
	}
}

function isRecord(value: unknown): value is TraceRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
