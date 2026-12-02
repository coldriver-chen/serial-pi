// Serial WiFi control commands handled by the ESP32 peer.

import { getLogger, logError } from "./logging.ts";
import { isSerialHttpFetchInstalled } from "./serial-http.ts";

export interface SerialWifiStatus {
	configured: boolean;
	connected: boolean;
	status: string;
	ssid?: string;
	ip?: string;
	rssi?: number;
	channel?: number;
}

export interface SerialWifiNetwork {
	ssid: string;
	rssi: number;
	channel: number;
	secure: boolean;
}

export interface SerialWifiScanResult {
	networks: SerialWifiNetwork[];
	truncated: boolean;
	error?: string;
}

export type ParsedSerialWifiConnectCommand =
	| { kind: "connect"; ssid: string; password: string }
	| { kind: "error"; message: string };

/** Parses `/connect <ssid> <password>` with optional quoting for spaces. */
export function parseSerialWifiConnectCommand(text: string): ParsedSerialWifiConnectCommand {
	const tokensResult = tokenizeCommand(text);
	if (tokensResult.kind === "error") return tokensResult;

	const tokens = tokensResult.tokens;
	if (tokens[0] !== "/connect") {
		return { kind: "error", message: 'Use /connect "<ssid>" "<password>".' };
	}
	if (tokens.length !== 3) {
		return { kind: "error", message: 'Use /connect "<ssid>" "<password>". Quote values that contain spaces.' };
	}
	if (tokens[1].length === 0) {
		return { kind: "error", message: "Wi-Fi SSID cannot be empty." };
	}
	return { kind: "connect", ssid: tokens[1], password: tokens[2] };
}

/** Reads the Wi-Fi connection state from the serial peer. */
export async function getSerialWifiStatus(): Promise<SerialWifiStatus> {
	try {
		const value = await requestSerialWifi("status");
		let status: SerialWifiStatus;
		try {
			status = parseSerialWifiStatus(value);
		} catch (error) {
			logError(getLogger(), "serial.wifi_status_invalid", error, { value });
			throw error;
		}
		getLogger().info(
			{
				event: "serial.wifi_status",
				configured: status.configured,
				connected: status.connected,
				status: status.status,
				ssid: status.ssid,
				ip: status.ip,
				rssi: status.rssi,
				channel: status.channel,
			},
			"Serial WiFi status received",
		);
		return status;
	} catch (error) {
		logError(getLogger(), "serial.wifi_status_failed", error);
		throw error;
	}
}

/** Scans for nearby Wi-Fi networks through the serial peer. */
export async function scanSerialWifiNetworks(): Promise<SerialWifiScanResult> {
	try {
		const value = await requestSerialWifi("scan");
		let result: SerialWifiScanResult;
		try {
			result = parseSerialWifiScan(value);
		} catch (error) {
			logError(getLogger(), "serial.wifi_scan_invalid", error, { value });
			throw error;
		}
		getLogger().info(
			{ event: "serial.wifi_scan", networks: result.networks.length, truncated: result.truncated },
			"Serial WiFi scan completed",
		);
		return result;
	} catch (error) {
		logError(getLogger(), "serial.wifi_scan_failed", error);
		throw error;
	}
}

/** Saves credentials on the serial peer and waits for its Wi-Fi connection attempt. */
export async function connectSerialWifi(ssid: string, password: string): Promise<SerialWifiStatus> {
	const body = JSON.stringify({ ssid, password });
	const startedAt = Date.now();
	try {
		const value = await requestSerialWifi("connect", { method: "POST", body });
		let status: SerialWifiStatus;
		try {
			status = parseSerialWifiStatus(value);
		} catch (error) {
			logError(getLogger(), "serial.wifi_connect_invalid", error, { ssid, value });
			throw error;
		}
		getLogger().info(
			{
				event: "serial.wifi_connect",
				ssid,
				configured: status.configured,
				connected: status.connected,
				status: status.status,
				ip: status.ip,
				durationMs: Date.now() - startedAt,
			},
			"Serial WiFi connection finished",
		);
		return status;
	} catch (error) {
		logError(getLogger(), "serial.wifi_connect_failed", error, {
			ssid,
			durationMs: Date.now() - startedAt,
		});
		throw error;
	}
}

/** Formats a Wi-Fi status response for display in the chat. */
export function formatSerialWifiStatus(status: SerialWifiStatus): string {
	if (!status.configured) {
		return 'Wi-Fi is not configured. Use /connect "<ssid>" "<password>".';
	}

	const lines = [`Wi-Fi: ${status.status}`];
	if (status.ssid) lines.push(`SSID: ${status.ssid}`);
	if (status.connected) {
		if (status.ip) lines.push(`IP: ${status.ip}`);
		if (status.rssi !== undefined) lines.push(`Signal: ${status.rssi} dBm`);
		if (status.channel !== undefined) lines.push(`Channel: ${status.channel}`);
	}
	return lines.join("\n");
}

/** Formats a Wi-Fi scan response for display in the chat. */
export function formatSerialWifiScan(result: SerialWifiScanResult): string {
	if (result.error) {
		return result.error;
	}
	if (result.networks.length === 0) {
		return "No Wi-Fi networks found.";
	}

	const lines = ["Wi-Fi networks:"];
	for (const network of result.networks) {
		const security = network.secure ? "secured" : "open";
		const ssid = network.ssid.length > 0 ? network.ssid : "<hidden>";
		lines.push(`  ${ssid} (${security}, ${network.rssi} dBm, ch ${network.channel})`);
	}
	if (result.truncated) {
		lines.push("  Showing the first 64 networks.");
	}
	return lines.join("\n");
}

