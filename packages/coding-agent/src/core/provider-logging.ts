// Logs provider HTTP, response, and SSE activity through pino for DeepSeek diagnostics.
import { randomUUID } from "node:crypto";
import type { Api, FetchFunction, Model, ProviderEnv } from "@earendil-works/pi-ai";
import type { Logger } from "pino";
import { getLogger, logError } from "./logging.ts";
import { type ActiveProviderTrace, runWithProviderTrace } from "./provider-trace-context.ts";

const PROVIDER_TRACE_ENV = "PI_PROVIDER_TRACE";
const RESPONSE_IDENTIFIER_HEADERS = [
	"request-id",
	"x-request-id",
	"cf-ray",
	"x-ratelimit-limit-requests",
	"x-ratelimit-remaining-requests",
	"x-ratelimit-limit-tokens",
	"x-ratelimit-remaining-tokens",
];

type TraceRecord = Record<string, unknown>;

/** Wraps provider fetch calls with pino request, response, and SSE traces. */
export function traceProviderFetch<TApi extends Api>(
	model: Model<TApi>,
	env: ProviderEnv | undefined,
	fetch: FetchFunction = globalThis.fetch,
	logger: Logger = getLogger(),
): FetchFunction {
	if (!isProviderTraceEnabled(env)) return fetch;

	return async (input, init) => {
		const traceId = randomUUID();
		const startedAt = performance.now();
		const method = init?.method?.toUpperCase() ?? "GET";
		const url = getRequestUrl(input);
		const baseContext = {
			traceId,
			api: model.api,
			provider: model.provider,
			model: model.id,
			method,
			url,
		};
		const trace: ActiveProviderTrace = {
			traceId,
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		logger.info(
			{
				...baseContext,
				event: "provider.request",
				headerNames: getHeaderNames(init?.headers),
				bodyBytes: getBodyBytes(init?.body),
			},
			"Provider request started",
		);
		logger.trace(
			{
				...baseContext,
				event: "provider.request_body",
				body: parseRequestBody(init?.body),
			},
			"Provider request body",
		);

		try {
			const response = await runWithProviderTrace(trace, () => fetch(input, init));
			const durationMs = elapsedMs(startedAt);
			const responseContext = {
				...baseContext,
				event: "provider.response",
				status: response.status,
				statusText: response.statusText,
				contentType: response.headers.get("content-type"),
				responseHeaders: getResponseIdentifiers(response.headers),
				durationMs,
			};
			if (response.ok) {
				logger.info(responseContext, "Provider response received");
			} else {
				logger.warn(responseContext, "Provider returned an error status");
			}
			return traceResponseBody(model, response, traceId, logger);
		} catch (error) {
			logError(logger, "provider.request_failed", error, {
				...baseContext,
				durationMs: elapsedMs(startedAt),
			});
			throw error;
		}
	};
}

function traceResponseBody<TApi extends Api>(
	model: Model<TApi>,
	response: Response,
	traceId: string,
	logger: Logger,
): Response {
	const contentType = response.headers.get("content-type");
	if (!response.body || !contentType?.toLowerCase().includes("text/event-stream")) return response;

	const [body, tracedBody] = response.body.tee();
	void readSSE(model, tracedBody, traceId, logger);
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

async function readSSE<TApi extends Api>(
	model: Model<TApi>,
	body: ReadableStream<Uint8Array>,
	traceId: string,
	logger: Logger,
): Promise<void> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let sequence = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			buffer += decoder.decode(value, { stream: !done });
			buffer = buffer.replace(/\r\n/g, "\n");
			let frameEnd = buffer.indexOf("\n\n");
			while (frameEnd !== -1) {
				traceSSEFrame(model, buffer.slice(0, frameEnd), traceId, sequence++, logger);
				buffer = buffer.slice(frameEnd + 2);
				frameEnd = buffer.indexOf("\n\n");
			}
			if (done) {
				if (buffer.trim()) traceSSEFrame(model, buffer, traceId, sequence, logger);
				break;
			}
		}
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") {
			logger.debug(
				{
					event: "provider.sse_stream_aborted",
					traceId,
					api: model.api,
					provider: model.provider,
					model: model.id,
					sequence,
				},
				"Provider SSE stream aborted",
			);
		} else {
			logError(logger, "provider.sse_stream_failed", error, {
				traceId,
				api: model.api,
				provider: model.provider,
				model: model.id,
				sequence,
			});
		}
	} finally {
		reader.releaseLock();
	}
}

function traceSSEFrame<TApi extends Api>(
	model: Model<TApi>,
	frame: string,
	traceId: string,
	sequence: number,
	logger: Logger,
): void {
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
	logger.trace(
		{
			event: "provider.sse_event",
			traceId,
			sequence,
			api: model.api,
			provider: model.provider,
			model: model.id,
			type,
			...(toolCalls.length > 0 ? { toolCalls } : {}),
			data: parsed,
		},
		"Provider SSE event",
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

function getBodyBytes(body: RequestInit["body"]): number | undefined {
	if (body === null || body === undefined) return 0;
	if (typeof body === "string") return Buffer.byteLength(body);
	if (body instanceof Uint8Array) return body.byteLength;
	if (body instanceof ArrayBuffer) return body.byteLength;
	if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString());
	return undefined;
}

function getHeaderNames(headers: RequestInit["headers"]): string[] {
	return Array.from(new Headers(headers).keys()).sort();
}

function getResponseIdentifiers(headers: Headers): Record<string, string> {
	const identifiers: Record<string, string> = {};
	for (const name of RESPONSE_IDENTIFIER_HEADERS) {
		const value = headers.get(name);
		if (value) identifiers[name] = value;
	}
	return identifiers;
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

function isProviderTraceEnabled(env: ProviderEnv | undefined): boolean {
	const value = env?.[PROVIDER_TRACE_ENV] ?? process.env[PROVIDER_TRACE_ENV];
	const normalized = value?.trim().toLowerCase();
	return normalized !== "0" && normalized !== "false";
}

function elapsedMs(startedAt: number): number {
	return Math.round((performance.now() - startedAt) * 10) / 10;
}

function isRecord(value: unknown): value is TraceRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
