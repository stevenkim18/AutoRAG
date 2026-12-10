import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AppleNotesSkill,
	decodeNoteBody,
	resolveNoteStorePath,
} from "../../../src/datasource/skills/apple-notes/index.ts";
import type { RetrievalMethod } from "../../../src/retrieval/types.ts";
import { type FakeMinSync, installFakeMinSync } from "../../fixtures/fake-minsync.ts";

const NOTE_ENT = 12;
const FOLDER_ENT = 15;
const CORE_DATA_EPOCH_MS = 978_307_200_000;

let root: string;
let databasePath: string;
let fake: FakeMinSync;
let db: DatabaseSync;
let nextPk: number;

function varint(value: number): number[] {
	const bytes: number[] = [];
	let remaining = value;
	while (remaining >= 0x80) {
		bytes.push((remaining % 0x80) | 0x80);
		remaining = Math.floor(remaining / 0x80);
	}
	bytes.push(remaining);
	return bytes;
}

function lengthDelimited(field: number, payload: Uint8Array): Uint8Array {
	return Uint8Array.from([...varint(field * 8 + 2), ...varint(payload.length), ...payload]);
}

function varintField(field: number, value: number): Uint8Array {
	return Uint8Array.from([...varint(field * 8), ...varint(value)]);
}

function concat(...parts: Uint8Array[]): Uint8Array {
	return Uint8Array.from(parts.flatMap((part) => [...part]));
}

function noteProto(text: string): Uint8Array {
	const note = concat(
		varintField(1, 7),
		lengthDelimited(2, new TextEncoder().encode(text)),
		lengthDelimited(5, Uint8Array.of(8, 1)),
	);
	const document = concat(varintField(1, 0), varintField(2, 0), lengthDelimited(3, note));
	return gzipSync(concat(varintField(1, 0), lengthDelimited(2, document)));
}

function createStore(path: string): DatabaseSync {
	const store = new DatabaseSync(path);
	store.exec(`
		CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER);
		INSERT INTO Z_PRIMARYKEY (Z_ENT, Z_NAME) VALUES (${NOTE_ENT}, 'ICNote'), (${FOLDER_ENT}, 'ICFolder');
		CREATE TABLE ZICCLOUDSYNCINGOBJECT (
			Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZIDENTIFIER VARCHAR, ZTITLE1 VARCHAR, ZTITLE2 VARCHAR,
			ZFOLDER INTEGER, ZNOTEDATA INTEGER, ZPARENT INTEGER, ZFOLDERTYPE INTEGER,
			ZMODIFICATIONDATE1 TIMESTAMP, ZCREATIONDATE3 TIMESTAMP,
			ZISPASSWORDPROTECTED INTEGER, ZMARKEDFORDELETION INTEGER
		);
		CREATE TABLE ZICNOTEDATA (Z_PK INTEGER PRIMARY KEY, ZNOTE INTEGER, ZDATA BLOB);
	`);
	return store;
}

function folder(title: string, options: { readonly parent?: number; readonly trash?: boolean } = {}): number {
	const pk = nextPk++;
	db.prepare(
		"INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, Z_ENT, ZIDENTIFIER, ZTITLE2, ZPARENT, ZFOLDERTYPE) VALUES (?, ?, ?, ?, ?, ?)",
	).run(pk, FOLDER_ENT, `folder-${pk}`, title, options.parent ?? null, options.trash === true ? 1 : 0);
	return pk;
}

interface NoteSpec {
	readonly id: string;
	readonly folder: number;
	readonly title: string;
	readonly body: string;
	readonly modifiedAtMs?: number;
	readonly locked?: boolean;
	readonly deleted?: boolean;
	readonly data?: Uint8Array | null;
}

