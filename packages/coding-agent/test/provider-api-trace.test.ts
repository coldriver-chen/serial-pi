import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { traceProviderFetch } from "../src/core/provider-api-trace.ts";

const originalTraceEnv = process.env.PI_RESPONSE_API_TRACE;
const originalTraceFileEnv = process.env.PI_RESPONSE_API_TRACE_FILE;
let traceDirectory: string | undefined;

afterEach(() => {
	if (traceDirectory) {
		rmSync(traceDirectory, { recursive: true, force: true });
		traceDirectory = undefined;
	}
	if (originalTraceEnv === undefined) delete process.env.PI_RESPONSE_API_TRACE;
	else process.env.PI_RESPONSE_API_TRACE = originalTraceEnv;
	if (originalTraceFileEnv === undefined) delete process.env.PI_RESPONSE_API_TRACE_FILE;
	else process.env.PI_RESPONSE_API_TRACE_FILE = originalTraceFileEnv;
});

describe("provider API JSON trace", () => {
	it("logs Chat Completions requests, SSE chunks, and tool calls", async () => {
		traceDirectory = mkdtempSync(join(tmpdir(), "pi-provider-api-trace-"));
		const traceFile = join(traceDirectory, "trace.jsonl");
		process.env.PI_RESPONSE_API_TRACE = "1";
		process.env.PI_RESPONSE_API_TRACE_FILE = traceFile;

		const chunks = [
			{ object: "chat.completion.chunk", choices: [{ delta: { content: "hi" }, index: 0 }] },
			{
				object: "chat.completion.chunk",
				choices: [
					{
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_1",
									function: { name: "read", arguments: '{"path":"a"}' },
								},
							],
						},
						index: 0,
					},
				],
			},
		];
		const sse = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
		const tracedFetch = traceProviderFetch(
			{
				id: "deepseek-v4-pro",
				name: "DeepSeek V4 Pro",
				api: "openai-completions",
				provider: "deepseek",
				baseUrl: "https://api.deepseek.com",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			} satisfies Model<"openai-completions">,
			undefined,
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);

		const response = await tracedFetch("https://api.deepseek.com/chat/completions", {
			method: "POST",
			body: JSON.stringify({ model: "deepseek-v4-pro", stream: true }),
		});
		await response.text();
		await new Promise((resolve) => setTimeout(resolve, 0));

		const records = readFileSync(traceFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(records[0]).toMatchObject({
			event: "http_request",
			method: "POST",
			provider: "deepseek",
			body: { model: "deepseek-v4-pro", stream: true },
		});
		expect(records[1]).toMatchObject({ event: "http_response", status: 200 });
		expect(records.filter((record) => record.event === "sse_event")).toHaveLength(2);
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "sse_event",
				type: "chat.completion.chunk",
				toolCalls: [expect.objectContaining({ id: "call_1", name: "read", arguments: '{"path":"a"}' })],
			}),
		);
	});
});
