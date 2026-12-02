import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
	encodeSerialFrame,
	type SerialFrame,
	SerialFrameDecoder,
	SerialFrameKind,
} from "../src/core/serial-protocol.ts";

describe("serial HTTP helper", () => {
	it.each([0, 1, 51922])("completes acknowledged requests with %i body bytes", async (bodyBytes) => {
		const requests: SerialFrame[] = [
			{ kind: SerialFrameKind.RequestHead, requestId: 1, sequence: 0, data: Buffer.from("{}") },
		];
		let sequence = 0;
		for (let offset = 0; offset < bodyBytes; offset += 8192) {
			requests.push({
				kind: SerialFrameKind.RequestData,
				requestId: 1,
				sequence: sequence++,
				data: Buffer.alloc(Math.min(8192, bodyBytes - offset), 0xc0),
			});
		}
		requests.push({ kind: SerialFrameKind.RequestEnd, requestId: 1, sequence, data: Buffer.alloc(0) });
		const responses: SerialFrame[] = [
			{ kind: SerialFrameKind.ResponseHead, requestId: 1, sequence: 0, data: Buffer.from("{}") },
			{ kind: SerialFrameKind.ResponseData, requestId: 1, sequence: 0, data: Buffer.from("x") },
			{ kind: SerialFrameKind.ResponseEnd, requestId: 1, sequence: 1, data: Buffer.alloc(0) },
		];
		const received: SerialFrame[] = [];
		const output: Buffer[] = [];
		const errors: string[] = [];
		const pending: Buffer[] = [];
		const decoder = new SerialFrameDecoder();
		let reportProgress = () => {};
		let timerCleared = false;
		let finish!: (code: number) => void;
		const exited = new Promise<number>((resolve) => {
			finish = resolve;
		});
		class MockSerialPort {
			port = {
				read: async (buffer: Buffer) => {
					reportProgress();
					const chunk = pending.shift();
					if (!chunk) throw new Error("Helper waited without sending the next request frame");
					chunk.copy(buffer);
					return { bytesRead: chunk.length };
				},
			};
			on() {}
			open(callback: () => void) {
				callback();
			}
			close(callback: () => void) {
				callback();
			}
			write(chunk: Buffer, callback: () => void) {
				expect(pending).toHaveLength(0);
				for (const frame of decoder.push(chunk)) {
					received.push(frame);
					const ack = encodeSerialFrame({ ...frame, kind: SerialFrameKind.RequestAck, data: Buffer.alloc(0) });
					if (received.length === 1) {
						const oldVersion = Buffer.from(ack);
						oldVersion[1] = 1;
						const corrupt = Buffer.from(ack);
						corrupt[3] ^= 1;
						pending.push(Buffer.concat([Buffer.from([0xc0, 2, 0xc0]), oldVersion, corrupt]));
					}
					// Split ACKs across reads; coalesce the last ACK with the response.
					pending.push(ack.subarray(0, 3));
					pending.push(
						Buffer.concat([
							ack.subarray(3),
							...(frame.kind === SerialFrameKind.RequestEnd ? responses.map(encodeSerialFrame) : []),
						]),
					);
				}
				callback();
			}
		}
		// Run the shipped helper with only its I/O imports replaced by an in-memory peer.
		const source = readFileSync(new URL("../assets/serial-http-helper.mjs", import.meta.url), "utf8").replace(
			/^import .*;\r?\n/gm,
			"",
		);
		runInNewContext(source, {
			Buffer,
			setInterval: (callback: () => void, delay: number) => {
				expect(delay).toBe(10000);
				reportProgress = callback;
				return { unref() {} };
			},
			clearInterval: () => {
				timerCleared = true;
			},
			SerialPort: MockSerialPort,
			readFileSync: () => Buffer.concat(requests.map(encodeSerialFrame)),
			process: {
				argv: ["node", "helper", "mock", "921600"],
				stderr: { write: (text: string) => errors.push(text) },
				stdout: {
					write: (chunk: Buffer) => {
						output.push(chunk);
						return true;
					},
				},
				exit: finish,
			},
		});
		expect(await exited, errors.join("")).toBe(0);
		expect(timerCleared).toBe(true);
		const diagnostics = errors.join("");
		for (const reason of ["short_frame", "protocol_version_mismatch", "checksum_mismatch"]) {
			expect(diagnostics).toContain(`"reason":"${reason}"`);
		}
		expect(diagnostics).toContain('"phase":"waiting_ack"');
		expect(diagnostics).toContain('"event":"serial.helper.request_sent"');
		expect(diagnostics).toContain('"event":"serial.helper.ack_received"');
		expect(received).toEqual(requests.map((frame) => ({ ...frame, data: new Uint8Array(frame.data) })));
		expect(new SerialFrameDecoder().push(Buffer.concat(output))).toEqual(
			responses.map((frame) => ({ ...frame, data: new Uint8Array(frame.data) })),
		);
	});
});
