import { accessSync, constants } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const CORE_DATA_EPOCH_OFFSET_SECONDS = 978_307_200;
const TRASH_FOLDER_TYPE = 1;
const OBJECT_TABLE = "ZICCLOUDSYNCINGOBJECT";
const NOTE_ENTITY = "ICNote";
const FOLDER_ENTITY = "ICFolder";
const PERMISSION_ERRNO: ReadonlySet<string> = new Set(["EPERM", "EACCES"]);

const COLUMN_CANDIDATES = {
	noteTitle: ["ZTITLE1", "ZTITLE"],
	noteModified: ["ZMODIFICATIONDATE1", "ZMODIFICATIONDATE"],
	noteCreated: ["ZCREATIONDATE3", "ZCREATIONDATE1", "ZCREATIONDATE"],
	folderTitle: ["ZTITLE2", "ZTITLE"],
} as const;

export interface AppleNote {
	readonly pk: number;
	readonly id: string;
	readonly title: string;
	readonly folderPath: readonly string[];
	readonly modifiedAtMs: number;
	readonly createdAtMs?: number;
}

export interface NoteStoreListing {
	readonly notes: readonly AppleNote[];
	readonly lockedNotes: number;
}

export class NoteStoreError extends Error {
	readonly code: "datasource-permission-denied" | "datasource-unavailable";

	constructor(code: NoteStoreError["code"], message: string) {
		super(message);
		this.name = "NoteStoreError";
		this.code = code;
	}
}

interface ColumnPlan {
	readonly noteTitle: string;
	readonly noteModified: string;
	readonly noteCreated: string | undefined;
	readonly folderTitle: string;
	readonly hasFolderParent: boolean;
	readonly hasFolderType: boolean;
	readonly hasPasswordFlag: boolean;
	readonly hasDeletionFlag: boolean;
}

interface FolderRow {
	readonly pk: number;
	readonly title: string | null;
	readonly parent: number | null;
	readonly folderType: number | null;
	readonly deleted: number | null;
}

interface NoteRow {
	readonly pk: number;
	readonly id: string | null;
	readonly title: string | null;
	readonly modified: number | null;
	readonly created: number | null;
	readonly folder: number | null;
	readonly locked: number | null;
	readonly deleted: number | null;
	readonly hasData: number;
}

export function coreDataSecondsToMs(seconds: number): number {
	return Math.round((seconds + CORE_DATA_EPOCH_OFFSET_SECONDS) * 1000);
}

function errnoCode(error: unknown): string | undefined {
	const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
	return typeof code === "string" ? code : undefined;
}

function pickColumn(columns: ReadonlySet<string>, candidates: readonly string[]): string | undefined {
	return candidates.find((candidate) => columns.has(candidate));
}

export class AppleNoteStore {
	private readonly db: DatabaseSync;
	private readonly plan: ColumnPlan;
	private readonly noteEntity: number;
	private readonly folderEntity: number;

	private constructor(db: DatabaseSync) {
		this.db = db;
		const entities = new Map(
			(
				db.prepare("SELECT Z_ENT AS ent, Z_NAME AS name FROM Z_PRIMARYKEY").all() as { ent: number; name: string }[]
			).map((row) => [row.name, row.ent]),
		);
		const noteEntity = entities.get(NOTE_ENTITY);
		const folderEntity = entities.get(FOLDER_ENTITY);
		if (noteEntity === undefined || folderEntity === undefined) {
			throw new NoteStoreError("datasource-unavailable", "the Notes database has no ICNote/ICFolder entities");
		}
		this.noteEntity = noteEntity;
		this.folderEntity = folderEntity;
		this.plan = AppleNoteStore.columnPlan(db);
	}

