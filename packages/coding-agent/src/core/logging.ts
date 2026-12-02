// Structured JSON logging for CLI diagnostics; protocol output remains on stdout.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import pino, { type Logger } from "pino";
import { APP_NAME, getLogFilePath, VERSION } from "../config.ts";

const DEFAULT_LOG_LEVEL = "info";
const LOG_LEVELS = new Set(["fatal", "error", "warn", "info", "debug", "trace", "silent"]);
const MAX_ERROR_DEPTH = 6;
const SENSITIVE_LOG_KEYS = [
	"authorization",
	"apiKey",
	"api_key",
	"apiToken",
	"api_token",
	"password",
	"secret",
	"access_token",
	"refresh_token",
];
const REDACTIONS = SENSITIVE_LOG_KEYS.flatMap((key) => [
	key,
	...Array.from({ length: MAX_ERROR_DEPTH }, (_, index) => `${"*.".repeat(index + 1)}${key}`),
]);

type LogContext = Record<string, unknown>;

let processLogger: Logger | undefined;

class ReopenableFileDestination {
	private readonly filePath: string;

	constructor(filePath: string) {
		this.filePath = filePath;
		this.write("");
	}

	write(message: string): void {
		try {
			mkdirSync(dirname(this.filePath), { recursive: true });
			appendFileSync(this.filePath, message);
		} catch {
			// Logging must not prevent the CLI from running if the destination is unavailable.
		}
	}
}

/** Return the process-wide file logger, creating it on first use. */
export function getLogger(): Logger {
	processLogger ??= createFileLogger();
	return processLogger;
}

/** Create a pino logger that appends synchronous JSON lines to a file. */
export function createFileLogger(options: { level?: string; filePath?: string } = {}): Logger {
	const level = options.level ? normalizeLogLevel(options.level) : logLevelFromEnv();
	const filePath = resolve(options.filePath ?? getLogFilePath());
	try {
		return pino(
			{
				level,
				base: { app: APP_NAME, version: VERSION, pid: process.pid },
				timestamp: pino.stdTimeFunctions.isoTime,
				redact: {
					paths: REDACTIONS,
					censor: "[REDACTED]",
				},
			},
			new ReopenableFileDestination(filePath),
		);
	} catch {
		// A broken log destination must not prevent the CLI from starting.
		return pino({ level: "silent" });
	}
}

/** Log an error with its stack, cause chain, and operation context. */
export function logError(logger: Logger, event: string, error: unknown, context: LogContext = {}): void {
	logger.error({ ...context, event, error: errorDetails(error) }, event);
}

/** Log a fatal error with its stack, cause chain, and operation context. */
export function logFatal(logger: Logger, event: string, error: unknown, context: LogContext = {}): void {
	logger.fatal({ ...context, event, error: errorDetails(error) }, event);
}

/** Convert arbitrary thrown values into a stable, inspectable error record. */
export function errorDetails(value: unknown, depth = 0, seen = new Set<object>()): unknown {
	if (value === undefined || value === null) return value;
	if (typeof value !== "object") return value;
	if (seen.has(value) || depth >= MAX_ERROR_DEPTH) return "[Circular or depth limit]";
	seen.add(value);

	if (value instanceof Error) {
		const record = value as Error & Record<string, unknown>;
		return {
			name: value.name,
			message: value.message,
			stack: value.stack,
			code: record.code,
			errno: record.errno,
			syscall: record.syscall,
			path: record.path,
			status: record.status,
			statusCode: record.statusCode,
			body: record.body,
			...(value.cause === undefined ? {} : { cause: errorDetails(value.cause, depth + 1, seen) }),
			...(value instanceof AggregateError
				? { errors: value.errors.map((error) => errorDetails(error, depth + 1, seen)) }
				: {}),
		};
	}

	try {
		return JSON.parse(JSON.stringify(value)) as unknown;
	} catch {
		return String(value);
	}
}

function logLevelFromEnv(): string {
	return normalizeLogLevel(process.env.PI_LOG_LEVEL?.trim() || DEFAULT_LOG_LEVEL);
}

function normalizeLogLevel(value: string): string {
	const normalized = value.toLowerCase();
	return LOG_LEVELS.has(normalized) ? normalized : DEFAULT_LOG_LEVEL;
}
