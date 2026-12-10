import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveMinSyncBinary } from "../../../minsync/binary.ts";
import type { MinSyncQueryMode } from "../../../minsync/client.ts";
import { MinSyncClient } from "../../../minsync/client.ts";
import { isSparseDisabled } from "../../../minsync/embedder-config.ts";
import { MinSyncRequiredError } from "../../../minsync/errors.ts";
import { resolveMinSyncRetrieverPlan } from "../../../minsync/hardware.ts";
import { runWorkspaceQuery, runWorkspaceSync } from "../../../minsync/workspace-lock.ts";
import type { RetrievalResult } from "../../../retrieval/types.ts";
import { boundDiagnosticText } from "../../connector.ts";
import { matchesDatasourceScope } from "../../scope.ts";
import type { DatasourceDiagnostic, DatasourceDiagnosticCode } from "../../types.ts";
import type { ObsidianMinSyncOptions } from "../obsidian/vault-index.ts";
import { AppleNoteStore, NoteStoreError } from "./note-store.ts";
import {
	APPLE_NOTES_DATASOURCE_ID,
	appleNotesMinSyncWorkspace,
	appleNotesNoteSource,
	appleNotesStagingStatePath,
} from "./paths.ts";
import { loadAppleNotesStagingState, selectNotes, stageAppleNotes } from "./staging.ts";

export type AppleNotesMinSyncOptions = ObsidianMinSyncOptions;
export type AppleNotesSearchMode = "sparse" | "semantic";

export interface AppleNotesIndexOptions {
	readonly instanceId: string;
	readonly databasePath: string;
	readonly folders?: readonly string[];
	readonly workspaceRoot: string | undefined;
	readonly minSync?: AppleNotesMinSyncOptions;
}

export interface AppleNotesSearchOptions {
	readonly topK?: number;
	readonly scope?: string;
	readonly signal?: AbortSignal;
}

export type AppleNotesSyncOutcome =
	| { readonly ok: true; readonly notes: number; readonly diagnostics: readonly DatasourceDiagnostic[] }
	| { readonly ok: false; readonly code: DatasourceDiagnosticCode; readonly message: string };

const DEFAULT_TOP_K = 20;
const MIN_SCOPED_FETCH = 50;
const MAX_SCOPED_FETCH = 1000;
const QUERY_MODES: Readonly<Record<AppleNotesSearchMode, MinSyncQueryMode>> = { sparse: "sparse", semantic: "vector" };

export class AppleNotesIndex {
	private readonly instanceId: string;
	private readonly databasePath: string;
	private readonly folders: readonly string[] | undefined;
	private readonly workspaceRoot: string | undefined;
	private readonly minSync: AppleNotesMinSyncOptions;

	constructor(options: AppleNotesIndexOptions) {
		this.instanceId = options.instanceId;
		this.databasePath = options.databasePath;
		this.folders = options.folders;
		this.workspaceRoot = options.workspaceRoot;
		this.minSync = options.minSync ?? {};
	}

	sync(signal?: AbortSignal): Promise<AppleNotesSyncOutcome> {
		const { workspaceRoot } = this;
		if (workspaceRoot === undefined) {
			return Promise.resolve(
				failure("datasource-unavailable", "no workspace is configured to hold the notes index"),
			);
		}
		const workspace = appleNotesMinSyncWorkspace(workspaceRoot, this.instanceId);
		return runWorkspaceSync(workspace, () => this.syncLocked(workspaceRoot, workspace, signal));
	}

	private async syncLocked(
		workspaceRoot: string,
		workspace: string,
		signal: AbortSignal | undefined,
	): Promise<AppleNotesSyncOutcome> {
		let store: AppleNoteStore | undefined;
		try {
			signal?.throwIfAborted();
			store = AppleNoteStore.open(this.databasePath);
			const listing = store.list();
			const notes = selectNotes(listing, this.folders);
			if (notes.length === 0) {
				return failure(
					"datasource-empty",
					this.folders === undefined || this.folders.length === 0
						? "Apple Notes has no readable notes; the previous index was kept"
						: `no Apple Notes match folders ${JSON.stringify(this.folders)}; the previous index was kept`,
				);
			}
			const binaryPath = await resolveMinSyncBinary({
				root: workspaceRoot,
				binaryPath: this.minSync.binaryPath,
				autoInstall: this.minSync.autoInstall,
				installer: this.minSync.installer,
			});
			const staged = stageAppleNotes(
				join(workspace, "files"),
				appleNotesStagingStatePath(workspaceRoot, this.instanceId),
				notes,
				store,
			);
			store.close();
			store = undefined;
			const client = new MinSyncClient({
				binaryPath,
				workspacePath: workspace,
				embedder: this.minSync.embedder,
				sparse: this.minSync.sparse,
				bm25: this.minSync.bm25,
				maxChunkSize: this.minSync.maxChunkSize,
			});
			const result = await client.sync(false, signal);
			if (!result.ok) {
				const detail = result.diagnostic?.message ?? result.reason ?? "MinSync sync failed";
				const code =
					result.diagnostic?.code === "embedder-unavailable"
						? "datasource-unavailable"
						: "datasource-index-failed";
				return failure(code, `${result.reason ?? "sync-failed"}: ${detail}`);
			}
			const diagnostics: DatasourceDiagnostic[] = [];
			const report = (severity: DatasourceDiagnostic["severity"], message: string): void => {
				diagnostics.push({
					code: "datasource-index-partial",
					severity,
					message: boundDiagnosticText(message),
					instanceId: this.instanceId,
					source: APPLE_NOTES_DATASOURCE_ID,
				});
			};
			if (listing.lockedNotes > 0) {
				report("info", `${listing.lockedNotes} locked note(s) are encrypted and were not indexed`);
			}
			if (staged.undecodable.length > 0) {
				report(
					"warning",
					`${staged.undecodable.length} note(s) could not be decoded; they keep their previous index`,
				);
			}
			if ((result.filesFailed?.length ?? 0) > 0) {
				report("warning", `MinSync skipped ${result.filesFailed?.length} note(s); the next refresh retries them`);
			}
			return { ok: true, notes: staged.staged, diagnostics };
		} catch (error) {
			if (signal?.aborted) throw error;
			if (error instanceof NoteStoreError) return failure(error.code, error.message);
			if (error instanceof MinSyncRequiredError) return failure("datasource-unavailable", error.message);
			return failure("datasource-index-failed", error instanceof Error ? error.message : String(error));
		} finally {
			store?.close();
		}
	}

