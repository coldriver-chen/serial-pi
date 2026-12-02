import { describe, expect, it } from "vitest";
import {
	encodeSerialFrame,
	SERIAL_PROTOCOL_VERSION,
	type SerialFrame,
	SerialFrameDecoder,
	SerialFrameKind,
} from "../src/core/serial-protocol.ts";

describe("serial protocol", () => {
	it("round-trips escaped frame data split across serial reads", () => {
		const frame: SerialFrame = {
			kind: SerialFrameKind.RequestData,
			requestId: 0x1234,
			sequence: 0x89abcdef,
			data: Uint8Array.from([0, 0xc0, 0xdb, 0xdc, 0xdd, 255]),
		};
		const encoded = encodeSerialFrame(frame);
		const decoder = new SerialFrameDecoder();

		expect(decoder.push(encoded.subarray(0, 3))).toEqual([]);
		expect(decoder.push(encoded.subarray(3, 7))).toEqual([]);
		expect(decoder.push(encoded.subarray(7))).toEqual([frame]);
	});

	it("returns every complete frame from one serial read", () => {
		const frames: SerialFrame[] = [
			{
				kind: SerialFrameKind.ResponseHead,
				requestId: 1,
				sequence: 0,
				data: new Uint8Array(Buffer.from("{}")),
			},
			{
				kind: SerialFrameKind.ResponseEnd,
				requestId: 1,
				sequence: 0,
				data: new Uint8Array(),
			},
		];
		const encoded = Buffer.concat(frames.map(encodeSerialFrame));
		expect(new SerialFrameDecoder().push(encoded)).toEqual(frames);
	});

	it("round-trips version 2 request acknowledgements", () => {
		const frame: SerialFrame = {
			kind: SerialFrameKind.RequestAck,
			requestId: 42,
			sequence: 7,
			data: new Uint8Array(),
		};
		const encoded = encodeSerialFrame(frame);

		expect(SERIAL_PROTOCOL_VERSION).toBe(2);
		expect(new SerialFrameDecoder().push(encoded)).toEqual([frame]);
	});

	it("drops frames with a bad checksum", () => {
		const encoded = encodeSerialFrame({
			kind: SerialFrameKind.Error,
			requestId: 7,
			sequence: 3,
			data: new Uint8Array(),
		});
		encoded[2] ^= 1;
		expect(new SerialFrameDecoder().push(encoded)).toEqual([]);
	});

	it("reports why a corrupt frame was dropped", () => {
		const errors: unknown[] = [];
		const encoded = encodeSerialFrame({
			kind: SerialFrameKind.ResponseData,
			requestId: 9,
			sequence: 4,
			data: Uint8Array.from([1, 2, 3]),
		});
		encoded[9] ^= 1;

		expect(new SerialFrameDecoder({ onError: (error) => errors.push(error) }).push(encoded)).toEqual([]);
		expect(errors).toEqual([
			expect.objectContaining({
				reason: "checksum_mismatch",
				frameKind: SerialFrameKind.ResponseData,
				requestId: 9,
				sequence: 4,
			}),
		]);
	});
});
