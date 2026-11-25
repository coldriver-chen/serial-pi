import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as streamCodexResponses } from "../src/api/openai-codex-responses.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const originalTraceEnv = process.env.PI_RESPONSE_API_TRACE;
const originalTraceFileEnv = process.env.PI_RESPONSE_API_TRACE_FILE;
let traceDirectory: string | undefined;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	if (traceDirectory) {
		rmSync(traceDirectory, { recursive: true, force: true });
		traceDirectory = undefined;
	}
	if (originalTraceEnv === undefined) {
		delete process.env.PI_RESPONSE_API_TRACE;
	} else {
		process.env.PI_RESPONSE_API_TRACE = originalTraceEnv;
	}
	if (originalTraceFileEnv === undefined) {
		delete process.env.PI_RESPONSE_API_TRACE_FILE;
	} else {
		process.env.PI_RESPONSE_API_TRACE_FILE = originalTraceFileEnv;
	}
});

function mockToken(): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		"utf8",
	).toString("base64");
	return `aaa.${payload}.bbb`;
}

describe("Responses API JSON trace", () => {
	it("logs the POST request, SSE event types, and tool-call fields", async () => {
		delete process.env.PI_RESPONSE_API_TRACE;
		traceDirectory = mkdtempSync(join(tmpdir(), "pi-response-api-trace-"));
		const traceFile = join(traceDirectory, "trace.jsonl");
		process.env.PI_RESPONSE_API_TRACE_FILE = traceFile;

		const events = [
			{ type: "response.created", response: { id: "resp_1" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			},
			{ type: "response.output_text.delta", output_index: 0, delta: "hello" },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "hello" }],
				},
			},
			{
				type: "response.output_item.added",
				output_index: 1,
				item: {
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "read",
					arguments: "",
					status: "in_progress",
				},
			},
			{
				type: "response.function_call_arguments.delta",
				output_index: 1,
				item_id: "fc_1",
				call_id: "call_1",
				name: "read",
				delta: '{"path":"a"}',
			},
			{
				type: "response.function_call_arguments.done",
				output_index: 1,
				item_id: "fc_1",
				call_id: "call_1",
				name: "read",
				arguments: '{"path":"a"}',
			},
			{
				type: "response.output_item.done",
				output_index: 1,
				item: {
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "read",
					arguments: '{"path":"a"}',
					status: "completed",
				},
			},
			{
				type: "response.completed",
				response: {
					id: "resp_1",
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
		];
		const sse = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
		const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
			expect(init?.method).toBe("POST");
			const headers = init?.headers instanceof Headers ? init.headers : undefined;
			expect(headers?.get("accept")).toBe("text/event-stream");
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-6.2-sol",
			name: "GPT-6.2 Sol",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 500000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			messages: [{ role: "user", content: "Read a", timestamp: 1 }],
			tools: [
				{
					name: "read",
					description: "Read a file",
					parameters: {
						type: "object",
						properties: { path: { type: "string" } },
						required: ["path"],
						additionalProperties: false,
					},
				},
			],
		});

		const result = await streamCodexResponses(model, context, {
			apiKey: mockToken(),
			transport: "sse",
		}).result();

		expect(result.stopReason).toBe("toolUse");
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const records = readFileSync(traceFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(records[0]).toMatchObject({
			event: "http_request",
			method: "POST",
			transport: "http-sse",
			api: "openai-codex-responses",
			model: "gpt-6.2-sol",
			body: { stream: true },
		});
		expect(records[1]).toMatchObject({
			event: "http_response",
			status: 200,
			contentType: "text/event-stream",
		});
		expect(records.map((record) => record.type).filter(Boolean)).toEqual(events.map((event) => event.type));
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "sse_event",
				type: "response.output_text.delta",
				data: expect.objectContaining({ delta: "hello" }),
			}),
		);
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "sse_event",
				type: "response.output_item.done",
				toolCall: expect.objectContaining({
					kind: "function_call",
					phase: "done",
					callId: "call_1",
					name: "read",
					arguments: '{"path":"a"}',
				}),
			}),
		);
	});
});
