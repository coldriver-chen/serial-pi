#!/usr/bin/env node
import { setupCli } from "./cli/setup.ts";
import { recordCrash } from "./core/crash-log.ts";
import { getLogger, logFatal } from "./core/logging.ts";
import { main } from "./main.ts";

setupCli();
void main(process.argv.slice(2)).catch((error: unknown) => {
	logFatal(getLogger(), "cli.fatal", error, { argvCount: process.argv.length - 2 });
	try {
		recordCrash({ kind: "fatal_error", error, cwd: process.cwd() });
	} catch {
		// Pino already has the fatal error if the crash log cannot be written.
	}
	console.error(error instanceof Error ? error.stack || error.message : String(error));
	process.exit(1);
});
