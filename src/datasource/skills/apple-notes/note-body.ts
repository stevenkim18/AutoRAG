import { gunzipSync } from "node:zlib";

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_LENGTH_DELIMITED = 2;
const WIRE_FIXED32 = 5;
const DOCUMENT_FIELD = 2;
const NOTE_FIELD = 3;
const NOTE_TEXT_FIELD = 2;
const ATTACHMENT_PLACEHOLDER = /￼/gu;
const GZIP_MAGIC = [0x1f, 0x8b] as const;

export type NoteBodyResult =
	| { readonly ok: true; readonly text: string }
	| { readonly ok: false; readonly reason: string };

class ProtobufReader {
	private offset = 0;
	private readonly bytes: Uint8Array;

	constructor(bytes: Uint8Array) {
		this.bytes = bytes;
	}

	get done(): boolean {
		return this.offset >= this.bytes.length;
	}

	varint(): number {
		let result = 0;
		let multiplier = 1;
		for (let index = 0; index < 10; index += 1) {
			const byte = this.bytes[this.offset];
			if (byte === undefined) throw new Error("truncated varint");
			this.offset += 1;
			result += (byte & 0x7f) * multiplier;
			if ((byte & 0x80) === 0) return result;
			multiplier *= 128;
		}
		throw new Error("varint longer than 10 bytes");
	}

	skip(length: number): void {
		if (this.offset + length > this.bytes.length) throw new Error("truncated field");
		this.offset += length;
	}

	bytesOf(length: number): Uint8Array {
		const start = this.offset;
		this.skip(length);
		return this.bytes.subarray(start, start + length);
	}
}

function lengthDelimitedField(message: Uint8Array, fieldNumber: number): Uint8Array | undefined {
	const reader = new ProtobufReader(message);
	while (!reader.done) {
		const key = reader.varint();
		const wireType = key % 8;
		const field = Math.floor(key / 8);
		if (wireType === WIRE_VARINT) reader.varint();
		else if (wireType === WIRE_FIXED64) reader.skip(8);
		else if (wireType === WIRE_FIXED32) reader.skip(4);
		else if (wireType === WIRE_LENGTH_DELIMITED) {
			const value = reader.bytesOf(reader.varint());
			if (field === fieldNumber) return value;
		} else throw new Error(`unsupported protobuf wire type ${wireType}`);
	}
	return undefined;
}

function isGzip(bytes: Uint8Array): boolean {
	return bytes[0] === GZIP_MAGIC[0] && bytes[1] === GZIP_MAGIC[1];
}

export function decodeNoteBody(data: Uint8Array): NoteBodyResult {
	try {
		const proto = isGzip(data) ? new Uint8Array(gunzipSync(data)) : data;
		const document = lengthDelimitedField(proto, DOCUMENT_FIELD);
		const note = document === undefined ? undefined : lengthDelimitedField(document, NOTE_FIELD);
		const text = note === undefined ? undefined : lengthDelimitedField(note, NOTE_TEXT_FIELD);
		if (text === undefined) return { ok: false, reason: "note body has no text field" };
		const decoded = new TextDecoder("utf-8", { fatal: true }).decode(text);
		return { ok: true, text: decoded.replace(ATTACHMENT_PLACEHOLDER, "").normalize("NFC") };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}
