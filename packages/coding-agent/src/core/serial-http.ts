// Routes Pi HTTP requests over a framed serial link to a peer that performs the network request.
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { getPackageDir, getSerialHttpHelperPath } from "../config.ts";
import { encodeSerialFrame, SerialFrameDecoder, SerialFrameKind } from "./serial-protocol.ts";

const DEFAULT_BAUD_RATE = 921_600;
const DEFAULT_CHUNK_BYTES = 8192;
const DEFAULT_TIMEOUT_MS = 300_000;
const OMITTED_REQUEST_HEADERS = new Set([
	"accept-encoding",
	"connection",
	"content-length",
	"host",
	"transfer-encoding",
]);
let serialHttpFetchInstalled = false;

interface SerialHttpOptions {
	path: string;
	baudRate: number;
	timeoutMs: number;
}

interface SerialHttpRequest {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: Uint8Array;
	signal?: AbortSignal;
}

interface PendingRequest {
	requestId: number;
	signal?: AbortSignal;
	responseBody: ReadableStream<Uint8Array>;
	bodyController: ReadableStreamDefaultController<Uint8Array>;
	head: Promise<Response>;
	resolveHead: (response: Response) => void;
	rejectHead: (error: Error) => void;
	done: Promise<void>;
	resolveDone: () => void;
	headSettled: boolean;
	ended: boolean;
	cleanup: () => void;
}

interface ResponseHead {
	status: number;
	statusText: string;
	headers: Record<string, string>;
}

/** Installs the serial fetch peer when PI_SERIAL_PORT is configured. */
export function installSerialHttpFetch(): string | undefined {
	const configuredPort = process.env.PI_SERIAL_PORT?.trim();
	const path = configuredPort === undefined || configuredPort === "" ? defaultSerialPort() : configuredPort;
	if (!path || path.toLowerCase() === "off") return undefined;

	const baudRate = parsePositiveInteger(process.env.PI_SERIAL_BAUD, DEFAULT_BAUD_RATE, "PI_SERIAL_BAUD");
	const timeoutMs = parsePositiveInteger(process.env.PI_SERIAL_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, "PI_SERIAL_TIMEOUT_MS");
	const transport = new SerialHttpTransport({ path, baudRate, timeoutMs });
	globalThis.fetch = (input, init) => transport.fetch(input, init);
	serialHttpFetchInstalled = true;
	// Startup catalogs, update checks, and package operations must not bypass the serial peer.
	process.env.PI_OFFLINE = "1";
	process.env.PI_SKIP_VERSION_CHECK = "1";
	return path;
}

/** Reports whether network requests are routed through the serial peer. */
export function isSerialHttpFetchInstalled(): boolean {
	return serialHttpFetchInstalled;
}

class SerialHttpTransport {
	private readonly path: string;
	private readonly baudRate: number;
	private readonly decoder = new SerialFrameDecoder();
	private readonly pending = new Map<number, PendingRequest>();
	private readonly timeoutMs: number;
	private requestTail = Promise.resolve();
	private nextRequestId = 1;

	constructor(options: SerialHttpOptions) {
		this.path = options.path;
		this.baudRate = options.baudRate;
		this.timeoutMs = options.timeoutMs;
	}

	fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const task = this.requestTail.then(async () => {
			const request = await readRequest(input, init);
			const pending = this.createPending(nextRequestId(this.nextRequestId++), request.signal);
			this.pending.set(pending.requestId, pending);
			try {
				await this.startRequest(pending, request);
				const response = await this.waitForResponseHead(pending);
				return { response, done: pending.done };
			} catch (error) {
				this.failPending(pending, toError(error));
				throw error;
			}
		});
		this.requestTail = task.then(
			(result) => result.done,
			() => undefined,
		);
		return task.then((result) => result.response);
	}

	private createPending(requestId: number, signal?: AbortSignal): PendingRequest {
		let resolveHead!: (response: Response) => void;
		let rejectHead!: (error: Error) => void;
		let resolveDone!: () => void;
		const head = new Promise<Response>((resolve, reject) => {
			resolveHead = resolve;
			rejectHead = reject;
		});
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		let bodyController!: ReadableStreamDefaultController<Uint8Array>;
		const responseBody = new ReadableStream<Uint8Array>({
			start: (controller) => {
				bodyController = controller;
			},
			cancel: () => {
				this.finishPending(requestId);
			},
		});
		const pending: PendingRequest = {
			requestId,
			signal,
			responseBody,
			bodyController,
			head,
			resolveHead,
			rejectHead,
			done,
			resolveDone,
			headSettled: false,
			ended: false,
			cleanup: () => {},
		};
		signal?.addEventListener(
			"abort",
			() => {
				if (!this.pending.has(requestId)) return;
				this.failPending(pending, abortError(signal.reason));
			},
			{ once: true },
		);
		return pending;
	}

	private async startRequest(pending: PendingRequest, request: SerialHttpRequest): Promise<void> {
		const metadata = Buffer.from(
			JSON.stringify({ method: request.method, url: request.url, headers: request.headers }),
			"utf8",
		);
		const frames = [
			encodeSerialFrame({
				kind: SerialFrameKind.RequestHead,
				requestId: pending.requestId,
				sequence: 0,
				data: metadata,
			}),
		];
		let sequence = 0;
		for (let offset = 0; offset < request.body.length; offset += DEFAULT_CHUNK_BYTES) {
			frames.push(
				encodeSerialFrame({
					kind: SerialFrameKind.RequestData,
					requestId: pending.requestId,
					sequence: sequence++,
					data: request.body.subarray(offset, offset + DEFAULT_CHUNK_BYTES),
				}),
			);
		}
		frames.push(
			encodeSerialFrame({
				kind: SerialFrameKind.RequestEnd,
				requestId: pending.requestId,
				sequence,
				data: new Uint8Array(),
			}),
		);

		const nodeBinary = process.env.PI_NODE_BINARY?.trim() || "node";
		const child = spawn(nodeBinary, [getSerialHttpHelperPath(), this.path, String(this.baudRate)], {
			cwd: getPackageDir(),
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		let stderr = "";
		let cleaned = false;
		pending.cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			if (child.exitCode === null) child.kill();
		};
		child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.stdin.on("error", (error) => this.failPending(pending, error));
		child.stdin.end(Buffer.concat(frames));
		child.on("error", (error) => this.failPending(pending, error));
		child.on("exit", (code, signal) => {
			if (pending.ended) return;
			const detail = stderr.trim() || `signal ${signal ?? "none"}`;
			this.failPending(pending, new Error(`Serial helper exited with code ${code ?? "unknown"}: ${detail}`));
		});
	}

	private waitForResponseHead(pending: PendingRequest): Promise<Response> {
		return withTimeout(pending.head, this.timeoutMs, `Serial peer did not answer request ${pending.requestId}`);
	}

	private receive(chunk: Buffer): void {
		for (const frame of this.decoder.push(chunk)) {
			const pending = this.pending.get(frame.requestId);
			if (!pending) continue;
			switch (frame.kind) {
				case SerialFrameKind.ResponseHead:
					this.receiveResponseHead(pending, frame.data);
					break;
				case SerialFrameKind.ResponseData:
					if (pending.ended) break;
					pending.bodyController.enqueue(frame.data);
					break;
				case SerialFrameKind.ResponseEnd:
					pending.ended = true;
					pending.bodyController.close();
					this.finishPending(pending.requestId);
					break;
				case SerialFrameKind.Error:
					this.failPending(pending, new Error(new TextDecoder().decode(frame.data)));
					break;
				default:
					break;
			}
		}
	}

	private receiveResponseHead(pending: PendingRequest, data: Uint8Array): void {
		if (pending.headSettled) return;
		let value: unknown;
		try {
			value = JSON.parse(new TextDecoder().decode(data));
		} catch {
			this.failPending(pending, new Error("Serial peer sent invalid response metadata"));
			return;
		}
		if (!isResponseHead(value)) {
			this.failPending(pending, new Error("Serial peer sent invalid response metadata"));
			return;
		}
		pending.headSettled = true;
		pending.resolveHead(
			new Response(pending.responseBody, {
				status: value.status,
				statusText: value.statusText,
				headers: value.headers,
			}),
		);
	}

	private finishPending(requestId: number): void {
		const pending = this.pending.get(requestId);
		if (!pending) return;
		this.pending.delete(requestId);
		pending.cleanup();
		pending.resolveDone();
	}

	private failPending(pending: PendingRequest, error: Error): void {
		if (this.pending.get(pending.requestId) !== pending) return;
		if (!pending.headSettled) {
			pending.headSettled = true;
			pending.rejectHead(error);
		}
		if (!pending.ended) {
			pending.ended = true;
			pending.bodyController.error(error);
		}
		this.finishPending(pending.requestId);
	}
}

async function readRequest(input: string | URL | Request, init?: RequestInit): Promise<SerialHttpRequest> {
	const request = typeof Request !== "undefined" && input instanceof Request ? input : undefined;
	const headers = new Headers(init?.headers ?? request?.headers);
	const acceptedHeaders: Record<string, string> = {};
	for (const [name, value] of headers) {
		if (!OMITTED_REQUEST_HEADERS.has(name.toLowerCase())) acceptedHeaders[name] = value;
	}
	return {
		method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
		url: request?.url ?? String(input),
		headers: acceptedHeaders,
		body: await readRequestBody(request, init),
		signal: init?.signal ?? request?.signal,
	};
}

async function readRequestBody(request: Request | undefined, init: RequestInit | undefined): Promise<Uint8Array> {
	const body = init?.body;
	if (body !== undefined && body !== null) {
		if (typeof body === "string") return Buffer.from(body, "utf8");
		if (body instanceof Uint8Array) return body;
		if (body instanceof ArrayBuffer) return new Uint8Array(body);
		if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
		if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
		throw new Error(`Unsupported serial HTTP request body: ${body.constructor.name}`);
	}
	if (!request?.body) return new Uint8Array();
	return new Uint8Array(await request.clone().arrayBuffer());
}

function isResponseHead(value: unknown): value is ResponseHead {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.status !== "number" || !Number.isInteger(candidate.status)) return false;
	if (candidate.status < 100 || candidate.status > 599) return false;
	if (typeof candidate.statusText !== "string") return false;
	if (typeof candidate.headers !== "object" || candidate.headers === null || Array.isArray(candidate.headers)) {
		return false;
	}
	return Object.values(candidate.headers).every((header) => typeof header === "string");
}

function parsePositiveInteger(value: string | undefined, fallback: number, name: string): number {
	if (value === undefined || value.trim() === "") return fallback;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
	return parsed;
}

function defaultSerialPort(): string | undefined {
	return process.platform === "win32" ? "COM110" : undefined;
}

function nextRequestId(current: number): number {
	return current > 0xffff ? 1 : current;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function abortError(reason: unknown): Error {
	const error = new Error("Serial HTTP request aborted", { cause: reason });
	error.name = "AbortError";
	return error;
}

function toError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}