	static open(path: string): AppleNoteStore {
		try {
			accessSync(path, constants.R_OK);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const code = errnoCode(error);
			if (code !== undefined && PERMISSION_ERRNO.has(code)) {
				throw new NoteStoreError(
					"datasource-permission-denied",
					`${message} (grant Full Disk Access to the app running AutoRAG under System Settings → Privacy & Security → Full Disk Access, then restart it)`,
				);
			}
			throw new NoteStoreError("datasource-unavailable", message);
		}
		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(path, { readOnly: true });
			return new AppleNoteStore(db);
		} catch (error) {
			db?.close();
			if (error instanceof NoteStoreError) throw error;
			throw new NoteStoreError(
				"datasource-unavailable",
				`${path}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private static columnPlan(db: DatabaseSync): ColumnPlan {
		const columns = new Set(
			(db.prepare(`SELECT name FROM pragma_table_info('${OBJECT_TABLE}')`).all() as { name: string }[]).map(
				(row) => row.name,
			),
		);
		const missing = ["ZIDENTIFIER", "ZFOLDER", "ZNOTEDATA"].filter((column) => !columns.has(column));
		const noteTitle = pickColumn(columns, COLUMN_CANDIDATES.noteTitle);
		const noteModified = pickColumn(columns, COLUMN_CANDIDATES.noteModified);
		const folderTitle = pickColumn(columns, COLUMN_CANDIDATES.folderTitle);
		if (noteTitle === undefined) missing.push(COLUMN_CANDIDATES.noteTitle.join("|"));
		if (noteModified === undefined) missing.push(COLUMN_CANDIDATES.noteModified.join("|"));
		if (folderTitle === undefined) missing.push(COLUMN_CANDIDATES.folderTitle.join("|"));
		if (missing.length > 0 || noteTitle === undefined || noteModified === undefined || folderTitle === undefined) {
			throw new NoteStoreError(
				"datasource-unavailable",
				`unsupported Notes database layout: ${OBJECT_TABLE} lacks ${missing.join(", ")}`,
			);
		}
		return {
			noteTitle,
			noteModified,
			noteCreated: pickColumn(columns, COLUMN_CANDIDATES.noteCreated),
			folderTitle,
			hasFolderParent: columns.has("ZPARENT"),
			hasFolderType: columns.has("ZFOLDERTYPE"),
			hasPasswordFlag: columns.has("ZISPASSWORDPROTECTED"),
			hasDeletionFlag: columns.has("ZMARKEDFORDELETION"),
		};
	}

	list(): NoteStoreListing {
		const folderPaths = this.folderPaths();
		const { plan } = this;
		const rows = this.db
			.prepare(
				`SELECT n.Z_PK AS pk, n.ZIDENTIFIER AS id, n.${plan.noteTitle} AS title, n.${plan.noteModified} AS modified,
					${plan.noteCreated === undefined ? "NULL" : `n.${plan.noteCreated}`} AS created, n.ZFOLDER AS folder,
					${plan.hasPasswordFlag ? "n.ZISPASSWORDPROTECTED" : "NULL"} AS locked,
					${plan.hasDeletionFlag ? "n.ZMARKEDFORDELETION" : "NULL"} AS deleted,
					(d.ZDATA IS NOT NULL) AS hasData
				FROM ${OBJECT_TABLE} n LEFT JOIN ZICNOTEDATA d ON d.Z_PK = n.ZNOTEDATA
				WHERE n.Z_ENT = ?`,
			)
			.all(this.noteEntity) as unknown as NoteRow[];
		const notes: AppleNote[] = [];
		let lockedNotes = 0;
		for (const row of rows) {
			if (row.deleted === 1 || row.id === null || row.folder === null) continue;
			const folderPath = folderPaths.get(row.folder);
			if (folderPath === undefined) continue;
			if (row.locked === 1) {
				lockedNotes += 1;
				continue;
			}
			if (row.hasData !== 1 || row.modified === null) continue;
			notes.push({
				pk: row.pk,
				id: row.id,
				title: (row.title ?? "").trim(),
				folderPath,
				modifiedAtMs: coreDataSecondsToMs(row.modified),
				...(row.created === null ? {} : { createdAtMs: coreDataSecondsToMs(row.created) }),
			});
		}
		return { notes, lockedNotes };
	}

	readNoteData(pk: number): Uint8Array | undefined {
		const row = this.db
			.prepare(
				`SELECT d.ZDATA AS data FROM ${OBJECT_TABLE} n JOIN ZICNOTEDATA d ON d.Z_PK = n.ZNOTEDATA WHERE n.Z_PK = ?`,
			)
			.get(pk) as { data: Uint8Array | null } | undefined;
		return row?.data ?? undefined;
	}

	close(): void {
		this.db.close();
	}

	private folderPaths(): ReadonlyMap<number, readonly string[]> {
		const { plan } = this;
		const rows = this.db
			.prepare(
				`SELECT Z_PK AS pk, ${plan.folderTitle} AS title, ${plan.hasFolderParent ? "ZPARENT" : "NULL"} AS parent,
					${plan.hasFolderType ? "ZFOLDERTYPE" : "NULL"} AS folderType,
					${plan.hasDeletionFlag ? "ZMARKEDFORDELETION" : "NULL"} AS deleted
				FROM ${OBJECT_TABLE} WHERE Z_ENT = ?`,
			)
			.all(this.folderEntity) as unknown as FolderRow[];
		const byPk = new Map(rows.map((row) => [row.pk, row]));
		const resolved = new Map<number, readonly string[] | null>();
		const resolve = (pk: number, seen: Set<number>): readonly string[] | null => {
			const cached = resolved.get(pk);
			if (cached !== undefined) return cached;
			const row = byPk.get(pk);
			if (row === undefined || seen.has(pk) || row.deleted === 1 || row.folderType === TRASH_FOLDER_TYPE) {
				return null;
			}
			seen.add(pk);
			const parent = row.parent === null || !byPk.has(row.parent) ? [] : resolve(row.parent, seen);
			const path = parent === null ? null : [...parent, (row.title ?? "").trim() || "Untitled"];
			resolved.set(pk, path);
			return path;
		};
		const paths = new Map<number, readonly string[]>();
		for (const row of rows) {
			const path = resolve(row.pk, new Set());
			if (path !== null) paths.set(row.pk, path);
		}
		return paths;
	}
}
