import { describe, expect, it } from "vitest";
import {
	formatSerialWifiScan,
	formatSerialWifiStatus,
	parseSerialWifiConnectCommand,
} from "../src/core/serial-wifi.ts";

describe("parseSerialWifiConnectCommand", () => {
	it("parses quoted SSIDs and passwords", () => {
		expect(parseSerialWifiConnectCommand('/connect "office wifi" "secret pass"')).toEqual({
			kind: "connect",
			ssid: "office wifi",
			password: "secret pass",
		});
	});

	it("parses unquoted values", () => {
		expect(parseSerialWifiConnectCommand("/connect office secret")).toEqual({
			kind: "connect",
			ssid: "office",
			password: "secret",
		});
	});

	it("rejects missing arguments", () => {
		expect(parseSerialWifiConnectCommand("/connect office")).toEqual({
			kind: "error",
			message: 'Use /connect "<ssid>" "<password>". Quote values that contain spaces.',
		});
	});
});

describe("Wi-Fi response formatting", () => {
	it("shows connection details without credentials", () => {
		const status = formatSerialWifiStatus({
			configured: true,
			connected: true,
			status: "connected",
			ssid: "office",
			ip: "192.168.1.20",
			rssi: -42,
			channel: 6,
		});

		expect(status).toContain("SSID: office");
		expect(status).toContain("IP: 192.168.1.20");
		expect(status).not.toContain("password");
	});

	it("lists nearby networks and marks hidden SSIDs", () => {
		const scan = formatSerialWifiScan({
			networks: [
				{ ssid: "office", rssi: -42, channel: 6, secure: true },
				{ ssid: "", rssi: -70, channel: 11, secure: false },
			],
			truncated: false,
		});

		expect(scan).toContain("office (secured, -42 dBm, ch 6)");
		expect(scan).toContain("<hidden> (open, -70 dBm, ch 11)");
	});

	it("reports scan failures instead of showing an empty list", () => {
		expect(formatSerialWifiScan({ networks: [], truncated: false, error: "Wi-Fi scan failed" })).toBe(
			"Wi-Fi scan failed",
		);
	});
});
