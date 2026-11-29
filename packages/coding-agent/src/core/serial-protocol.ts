// Binary SLIP framing shared by the Pi serial HTTP transport and its Python peer.
import { Buffer } from "node:buffer";

export const SERIAL_PROTOCOL_VERSION = 1;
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
} as const;

export type SerialFrameKind = (typeof SerialFrameKind)[keyof typeof SerialFrameKind];

export interface SerialFrame {
	kind: SerialFrameKind;
	requestId: number;
	sequence: number;
	data: Uint8Array;
}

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
					this.resetFrame();
				}
				continue;
			}
			if (byte === SLIP_END) {
				if (this.frame.length > 0) {
					const frame = decodePayload(this.frame);
					if (frame) frames.push(frame);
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

function decodePayload(payload: readonly number[]): SerialFrame | undefined {
	if (payload.length < HEADER_BYTES + CRC_BYTES || payload[0] !== SERIAL_PROTOCOL_VERSION) return undefined;
	const expectedCrc = (payload[payload.length - 2] << 8) | payload[payload.length - 1];
	if (crc16(Uint8Array.from(payload.slice(0, -CRC_BYTES))) !== expectedCrc) return undefined;

	const kind = payload[1];
	if (!isSerialFrameKind(kind)) return undefined;
	return {
		kind,
		requestId: (payload[2] << 8) | payload[3],
		sequence: ((payload[4] << 24) | (payload[5] << 16) | (payload[6] << 8) | payload[7]) >>> 0,
		data: Uint8Array.from(payload.slice(HEADER_BYTES, -CRC_BYTES)),
	};
}

function isSerialFrameKind(value: number): value is SerialFrameKind {
	return value >= SerialFrameKind.RequestHead && value <= SerialFrameKind.Error;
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
