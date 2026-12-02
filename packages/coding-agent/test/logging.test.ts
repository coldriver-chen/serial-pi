import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { APP_NAME, getLogFilePath, getPackageDir } from "../src/config.ts";
import { createFileLogger, logError } from "../src/core/logging.ts";

let logDirectory: string | undefined;

afterEach(() => {
	if (logDirectory) {
		rmSync(logDirectory, { recursive: true, force: true });
		logDirectory = undefined;
	}
});

describe("structured logging", () => {
	it("defaults the log file beside the executable", () => {
		const originalLogFile = process.env.PI_LOG_FILE;
		try {
			delete process.env.PI_LOG_FILE;
			expect(getLogFilePath()).toBe(join(getPackageDir(), `${APP_NAME}.log`));
		} finally {
			if (originalLogFile === undefined) delete process.env.PI_LOG_FILE;
			else process.env.PI_LOG_FILE = originalLogFile;
		}
	});

	it("recreates the log directory and file after they are deleted", () => {
		logDirectory = mkdtempSync(join(tmpdir(), "pi-log-recreate-"));
		const logFile = join(logDirectory, "nested", "pi.log");
		const logger = createFileLogger({ level: "info", filePath: logFile });

		expect(existsSync(logFile)).toBe(true);
		rmSync(join(logDirectory, "nested"), { recursive: true, force: true });
		logger.info({ event: "test.after_delete" }, "Log after delete");

		expect(readFileSync(logFile, "utf8")).toContain('"event":"test.after_delete"');
	});

	it("records error stacks, cause chains, context, and redacted secrets", () => {
		logDirectory = mkdtempSync(join(tmpdir(), "pi-log-"));
		const logFile = join(logDirectory, "pi.log");
		const logger = createFileLogger({ level: "info", filePath: logFile });
		const cause = new Error("socket closed");
		Object.assign(cause, { code: "ECONNRESET", syscall: "read" });
		const error = new Error("serial request failed", { cause });

		logError(logger, "serial.test_failure", error, {
			requestId: 7,
			authorization: "Bearer secret",
			password: "wifi secret",
			body: { nested: { apiKey: "provider secret" } },
		});

		const record = JSON.parse(readFileSync(logFile, "utf8").trim()) as Record<string, unknown>;
		expect(record).toMatchObject({
			event: "serial.test_failure",
			requestId: 7,
			authorization: "[REDACTED]",
			password: "[REDACTED]",
			body: { nested: { apiKey: "[REDACTED]" } },
			error: {
				name: "Error",
				message: "serial request failed",
				cause: {
					message: "socket closed",
					code: "ECONNRESET",
					syscall: "read",
				},
			},
		});
		expect(String((record.error as Record<string, unknown>).stack)).toContain("serial request failed");
	});
});