function note(spec: NoteSpec): number {
	const pk = nextPk++;
	const dataPk = nextPk++;
	const data = spec.data === undefined ? noteProto(spec.body) : spec.data;
	db.prepare("INSERT INTO ZICNOTEDATA (Z_PK, ZNOTE, ZDATA) VALUES (?, ?, ?)").run(dataPk, pk, data);
	db.prepare(
		`INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, Z_ENT, ZIDENTIFIER, ZTITLE1, ZFOLDER, ZNOTEDATA, ZMODIFICATIONDATE1, ZCREATIONDATE3, ZISPASSWORDPROTECTED, ZMARKEDFORDELETION)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		pk,
		NOTE_ENT,
		spec.id,
		spec.title,
		spec.folder,
		dataPk,
		((spec.modifiedAtMs ?? Date.UTC(2026, 11, 1)) - CORE_DATA_EPOCH_MS) / 1000,
		(Date.UTC(2026, 0, 1) - CORE_DATA_EPOCH_MS) / 1000,
		spec.locked === true ? 1 : 0,
		spec.deleted === true ? 1 : 0,
	);
	return pk;
}

function editNote(id: string, body: string, modifiedAtMs: number): void {
	db.prepare(
		"UPDATE ZICNOTEDATA SET ZDATA = ? WHERE Z_PK = (SELECT ZNOTEDATA FROM ZICCLOUDSYNCINGOBJECT WHERE ZIDENTIFIER = ?)",
	).run(noteProto(body), id);
	db.prepare("UPDATE ZICCLOUDSYNCINGOBJECT SET ZMODIFICATIONDATE1 = ? WHERE ZIDENTIFIER = ?").run(
		(modifiedAtMs - CORE_DATA_EPOCH_MS) / 1000,
		id,
	);
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "autorag-apple-notes-")));
	databasePath = join(root, "NoteStore.sqlite");
	db = createStore(databasePath);
	nextPk = 1;
	fake = installFakeMinSync(join(root, "bin"));
});

afterEach(() => {
	db.close();
	rmSync(root, { recursive: true, force: true });
});

function makeSkill(
	options: { readonly folders?: readonly string[]; readonly instanceId?: string } = {},
): AppleNotesSkill {
	return new AppleNotesSkill({
		instanceId: options.instanceId ?? "mac",
		databasePath,
		...(options.folders === undefined ? {} : { folders: options.folders }),
		workspaceRoot: root,
		minSync: { binaryPath: fake.binaryPath, autoInstall: false },
	});
}

function queryModes(): string[] {
	const log = join(root, "bin", "calls.jsonl");
	if (!existsSync(log)) return [];
	return readFileSync(log, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { args: string[] })
		.filter((call) => call.args[0] === "query")
		.map((call) => call.args[call.args.indexOf("--mode") + 1] ?? "");
}

function method(skill: AppleNotesSkill, name: "apple-notes-sparse" | "apple-notes-semantic"): RetrievalMethod {
	const found = skill.retrievalMethods().find((candidate) => candidate.describe().name === name);
	if (found === undefined) throw new Error(`skill exposes no ${name} method`);
	return found;
}

function stagedFiles(instanceId = "mac"): string[] {
	const filesRoot = join(root, ".autorag", "datasources", "apple-notes", instanceId, "minsync", "files");
	const walk = (directory: string): string[] =>
		readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory() ? walk(join(directory, entry.name)) : [join(directory, entry.name)],
		);
	return existsSync(filesRoot)
		? walk(filesRoot)
				.map((path) => path.slice(filesRoot.length + 1))
				.sort()
		: [];
}

function stagedText(relativePath: string, instanceId = "mac"): string {
	return readFileSync(
		join(root, ".autorag", "datasources", "apple-notes", instanceId, "minsync", "files", relativePath),
		"utf8",
	);
}

describe("decodeNoteBody", () => {
	it("extracts the note text from the gzipped protobuf and drops attachment placeholders", () => {
		const decoded = decodeNoteBody(noteProto("Trip list\nPassport￼ and charger"));
		expect(decoded).toEqual({ ok: true, text: "Trip list\nPassport and charger" });
	});

	it("reports a truncated or non-protobuf blob instead of throwing", () => {
		expect(decodeNoteBody(gzipSync(Uint8Array.of(0x12, 0x40, 0x01))).ok).toBe(false);
		expect(decodeNoteBody(Uint8Array.of(0x1f, 0x8b, 0x00)).ok).toBe(false);
		expect(decodeNoteBody(gzipSync(varintField(1, 3))).ok).toBe(false);
	});
});

describe("AppleNotesSkill indexing", () => {
	it("stages readable notes by folder and skips trash, deleted, locked and empty notes", async () => {
		const personal = folder("Personal");
		const work = folder("Work");
		const projects = folder("Projects", { parent: work });
		const trash = folder("Recently Deleted", { trash: true });
		note({ id: "N-WIFI", folder: personal, title: "Home wifi", body: "Home wifi\nrouter password is hunter2" });
		note({ id: "N-PLAN", folder: projects, title: "Launch plan", body: "Launch plan\nship in October" });
		note({ id: "N-TRASH", folder: trash, title: "Old", body: "Old\nthrown away" });
		note({ id: "N-DELETED", folder: personal, title: "Gone", body: "Gone", deleted: true });
		note({ id: "N-LOCKED", folder: personal, title: "Secret", body: "Secret", locked: true });
		note({ id: "N-EMPTY", folder: personal, title: "Empty", body: "", data: null });

		const result = await makeSkill().index();

		expect(result).toMatchObject({ ok: true, chunkCount: 2 });
		expect(stagedFiles()).toEqual(["Personal/N-WIFI.md", "Work/Projects/N-PLAN.md"]);
		expect(result.diagnostics).toEqual([
			expect.objectContaining({ code: "datasource-index-partial", severity: "info", instanceId: "mac" }),
		]);
	});

	it("puts the title on top when the body does not start with it", async () => {
		const personal = folder("Personal");
		note({ id: "N-1", folder: personal, title: "Groceries", body: "milk\neggs" });

		await makeSkill().index();

		expect(stagedText("Personal/N-1.md").split("\n").slice(0, 3)).toEqual(["Groceries", "", "milk"]);
	});

	it("indexes only the configured folders and their subfolders", async () => {
		const demo = folder("AutoRAG demo");
		const nested = folder("Sub", { parent: demo });
		const privateFolder = folder("Private");
		note({ id: "N-DEMO", folder: demo, title: "Demo", body: "Demo note" });
		note({ id: "N-SUB", folder: nested, title: "Sub", body: "Sub note" });
		note({ id: "N-PRIVATE", folder: privateFolder, title: "Private", body: "Private note" });

		await makeSkill({ folders: ["AutoRAG demo"] }).index();

		expect(stagedFiles()).toEqual(["AutoRAG demo/N-DEMO.md", "AutoRAG demo/Sub/N-SUB.md"]);
	});

	it("rewrites only notes whose modification date changed and removes notes that disappeared", async () => {
		const personal = folder("Personal");
		note({ id: "N-A", folder: personal, title: "A", body: "A first", modifiedAtMs: Date.UTC(2026, 10, 1) });
		note({ id: "N-B", folder: personal, title: "B", body: "B first", modifiedAtMs: Date.UTC(2026, 10, 1) });
		const skill = makeSkill();
		await skill.index();

		db.prepare(
			"UPDATE ZICNOTEDATA SET ZDATA = ? WHERE ZNOTE = (SELECT Z_PK FROM ZICCLOUDSYNCINGOBJECT WHERE ZIDENTIFIER = 'N-B')",
		).run(noteProto("B changed without a new date"));
		editNote("N-A", "A second", Date.UTC(2026, 11, 2));
		note({ id: "N-C", folder: personal, title: "C", body: "C new" });
		await skill.index();

		expect(stagedText("Personal/N-A.md")).toBe("A second\n");
		expect(stagedText("Personal/N-B.md")).toBe("B first\n");

		db.prepare("UPDATE ZICCLOUDSYNCINGOBJECT SET ZMARKEDFORDELETION = 1 WHERE ZIDENTIFIER = 'N-A'").run();
		await skill.index();

		expect(stagedFiles()).toEqual(["Personal/N-B.md", "Personal/N-C.md"]);
	});

	it("keeps the previous index and reports a warning for a note it cannot decode", async () => {
		const personal = folder("Personal");
		note({ id: "N-OK", folder: personal, title: "Ok", body: "Ok", modifiedAtMs: Date.UTC(2026, 10, 1) });
		const skill = makeSkill();
		await skill.index();

		db.prepare(
			"UPDATE ZICNOTEDATA SET ZDATA = ? WHERE ZNOTE = (SELECT Z_PK FROM ZICCLOUDSYNCINGOBJECT WHERE ZIDENTIFIER = 'N-OK')",
		).run(Uint8Array.of(0x1f, 0x8b, 0x00));
		db.prepare(
			"UPDATE ZICCLOUDSYNCINGOBJECT SET ZMODIFICATIONDATE1 = ZMODIFICATIONDATE1 + 60 WHERE ZIDENTIFIER = 'N-OK'",
		).run();
		const result = await skill.index();

		expect(result.ok).toBe(true);
		expect(stagedText("Personal/N-OK.md")).toBe("Ok\n");
		expect(result.diagnostics).toEqual([
			expect.objectContaining({ code: "datasource-index-partial", severity: "warning" }),
		]);
	});

	it("reports an empty selection without wiping the previous index", async () => {
		const personal = folder("Personal");
		note({ id: "N-1", folder: personal, title: "One", body: "One" });
		await makeSkill().index();

		const result = await makeSkill({ folders: ["Nope"] }).index();

		expect(result).toMatchObject({ ok: false, code: "datasource-empty" });
		expect(stagedFiles()).toEqual(["Personal/N-1.md"]);
	});

	it("reports a missing database as unavailable with the real path in the message", async () => {
		const missing = join(root, "missing", "NoteStore.sqlite");
		const skill = new AppleNotesSkill({
			databasePath: missing,
			workspaceRoot: root,
			minSync: { binaryPath: fake.binaryPath, autoInstall: false },
		});

		const result = await skill.index();

		expect(result).toMatchObject({
			ok: false,
			code: "datasource-unavailable",
			message: expect.stringContaining(missing),
		});
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports an unreadable database as permission-denied with the OS error",
		async () => {
			const personal = folder("Personal");
			note({ id: "N-1", folder: personal, title: "One", body: "One" });
			chmodSync(databasePath, 0o000);
			try {
				const result = await makeSkill().index();
				expect(result).toMatchObject({
					ok: false,
					code: "datasource-permission-denied",
					message: expect.stringMatching(/EACCES/u),
				});
				expect(result).toMatchObject({ message: expect.stringContaining(databasePath) });
			} finally {
				chmodSync(databasePath, 0o644);
			}
		},
	);

	it("reports a database without the Notes schema as unavailable", async () => {
		db.exec("DELETE FROM Z_PRIMARYKEY");

		const result = await makeSkill().index();

		expect(result).toMatchObject({ ok: false, code: "datasource-unavailable" });
	});

	it("never writes to the Notes database", async () => {
		const personal = folder("Personal");
		note({ id: "N-1", folder: personal, title: "One", body: "One" });
		const before = readFileSync(databasePath);

		await makeSkill().index();

		expect(readFileSync(databasePath).equals(before)).toBe(true);
	});
});

describe("AppleNotesSkill retrieval", () => {
	beforeEach(() => {
		const personal = folder("Personal");
		const work = folder("Work");
		const workOld = folder("Work old");
		note({ id: "N-WIFI", folder: personal, title: "Home wifi", body: "Home wifi\nrouter password is hunter2" });
		note({ id: "N-PLAN", folder: work, title: "Launch plan", body: "Launch plan\nrouter firmware ships in October" });
		note({ id: "N-OLD", folder: workOld, title: "Old plan", body: "Old plan\nrouter swap postponed" });
	});

	it("returns opaque folder sources with the note title, folder and dates in metadata", async () => {
		const skill = makeSkill();
		await skill.index();

		const hits = await method(skill, "apple-notes-sparse").retrieve("hunter2", { topK: 5 });

		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({
			source: "/apple-notes/mac/Personal/N-WIFI",
			metadata: {
				method: "apple-notes-sparse",
				datasourceId: "apple-notes",
				instanceId: "mac",
				noteId: "N-WIFI",
				title: "Home wifi",
				folder: "Personal",
				sourceMtimeMs: Date.UTC(2026, 11, 1),
				createdAtMs: Date.UTC(2026, 0, 1),
			},
		});
		expect(hits[0]?.source).not.toContain("#");
	});

	it("narrows by folder scope without leaking a sibling folder that shares a prefix", async () => {
		const skill = makeSkill();
		await skill.index();

		const hits = await method(skill, "apple-notes-sparse").retrieve("router", {
			topK: 5,
			scope: "/apple-notes/mac/Work",
		});

		expect(hits.map((hit) => hit.source)).toEqual(["/apple-notes/mac/Work/N-PLAN"]);
	});

	it("queries MinSync in the mode each method names", async () => {
		const skill = makeSkill();
		await skill.index();

		await method(skill, "apple-notes-sparse").retrieve("router", { topK: 3 });
		await method(skill, "apple-notes-semantic").retrieve("router", { topK: 3 });

		expect(queryModes()).toEqual(["sparse", "vector"]);
	});

	it("answers the lexical method with BM25 when the sparse encoder is turned off", async () => {
		const skill = new AppleNotesSkill({
			instanceId: "mac",
			databasePath,
			workspaceRoot: root,
			minSync: { binaryPath: fake.binaryPath, autoInstall: false, sparse: { id: "none" } },
		});
		await skill.index();

		await method(skill, "apple-notes-sparse").retrieve("router", { topK: 3 });

		expect(queryModes()).toEqual(["bm25"]);
	});

	it("rejects with an actionable reason before the first index", async () => {
		await expect(method(makeSkill(), "apple-notes-semantic").retrieve("router", { topK: 5 })).rejects.toThrow(
			"autorag refresh --method datasources",
		);
	});

	it("greps the staged notes and maps hits back to note sources", async () => {
		const skill = makeSkill();
		await skill.index();

		const hits = await skill.grep("hunter2", { literal: true });

		expect(hits).toEqual([
			expect.objectContaining({
				source: "/apple-notes/mac/Personal/N-WIFI",
				metadata: expect.objectContaining({ noteId: "N-WIFI", title: "Home wifi", folder: "Personal" }),
			}),
		]);
	});
});

describe("AppleNotesSkill description", () => {
	it("describes a scoped MinSync-backed notes datasource with its own search tool", () => {
		const skill = makeSkill();

		expect(skill.describe()).toMatchObject({
			name: "apple-notes",
			type: "apple-notes",
			capabilities: expect.arrayContaining(["notes", "lexical", "semantic", "scoped", "incremental"]),
		});
		expect(skill.retrievalMethods().map((candidate) => candidate.describe().name)).toEqual([
			"apple-notes-sparse",
			"apple-notes-semantic",
		]);
		expect(skill.describeSources()).toEqual([
			expect.objectContaining({ source: "/apple-notes/mac", contentType: "note" }),
		]);
		expect(skill.skillManifest().name).toBe("datasource-apple-notes");
	});

	it("defaults to the Notes group container under the user's home", () => {
		expect(resolveNoteStorePath(undefined, { HOME: "/Users/someone" })).toBe(
			"/Users/someone/Library/Group Containers/group.com.apple.notes/NoteStore.sqlite",
		);
		expect(resolveNoteStorePath("~/copy/NoteStore.sqlite", { HOME: "/Users/someone" })).toBe(
			"/Users/someone/copy/NoteStore.sqlite",
		);
	});
});
