#!/usr/bin/env node
// Sends one acknowledged framed request to a serial port and streams the peer response to stdout.
import { readFileSync } from "node:fs";
import { SerialPort } from "serialport";

const path = process.argv[2];
const baudRate = Number(process.argv[3]);
if (!path || !Number.isSafeInteger(baudRate) || baudRate <= 0) {
	process.stderr.write("serial helper requires a port and baud rate\n");
	process.exit(2);
}

const SLIP_END = 0xc0;
const SLIP_ESC = 0xdb;
const SLIP_ESC_END = 0xdc;
const SLIP_ESC_ESC = 0xdd;
const REQUEST_ACK = 8;
const RESPONSE_DATA = 5;
const RESPONSE_END = 6;
const ERROR = 7;
const PROTOCOL_VERSION = 2;
const HEADER_BYTES = 8;
const CRC_BYTES = 2;
const CHUNK_BYTES = 64 * 1024;

class FrameDecoder {
	constructor(source) {
		this.source = source;
		this.frame = [];
		this.inFrame = false;
		this.escaped = false;
	}

	push(chunk) {
		const frames = [];
		for (const byte of chunk) {
			if (this.escaped) {
				this.escaped = false;
				if (byte === SLIP_ESC_END) this.frame.push(SLIP_END);
				else if (byte === SLIP_ESC_ESC) this.frame.push(SLIP_ESC);
				else {
					diagnostic("frame_dropped", { source: this.source, reason: "invalid_escape", frameBytes: this.frame.length });
					this.frame = [];
				}
				continue;
			}
			if (byte === SLIP_END) {
				if (
					this.frame.length >= HEADER_BYTES + CRC_BYTES &&
					this.frame[0] === PROTOCOL_VERSION &&
					crc16(this.frame.slice(0, -2)) === ((this.frame.at(-2) << 8) | this.frame.at(-1))
				) {
					const kind = this.frame[1];
					if (kind >= 1 && kind <= REQUEST_ACK) {
						frames.push({
							kind,
							requestId: (this.frame[2] << 8) | this.frame[3],
							sequence:
								((this.frame[4] << 24) |
									(this.frame[5] << 16) |
									(this.frame[6] << 8) |
									this.frame[7]) >>>
								0,
							data: Buffer.from(this.frame.slice(8, -2)),
						});
					} else {
						diagnostic("frame_dropped", { source: this.source, reason: "unknown_frame_kind", frameKind: kind });
					}
				} else if (this.frame.length > 0) {
					diagnostic("frame_dropped", {
						source: this.source,
						reason: this.frame.length < HEADER_BYTES + CRC_BYTES ? "short_frame" :
							this.frame[0] !== PROTOCOL_VERSION ? "protocol_version_mismatch" : "checksum_mismatch",
						frameBytes: this.frame.length,
						version: this.frame[0],
						expectedVersion: PROTOCOL_VERSION,
					});
				}
				this.frame = [];
				this.inFrame = true;
			} else if (this.inFrame) {
				if (byte === SLIP_ESC) this.escaped = true;
				else this.frame.push(byte);
			}
		}
		return frames;
	}
}

