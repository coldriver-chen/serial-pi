import { format } from "node:util";
import { APP_NAME } from "../config.ts";
import { configureHttpDispatcher } from "../core/http-dispatcher.ts";
import { errorDetails, getLogger, logFatal } from "../core/logging.ts";

export function setupCli(): void {
	process.title = APP_NAME;
	process.env.PI_CODING_AGENT = "true";
	process.env.AI_AGENT = "pi";
	const logger = getLogger();
	process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
		logger.warn({ event: "process.warning", warning: errorDetails(warning), args }, "Process warning");
	}) as typeof process.emitWarning;
	const originalConsoleError = console.error.bind(console);
	const originalConsoleWarn = console.warn.bind(console);
	console.error = (...args: unknown[]) => {
		logger.error({ event: "cli.console_error", message: format(...args) }, "CLI wrote to stderr");
		originalConsoleError(...args);
	};
	console.warn = (...args: unknown[]) => {
		logger.warn({ event: "cli.console_warning", message: format(...args) }, "CLI warning");
		originalConsoleWarn(...args);
	};
	logger.info(
		{
			event: "cli.setup",
			platform: process.platform,
			arch: process.arch,
			node: process.versions.node,
			bun: process.versions.bun,
		},
		"CLI logging initialized",
	);
	process.on("uncaughtExceptionMonitor", (error, origin) => {
		logFatal(getLogger(), "cli.uncaught_exception", error, { origin });
	});

	// Configure undici before provider SDKs issue requests. Settings are applied
	// once SettingsManager has loaded global/project configuration.
	configureHttpDispatcher();
}