async function requestSerialWifi(command: string, init?: RequestInit): Promise<unknown> {
	if (!isSerialHttpFetchInstalled()) {
		const error = new Error("Serial transport is not configured. Set PI_SERIAL_PORT.");
		logError(getLogger(), "serial.wifi_unavailable", error, { command });
		throw error;
	}

	const startedAt = Date.now();
	const url = `pi-serial://wifi/${command}`;
	getLogger().info(
		{ event: "serial.wifi_request", command, method: init?.method ?? "GET", url },
		"Sending serial WiFi command",
	);
	try {
		const response = await fetch(url, {
			...init,
			headers: { "Content-Type": "application/json" },
		});
		const text = await response.text();
		if (!response.ok) {
			const error = new Error(`Serial WiFi peer returned HTTP ${response.status}: ${text}`);
			logError(getLogger(), "serial.wifi_http_error", error, {
				command,
				status: response.status,
				statusText: response.statusText,
				responseText: text,
				durationMs: Date.now() - startedAt,
			});
			throw error;
		}

		try {
			const value = JSON.parse(text) as unknown;
			getLogger().debug(
				{
					event: "serial.wifi_response",
					command,
					status: response.status,
					durationMs: Date.now() - startedAt,
					value,
				},
				"Serial WiFi command completed",
			);
			return value;
		} catch (error) {
			const failure = new Error("Serial WiFi peer returned invalid JSON.", { cause: error });
			logError(getLogger(), "serial.wifi_invalid_json", failure, {
				command,
				status: response.status,
				responseText: text,
			});
			throw failure;
		}
	} catch (error) {
		logError(getLogger(), "serial.wifi_request_failed", error, {
			command,
			url,
			durationMs: Date.now() - startedAt,
		});
		throw error;
	}
}

function parseSerialWifiStatus(value: unknown): SerialWifiStatus {
	if (!isRecord(value)) throw new Error("Serial WiFi peer returned invalid status.");
	if (
		typeof value.configured !== "boolean" ||
		typeof value.connected !== "boolean" ||
		typeof value.status !== "string"
	) {
		throw new Error("Serial WiFi peer returned invalid status.");
	}
	if (value.ssid !== undefined && typeof value.ssid !== "string") {
		throw new Error("Serial WiFi peer returned invalid status.");
	}
	if (value.ip !== undefined && typeof value.ip !== "string") {
		throw new Error("Serial WiFi peer returned invalid status.");
	}
	if (value.rssi !== undefined && (typeof value.rssi !== "number" || !Number.isInteger(value.rssi))) {
		throw new Error("Serial WiFi peer returned invalid status.");
	}
	if (value.channel !== undefined && (typeof value.channel !== "number" || !Number.isInteger(value.channel))) {
		throw new Error("Serial WiFi peer returned invalid status.");
	}
	return {
		configured: value.configured,
		connected: value.connected,
		status: value.status,
		...(value.ssid !== undefined && { ssid: value.ssid }),
		...(value.ip !== undefined && { ip: value.ip }),
		...(value.rssi !== undefined && { rssi: value.rssi }),
		...(value.channel !== undefined && { channel: value.channel }),
	};
}

function parseSerialWifiScan(value: unknown): SerialWifiScanResult {
	if (!isRecord(value) || !Array.isArray(value.networks) || typeof value.truncated !== "boolean") {
		throw new Error("Serial WiFi peer returned an invalid scan.");
	}
	if (value.error !== undefined && typeof value.error !== "string") {
		throw new Error("Serial WiFi peer returned an invalid scan.");
	}

	const networks = value.networks.map((network) => {
		if (
			!isRecord(network) ||
			typeof network.ssid !== "string" ||
			typeof network.rssi !== "number" ||
			!Number.isInteger(network.rssi) ||
			typeof network.channel !== "number" ||
			!Number.isInteger(network.channel) ||
			typeof network.secure !== "boolean"
		) {
			throw new Error("Serial WiFi peer returned an invalid scan.");
		}
		return {
			ssid: network.ssid,
			rssi: network.rssi,
			channel: network.channel,
			secure: network.secure,
		};
	});
	return { networks, truncated: value.truncated, ...(value.error !== undefined && { error: value.error }) };
}

function tokenizeCommand(text: string): { kind: "tokens"; tokens: string[] } | { kind: "error"; message: string } {
	const tokens: string[] = [];
	let token = "";
	let tokenStarted = false;
	let quote: '"' | "'" | undefined;

	for (let index = 0; index < text.length; index++) {
		const character = text[index];
		if (quote !== undefined) {
			if (character === quote) {
				quote = undefined;
			} else if (character === "\\" && quote === '"' && index + 1 < text.length) {
				token += text[++index];
			} else {
				token += character;
			}
			continue;
		}
		if (character === '"' || character === "'") {
			quote = character;
			tokenStarted = true;
		} else if (character === " " || character === "\t") {
			if (tokenStarted) {
				tokens.push(token);
				token = "";
				tokenStarted = false;
			}
		} else {
			token += character;
			tokenStarted = true;
		}
	}

	if (quote !== undefined) {
		return { kind: "error", message: "Unclosed quote in /connect command." };
	}
	if (tokenStarted) tokens.push(token);
	return { kind: "tokens", tokens };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