	async query(
		mode: AppleNotesSearchMode,
		text: string,
		options: AppleNotesSearchOptions = {},
	): Promise<RetrievalResult[]> {
		const query = text.trim();
		if (query.length === 0) return [];
		const workspaceRoot = this.workspaceRoot;
		if (workspaceRoot === undefined) throw new Error("no workspace is configured to hold the notes index");
		const workspace = appleNotesMinSyncWorkspace(workspaceRoot, this.instanceId);
		return runWorkspaceQuery(workspace, () => this.queryLocked(mode, query, options, workspaceRoot, workspace), {
			duringFirstSync: false,
		});
	}

	private async queryLocked(
		mode: AppleNotesSearchMode,
		query: string,
		options: AppleNotesSearchOptions,
		workspaceRoot: string,
		workspace: string,
	): Promise<RetrievalResult[]> {
		if (!existsSync(join(workspace, ".minsync", "cursor.json"))) {
			throw new Error(
				`Apple Notes "${this.instanceId}" is not indexed yet: run \`autorag refresh --method datasources\` first.`,
			);
		}
		const binaryPath = await resolveMinSyncBinary({
			root: workspaceRoot,
			binaryPath: this.minSync.binaryPath,
			autoInstall: this.minSync.autoInstall,
			installer: this.minSync.installer,
			install: false,
		});
		const client = new MinSyncClient({
			binaryPath,
			workspacePath: workspace,
			embedder: this.minSync.embedder,
			maxChunkSize: this.minSync.maxChunkSize,
		});
		const staged = loadAppleNotesStagingState(appleNotesStagingStatePath(workspaceRoot, this.instanceId));
		const topK = options.topK ?? DEFAULT_TOP_K;
		const scope = options.scope?.normalize("NFC");
		let fetch = scope === undefined ? topK : Math.max(topK * 5, MIN_SCOPED_FETCH);
		const resolved = resolveMinSyncRetrieverPlan({
			...(this.minSync.embedder === undefined ? {} : { embedder: this.minSync.embedder }),
			...(this.minSync.sparse === undefined ? {} : { sparse: this.minSync.sparse }),
			...(this.minSync.bm25 === undefined ? {} : { bm25: this.minSync.bm25 }),
		});
		const effectiveQueryMode: MinSyncQueryMode =
			mode === "sparse" && isSparseDisabled(resolved.sparse) ? "bm25" : QUERY_MODES[mode];
		for (;;) {
			const hits = await client.query(query, fetch, effectiveQueryMode, options.signal);
			const results: RetrievalResult[] = [];
			for (const hit of hits) {
				const relativePath = hit.path.startsWith("files/")
					? hit.path.slice("files/".length).normalize("NFC")
					: undefined;
				const note = relativePath === undefined ? undefined : staged.entries[relativePath];
				if (relativePath === undefined || note === undefined) continue;
				const source = appleNotesNoteSource(this.instanceId, relativePath);
				if (!matchesDatasourceScope(source, scope)) continue;
				results.push({
					id: `apple-notes:${this.instanceId}:${note.id}:${hit.docId ?? results.length}`,
					content: hit.text,
					source,
					score: hit.score,
					metadata: {
						method: `apple-notes-${mode}`,
						datasourceId: APPLE_NOTES_DATASOURCE_ID,
						instanceId: this.instanceId,
						mode,
						noteId: note.id,
						title: note.title,
						folder: note.folder,
						sourceMtimeMs: note.modifiedAtMs,
						...(note.createdAtMs === undefined ? {} : { createdAtMs: note.createdAtMs }),
					},
				});
				if (results.length >= topK) break;
			}
			if (results.length >= topK || scope === undefined || hits.length < fetch || fetch >= MAX_SCOPED_FETCH) {
				return results;
			}
			fetch = Math.min(fetch * 2, MAX_SCOPED_FETCH);
		}
	}
}

function failure(code: DatasourceDiagnosticCode, message: string): AppleNotesSyncOutcome {
	return { ok: false, code, message: boundDiagnosticText(message) };
}
