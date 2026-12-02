import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createFileLogger } from "../src/core/logging.ts";
import { traceProviderFetch } from "../src/core/provider-logging.ts";
import { getActiveProviderTrace } from "../src/core/provider-trace-context.ts";

const originalTraceEnv = process.env.PI_PROVIDER_TRACE;
let traceDirectory: string | undefined;

afterEach(() => {
	if (traceDirectory) {
		rmSync(traceDirectory, { recursive: true, force: true });
		traceDirectory = undefined;
	}
	if (originalTraceEnv === undefined) delete process.env.PI_PROVIDER_TRACE;
	else process.env.PI_PROVIDER_TRACE = originalTraceEnv;
});

describe("provider pino trace", () => {
	it("logs Chat Completions requests, SSE chunks, and tool calls", async () => {
		traceDirectory = mkdtempSync(join(tmpdir(), "pi-provider-log-"));
		const traceFile = join(traceDirectory, "pi.log");
		process.env.PI_PROVIDER_TRACE = "1";
		const logger = createFileLogger({ level: "trace", filePath: traceFile });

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
		let activeTrace: ReturnType<typeof getActiveProviderTrace>;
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
			async () => {
				activeTrace = getActiveProviderTrace();
				return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
			},
			logger,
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
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "provider.request_body",
				provider: "deepseek",
				body: { model: "deepseek-v4-pro", stream: true },
			}),
		);
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "provider.response",
				status: 200,
			}),
		);
		const sseEvents = records.filter((record) => record.event === "provider.sse_event");
		expect(activeTrace).toMatchObject({ provider: "deepseek", model: "deepseek-v4-pro" });
		expect(activeTrace?.traceId).toBe(records[0]?.traceId);
		expect(sseEvents).toHaveLength(2);
		expect(sseEvents).toContainEqual(
			expect.objectContaining({
				type: "chat.completion.chunk",
				toolCalls: [expect.objectContaining({ id: "call_1", name: "read", arguments: '{"path":"a"}' })],
			}),
		);
	});

	it("logs provider failures with their cause chain", async () => {
		traceDirectory = mkdtempSync(join(tmpdir(), "pi-provider-log-error-"));
		const traceFile = join(traceDirectory, "pi.log");
		const logger = createFileLogger({ level: "info", filePath: traceFile });
		const cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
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
			async () => {
				throw new Error("fetch failed", { cause });
			},
			logger,
		);

		await expect(
			tracedFetch("https://api.deepseek.com/chat/completions", {
				method: "POST",
				body: "{}",
			}),
		).rejects.toThrow("fetch failed");

		const records = readFileSync(traceFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "provider.request_failed",
				provider: "deepseek",
				error: expect.objectContaining({
					message: "fetch failed",
					cause: expect.objectContaining({ message: "connect ECONNREFUSED", code: "ECONNREFUSED" }),
				}),
			}),
		);
	});

	it("traces Responses API SSE events through the same pino logger", async () => {
		traceDirectory = mkdtempSync(join(tmpdir(), "pi-provider-responses-log-"));
		const traceFile = join(traceDirectory, "pi.log");
		const logger = createFileLogger({ level: "trace", filePath: traceFile });
		const sse = 'data: {"type":"response.output_text.delta","delta":"hello"}\n\ndata: [DONE]\n\n';
		const tracedFetch = traceProviderFetch(
			{
				id: "gpt-test",
				name: "GPT Test",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://api.openai.com/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			} satisfies Model<"openai-responses">,
			undefined,
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
			logger,
		);

		const response = await tracedFetch("https://api.openai.com/v1/responses", {
			method: "POST",
			body: "{}",
		});
		await response.text();
		await new Promise((resolve) => setTimeout(resolve, 0));

		const records = readFileSync(traceFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "provider.sse_event",
				provider: "openai",
				type: "response.output_text.delta",
				data: expect.objectContaining({ delta: "hello" }),
			}),
		);
	});
});