function encodeFrame(frame) {
	const payload = Buffer.alloc(8 + frame.data.length + 2);
	payload[0] = PROTOCOL_VERSION;
	payload[1] = frame.kind;
	payload.writeUInt16BE(frame.requestId, 2);
	payload.writeUInt32BE(frame.sequence, 4);
	frame.data.copy(payload, 8);
	payload.writeUInt16BE(crc16(payload.subarray(0, payload.length - 2)), payload.length - 2);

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

function crc16(data) {
	let crc = 0xffff;
	for (const byte of data) {
		crc ^= byte << 8;
		for (let bit = 0; bit < 8; bit++) {
			crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
		}
	}
	return crc;
}

function diagnostic(event, fields = {}) {
	process.stderr.write(`PI_SERIAL_DIAGNOSTIC ${JSON.stringify({ event: `serial.helper.${event}`, time: new Date().toISOString(), ...fields })}\n`);
}

const requestFrames = new FrameDecoder("stdin").push(readFileSync(0));
const responseFrames = new FrameDecoder("serial");
const pendingFrames = [];
const port = new SerialPort({ path, baudRate, autoOpen: false, highWaterMark: CHUNK_BYTES });
let closing = false;
let stdoutTail = Promise.resolve();
let phase = "opening_port";
let phaseStartedAt = Date.now();
let currentRequestId;
let currentSequence;
let receivedBytes = 0;
let receivedFrames = 0;
let lastReadAt;
const progressTimer = setInterval(() => {
	diagnostic("progress", {
		phase, requestId: currentRequestId, sequence: currentSequence,
		phaseDurationMs: Date.now() - phaseStartedAt,
		receivedBytes, receivedFrames, bufferedBytes: responseFrames.frame.length,
		pendingFrames: pendingFrames.length,
		readIdleMs: lastReadAt === undefined ? undefined : Date.now() - lastReadAt,
	});
}, 10000);
progressTimer.unref();
diagnostic("opening", { path, baudRate, protocolVersion: PROTOCOL_VERSION, requestFrames: requestFrames.length });

function fail(error, phase) {
	const detail =
		error instanceof Error
			? {
					name: error.name,
					message: error.message,
					stack: error.stack,
					code: error.code,
					errno: error.errno,
					syscall: error.syscall,
					path: error.path,
					phase,
					port: path,
					baudRate,
				}
			: { message: String(error), phase, port: path, baudRate };
	process.stderr.write(`PI_SERIAL_ERROR ${JSON.stringify(detail)}\n`);
	void close(1);
}

function close(exitCode) {
	if (closing) return;
	closing = true;
	clearInterval(progressTimer);
	diagnostic("closing", { exitCode, phase, requestId: currentRequestId, sequence: currentSequence, receivedBytes, receivedFrames });
	port.close(() => process.exit(exitCode));
}

function writeStdout(chunk) {
	const write = stdoutTail.then(
		() =>
			new Promise((resolve) => {
				if (process.stdout.write(chunk)) resolve();
				else process.stdout.once("drain", resolve);
			}),
	);
	stdoutTail = write;
	return write;
}

async function writeSerial(chunk) {
	await new Promise((resolve, reject) => {
		port.write(chunk, (error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}

async function readNextFrame() {
	while (!closing) {
		if (pendingFrames.length > 0) return pendingFrames.shift();
		const buffer = Buffer.alloc(CHUNK_BYTES);
		const { bytesRead } = await port.port.read(buffer, 0, buffer.length);
		receivedBytes += bytesRead;
		if (bytesRead > 0) lastReadAt = Date.now();
		const frames = responseFrames.push(buffer.subarray(0, bytesRead));
		receivedFrames += frames.length;
		pendingFrames.push(...frames);
	}
	throw new Error("serial helper closed");
}

async function waitForAck(requestId, sequence) {
	while (true) {
		const frame = await readNextFrame();
		if (frame.requestId !== requestId) {
			diagnostic("frame_unmatched", { requestId: frame.requestId, expectedRequestId: requestId, frameKind: frame.kind, sequence: frame.sequence });
			continue;
		}
		if (frame.kind === ERROR) {
			throw new Error(frame.data.toString("utf8") || `Serial peer rejected request ${requestId}`);
		}
		if (frame.kind !== REQUEST_ACK) {
			throw new Error(`Serial peer sent frame ${frame.kind} before acknowledging request ${requestId}`);
		}
		if (frame.sequence !== sequence) {
			throw new Error(`Serial peer acknowledged sequence ${frame.sequence}, expected ${sequence}`);
		}
		diagnostic("ack_received", { requestId, sequence, durationMs: Date.now() - phaseStartedAt });
		return;
	}
}

async function readResponse() {
	while (!closing) {
		const frame = await readNextFrame();
		if (frame.kind === REQUEST_ACK) continue;
		if (frame.kind !== RESPONSE_DATA) diagnostic("response_frame", { requestId: frame.requestId, frameKind: frame.kind, sequence: frame.sequence, dataBytes: frame.data.length });
		phase = "forwarding_response";
		phaseStartedAt = Date.now();
		await writeStdout(encodeFrame(frame));
		phase = "waiting_response";
		phaseStartedAt = Date.now();
		const finished = frame.kind === RESPONSE_END || frame.kind === ERROR;
		if (finished) {
			close(0);
			return;
		}
	}
}

port.on("error", (error) => fail(error, "serial_port"));
port.open((error) => {
	if (error) {
		fail(error, "serial_port_open");
		return;
	}
	process.stderr.write("PI_SERIAL_READY\n");
	diagnostic("opened", { path, durationMs: Date.now() - phaseStartedAt });
	void (async () => {
		for (const frame of requestFrames) {
			currentRequestId = frame.requestId;
			currentSequence = frame.sequence;
			phase = "writing_request";
			phaseStartedAt = Date.now();
			diagnostic("frame_write_started", { requestId: frame.requestId, sequence: frame.sequence, frameKind: frame.kind, dataBytes: frame.data.length });
			await writeSerial(encodeFrame(frame));
			phase = "waiting_ack";
			phaseStartedAt = Date.now();
			diagnostic("waiting_ack", { requestId: frame.requestId, sequence: frame.sequence });
			await waitForAck(frame.requestId, frame.sequence);
		}
		phase = "waiting_response";
		phaseStartedAt = Date.now();
		diagnostic("request_sent", { requestId: currentRequestId, requestFrames: requestFrames.length });
		await readResponse();
	})().catch((requestError) => fail(requestError, "serial_protocol"));
});
