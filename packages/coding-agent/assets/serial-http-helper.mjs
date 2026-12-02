#!/usr/bin/env node
// Sends one framed request to a serial port and streams the peer response to stdout.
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
const RESPONSE_END = 6;
const ERROR = 7;
const CHUNK_BYTES = 64 * 1024;

class FrameKinds {
	constructor() {
		this.frame = [];
		this.inFrame = false;
		this.escaped = false;
	}

	push(chunk) {
		const kinds = [];
		for (const byte of chunk) {
			if (this.escaped) {
				this.escaped = false;
				if (byte === SLIP_ESC_END) this.frame.push(SLIP_END);
				else if (byte === SLIP_ESC_ESC) this.frame.push(SLIP_ESC);
				else this.frame = [];
				continue;
			}
			if (byte === SLIP_END) {
				if (
					this.frame.length >= 12 &&
					this.frame[0] === 1 &&
					crc16(this.frame.slice(0, -2)) === ((this.frame.at(-2) << 8) | this.frame.at(-1))
				) {
					kinds.push(this.frame[1]);
				}
				this.frame = [];
				this.inFrame = true;
			} else if (this.inFrame) {
				if (byte === SLIP_ESC) this.escaped = true;
				else this.frame.push(byte);
			}
		}
		return kinds;
	}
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

const request = readFileSync(0);
const responseFrames = new FrameKinds();
const port = new SerialPort({ path, baudRate, autoOpen: false, highWaterMark: CHUNK_BYTES });
let closing = false;
let stdoutTail = Promise.resolve();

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

async function readResponse() {
	while (!closing) {
		const buffer = Buffer.alloc(CHUNK_BYTES);
		const { bytesRead } = await port.port.read(buffer, 0, buffer.length);
		const chunk = buffer.subarray(0, bytesRead);
		const kinds = responseFrames.push(chunk);
		const finished = kinds.includes(RESPONSE_END) || kinds.includes(ERROR);
		await writeStdout(chunk);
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
	port.write(request, (writeError) => {
		if (writeError) {
			fail(writeError, "serial_write");
			return;
		}
		void readResponse().catch((readError) => fail(readError, "serial_read"));
	});
});
