import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { renameWithRetry } from "../../../mirror/atomic-write.ts";
import { removeUnexpected } from "../obsidian/staging.ts";
import { decodeNoteBody } from "./note-body.ts";
import type { AppleNote, NoteStoreListing } from "./note-store.ts";
import { appleNotesStagedPath } from "./paths.ts";

export interface AppleNotesStagingEntry {
	readonly id: string;
	readonly title: string;
	readonly folder: string;
	readonly modifiedAtMs: number;
	readonly createdAtMs?: number;
}

export interface AppleNotesStagingState {
	readonly version: 1;
	readonly entries: Readonly<Record<string, AppleNotesStagingEntry>>;
}

export interface AppleNotesStageResult {
	readonly staged: number;
	readonly written: number;
	readonly removed: number;
	readonly undecodable: readonly string[];
}

export interface AppleNotesBodySource {
	readNoteData(pk: number): Uint8Array | undefined;
}

export function loadAppleNotesStagingState(statePath: string): AppleNotesStagingState {
	try {
		const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			(parsed as { version?: unknown }).version === 1 &&
			typeof (parsed as { entries?: unknown }).entries === "object" &&
			(parsed as { entries?: unknown }).entries !== null
		) {
			return parsed as AppleNotesStagingState;
		}
	} catch {}
	return { version: 1, entries: {} };
}

function writeAtomically(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, content);
		renameWithRetry(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

export function folderAllowed(folderPath: readonly string[], folders: readonly string[] | undefined): boolean {
	if (folders === undefined || folders.length === 0) return true;
	const joined = folderPath.join("/").normalize("NFC");
	return folders.some((folder) => {
		const wanted = folder.normalize("NFC").replace(/^\/+|\/+$/gu, "");
		return joined === wanted || joined.startsWith(`${wanted}/`);
	});
}

export function selectNotes(listing: NoteStoreListing, folders: readonly string[] | undefined): readonly AppleNote[] {
	return listing.notes.filter((note) => folderAllowed(note.folderPath, folders));
}

function noteDocument(note: AppleNote, body: string): string {
	const text = body.trim();
	if (note.title.length === 0 || text.startsWith(note.title)) return `${text}\n`;
	return `${note.title}\n\n${text}\n`;
}

export function stageAppleNotes(
	filesRoot: string,
	statePath: string,
	notes: readonly AppleNote[],
	bodies: AppleNotesBodySource,
): AppleNotesStageResult {
	const previous = loadAppleNotesStagingState(statePath);
	const next: Record<string, AppleNotesStagingEntry> = {};
	const undecodable: string[] = [];
	let written = 0;
	mkdirSync(filesRoot, { recursive: true });

	for (const note of notes) {
		const relativePath = `${appleNotesStagedPath(note.folderPath, note.id)}.md`;
		if (relativePath in next) continue;
		const target = join(filesRoot, ...relativePath.split("/"));
		const before = previous.entries[relativePath];
		const entry: AppleNotesStagingEntry = {
			id: note.id,
			title: note.title,
			folder: note.folderPath.join("/"),
			modifiedAtMs: note.modifiedAtMs,
			...(note.createdAtMs === undefined ? {} : { createdAtMs: note.createdAtMs }),
		};
		const unchanged =
			before !== undefined &&
			before.modifiedAtMs === note.modifiedAtMs &&
			before.title === note.title &&
			lstatSync(target, { throwIfNoEntry: false })?.isFile() === true;
		if (unchanged) {
			next[relativePath] = entry;
			continue;
		}
		const data = bodies.readNoteData(note.pk);
		const body = data === undefined ? undefined : decodeNoteBody(data);
		if (body === undefined || !body.ok) {
			undecodable.push(note.id);
			if (before !== undefined) next[relativePath] = before;
			continue;
		}
		writeAtomically(target, noteDocument(note, body.text));
		written += 1;
		next[relativePath] = entry;
	}

	const removed = removeUnexpected(filesRoot, filesRoot, new Set(Object.keys(next)));
	writeAtomically(statePath, `${JSON.stringify({ version: 1, entries: next } satisfies AppleNotesStagingState)}\n`);
	return { staged: Object.keys(next).length, written, removed, undecodable };
}
