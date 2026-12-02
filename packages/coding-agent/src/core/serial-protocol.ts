// Binary SLIP framing shared by the Pi serial HTTP transport and its Python peer.
import { Buffer } from "node:buffer";

export const SERIAL_PROTOCOL_VERSION = 2;
const SLIP_END = 0xc0;
const SLIP_ESC = 0xdb;
const SLIP_ESC_END = 0xdc;
const SLIP_ESC_ESC = 0xdd;
const HEADER_BYTES = 8;
const CRC_BYTES = 2;

export const SerialFrameKind = {
	RequestHead: 1,
	RequestData: 2,
	RequestEnd: 3,
	ResponseHead: 4,
	ResponseData: 5,
	ResponseEnd: 6,
	Error: 7,
	RequestAck: 8,
} as const;

export type SerialFrameKind = (typeof SerialFrameKind)[keyof typeof SerialFrameKind];

export interface SerialFrame {
	kind: SerialFrameKind;
	requestId: number;
	sequence: number;
	data: Uint8Array;
}

export type SerialFrameDecodeError =
	| { reason: "invalid_escape"; byte: number; frameBytes: number }
	| { reason: "short_frame"; frameBytes: number; minimumBytes: number }
	| { reason: "protocol_version_mismatch"; frameBytes: number; version: number }
	| {
			reason: "checksum_mismatch";
			frameBytes: number;
			frameKind: number;
			requestId: number;
			sequence: number;
			expectedCrc: number;
			actualCrc: number;
	  }
	| {
			reason: "unknown_frame_kind";
			frameBytes: number;
			frameKind: number;
			requestId: number;
			sequence: number;
	  };

/** Encodes one frame with SLIP delimiters and a CRC16-CCITT checksum. */
export function encodeSerialFrame(frame: SerialFrame): Buffer {
	const payload = Buffer.alloc(HEADER_BYTES + frame.data.length + CRC_BYTES);
	payload[0] = SERIAL_PROTOCOL_VERSION;
	payload[1] = frame.kind;
	payload.writeUInt16BE(frame.requestId, 2);
	payload.writeUInt32BE(frame.sequence, 4);
	Buffer.from(frame.data).copy(payload, HEADER_BYTES);
	payload.writeUInt16BE(crc16(payload.subarray(0, payload.length - CRC_BYTES)), payload.length - CRC_BYTES);

	const encoded = Buffer.allocUnsafe(payload.length * 2 + 2);
	let offset = 1;
	for (const byte of payload) {
		if (byte === SLIP_END) {
			encoded[offset++] = SLIP_ESC;
			encoded[offset++] = SLIP_ESC_END;
		} else if (byte === SLIP_ESC) {
			encoded[offset++] = SLIP_ESC;
			encoded[offset++] = SLIP_ESC_ESC;
		} else {
			encoded[offset++] = byte;
		}
	}
	encoded[0] = SLIP_END;
	encoded[offset++] = SLIP_END;
	return encoded.subarray(0, offset);
}

/** Decodes SLIP frames incrementally from arbitrary serial read chunks. */
export class SerialFrameDecoder {
	private frame: number[] = [];
	private inFrame = false;
	private escaped = false;
	private readonly onError: ((error: SerialFrameDecodeError) => void) | undefined;

	constructor(options: { onError?: (error: SerialFrameDecodeError) => void } = {}) {
		this.onError = options.onError;
	}

	push(chunk: Uint8Array): SerialFrame[] {
		const frames: SerialFrame[] = [];
		for (const byte of chunk) {
			if (this.escaped) {
				this.escaped = false;
				if (byte === SLIP_ESC_END) {
					this.frame.push(SLIP_END);
				} else if (byte === SLIP_ESC_ESC) {
					this.frame.push(SLIP_ESC);
				} else {
					this.onError?.({ reason: "invalid_escape", byte, frameBytes: this.frame.length + 1 });
					this.resetFrame();
				}
				continue;
			}
			if (byte === SLIP_END) {
				if (this.frame.length > 0) {
					const result = decodePayload(this.frame);
					if (result.kind === "frame") frames.push(result.frame);
					else this.onError?.(result.error);
				}
				this.frame = [];
				this.inFrame = true;
				continue;
			}
			if (!this.inFrame) continue;
			if (byte === SLIP_ESC) {
				this.escaped = true;
			} else {
				this.frame.push(byte);
			}
		}
		return frames;
	}

	private resetFrame(): void {
		this.frame = [];
		this.inFrame = true;
	}
}

type DecodeResult = { kind: "frame"; frame: SerialFrame } | { kind: "error"; error: SerialFrameDecodeError };

function decodePayload(payload: readonly number[]): DecodeResult {
	if (payload.length < HEADER_BYTES + CRC_BYTES) {
		return {
			kind: "error",
			error: { reason: "short_frame", frameBytes: payload.length, minimumBytes: HEADER_BYTES + CRC_BYTES },
		};
	}
	const requestId = (payload[2] << 8) | payload[3];
	const sequence = ((payload[4] << 24) | (payload[5] << 16) | (payload[6] << 8) | payload[7]) >>> 0;
	if (payload[0] !== SERIAL_PROTOCOL_VERSION) {
		return {
			kind: "error",
			error: { reason: "protocol_version_mismatch", frameBytes: payload.length, version: payload[0] },
		};
	}
	const expectedCrc = (payload[payload.length - 2] << 8) | payload[payload.length - 1];
	const actualCrc = crc16(Uint8Array.from(payload.slice(0, -CRC_BYTES)));
	if (actualCrc !== expectedCrc) {
		return {
			kind: "error",
			error: {
				reason: "checksum_mismatch",
				frameBytes: payload.length,
				frameKind: payload[1],
				requestId,
				sequence,
				expectedCrc,
				actualCrc,
			},
		};
	}
	const kind = payload[1];
	if (!isSerialFrameKind(kind)) {
		return {
			kind: "error",
			error: {
				reason: "unknown_frame_kind",
				frameBytes: payload.length,
				frameKind: kind,
				requestId,
				sequence,
			},
		};
	}
	return {
		kind: "frame",
		frame: {
			kind,
			requestId,
			sequence,
			data: Uint8Array.from(payload.slice(HEADER_BYTES, -CRC_BYTES)),
		},
	};
}

function isSerialFrameKind(value: number): value is SerialFrameKind {
	return value >= SerialFrameKind.RequestHead && value <= SerialFrameKind.RequestAck;
}

function crc16(data: Uint8Array): number {
	let crc = 0xffff;
	for (const byte of data) {
		crc ^= byte << 8;
		for (let bit = 0; bit < 8; bit++) {
			crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
		}
	}
	return crc;
}
