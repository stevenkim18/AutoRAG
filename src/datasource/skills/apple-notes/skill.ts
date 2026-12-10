import { join } from "node:path";
import { isSparseOnlyEmbedder } from "../../../minsync/embedder-config.ts";
import { resolveMinSyncRetrieverPlan } from "../../../minsync/hardware.ts";
import type { RetrievalMethod } from "../../../retrieval/types.ts";
import { grepDirectoryWithRipgrep } from "../../grep.ts";
import { matchesDatasourceScope } from "../../scope.ts";
import { datasourceSearchToolName } from "../../tool-naming.ts";
import type {
	DatasourceGrepHit,
	DatasourceGrepOptions,
	DatasourceIndexOptions,
	DatasourceIndexResult,
	DatasourceSkill,
	DatasourceSkillDescriptor,
	DatasourceSkillManifest,
	PollingMetadata,
	SourceDescription,
} from "../../types.ts";
import { AppleNotesSemanticMethod, AppleNotesSparseMethod } from "./methods.ts";
import { AppleNotesIndex, type AppleNotesMinSyncOptions } from "./notes-index.ts";
import {
	APPLE_NOTES_DATASOURCE_ID,
	APPLE_NOTES_SKILL_TYPE,
	appleNotesInstanceSource,
	appleNotesMinSyncWorkspace,
	appleNotesNoteSource,
	appleNotesStagingStatePath,
	resolveNoteStorePath,
} from "./paths.ts";
import { loadAppleNotesStagingState } from "./staging.ts";

export interface AppleNotesSkillOptions {
	readonly instanceId?: string;
	readonly instances?: readonly string[];
	readonly databasePath?: string;
	readonly folders?: readonly string[];
	readonly pollingIntervalMs?: number;
	readonly tags?: readonly string[];
	readonly lastIndexedAt?: number;
	readonly workspaceRoot?: string;
	readonly minSync?: AppleNotesMinSyncOptions;
}

const DEFAULT_INSTANCE_ID = "default";
const DEFAULT_POLLING_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_APPLE_NOTES_TAGS = ["apple-notes", "notes"] as const;

export class AppleNotesSkill implements DatasourceSkill {
	private readonly notesIndex: AppleNotesIndex;
	private readonly instanceId: string;
	private readonly instances: readonly string[];
	private readonly pollingIntervalMs: number;
	private readonly tags: readonly string[];
	private readonly sparseOnly: boolean;
	private readonly workspaceRoot: string | undefined;
	private lastIndexedAt: number | undefined;
	private lastError: string | undefined;

	constructor(options: AppleNotesSkillOptions = {}) {
		this.instanceId = options.instanceId ?? DEFAULT_INSTANCE_ID;
		this.instances =
			options.instances !== undefined && options.instances.length > 0 ? options.instances : [this.instanceId];
		this.pollingIntervalMs = options.pollingIntervalMs ?? DEFAULT_POLLING_INTERVAL_MS;
		this.tags = options.tags ?? DEFAULT_APPLE_NOTES_TAGS;
		const resolvedMinSync = resolveMinSyncRetrieverPlan({
			...(options.minSync?.embedder === undefined ? {} : { embedder: options.minSync.embedder }),
			...(options.minSync?.sparse === undefined ? {} : { sparse: options.minSync.sparse }),
			...(options.minSync?.bm25 === undefined ? {} : { bm25: options.minSync.bm25 }),
		});
		this.sparseOnly = isSparseOnlyEmbedder(resolvedMinSync.embedder);
		this.workspaceRoot = options.workspaceRoot;
		this.lastIndexedAt = options.lastIndexedAt;
		this.notesIndex = new AppleNotesIndex({
			instanceId: this.instanceId,
			databasePath: resolveNoteStorePath(options.databasePath),
			...(options.folders === undefined ? {} : { folders: options.folders }),
			workspaceRoot: options.workspaceRoot,
			...(options.minSync === undefined ? {} : { minSync: options.minSync }),
		});
	}

	describe(): DatasourceSkillDescriptor {
		return {
			name: APPLE_NOTES_DATASOURCE_ID,
			id: APPLE_NOTES_DATASOURCE_ID,
			type: APPLE_NOTES_SKILL_TYPE,
			description: "Apple Notes datasource (macOS Notes database, read-only), indexed by MinSync",
			capabilities: [
				"notes",
				"polling",
				"lexical",
				...(this.sparseOnly ? [] : ["semantic"]),
				"incremental",
				"scoped",
			],
			tags: this.tags,
			status: "active",
			datasourceId: APPLE_NOTES_DATASOURCE_ID,
			instanceId: this.instanceId,
			instances: this.instances,
		};
	}

	polling(): PollingMetadata {
		return {
			mode: this.pollingIntervalMs > 0 ? "poll" : "none",
			...(this.pollingIntervalMs > 0 ? { intervalMs: this.pollingIntervalMs } : {}),
			lastIndexedAt: this.lastIndexedAt,
			...(this.lastError === undefined ? {} : { lastError: this.lastError }),
		};
	}

	async index(options?: DatasourceIndexOptions): Promise<DatasourceIndexResult> {
		const outcome = await this.notesIndex.sync(options?.signal);
		const indexedAt = Date.now();
		if (!outcome.ok) {
			this.lastError = outcome.message;
			return {
				ok: false,
				instanceId: this.instanceId,
				skill: APPLE_NOTES_DATASOURCE_ID,
				indexedAt,
				diagnostics: [
					{
						code: outcome.code,
						severity: outcome.code === "datasource-empty" ? "warning" : "error",
						message: outcome.message,
						instanceId: this.instanceId,
						source: APPLE_NOTES_DATASOURCE_ID,
					},
				],
				error: outcome.code,
				code: outcome.code,
				message: outcome.message,
			};
		}
		this.lastIndexedAt = indexedAt;
		this.lastError = undefined;
		return {
			ok: true,
			instanceId: this.instanceId,
			skill: APPLE_NOTES_DATASOURCE_ID,
			chunkCount: outcome.notes,
			indexedAt,
			diagnostics: outcome.diagnostics,
		};
	}

	retrievalMethods(): readonly RetrievalMethod[] {
		const methodOptions = { index: this.notesIndex, tags: this.tags };
		return this.sparseOnly
			? [new AppleNotesSparseMethod(methodOptions)]
			: [new AppleNotesSparseMethod(methodOptions), new AppleNotesSemanticMethod(methodOptions)];
	}

	async grep(pattern: string, options?: DatasourceGrepOptions): Promise<readonly DatasourceGrepHit[]> {
		if (pattern.length === 0 || this.workspaceRoot === undefined) return [];
		const filesDir = join(appleNotesMinSyncWorkspace(this.workspaceRoot, this.instanceId), "files");
		const matches = await grepDirectoryWithRipgrep({
			rootDir: filesDir,
			pattern,
			literal: options?.literal,
			ignoreCase: options?.ignoreCase,
			context: options?.context,
			limit: options?.limit,
			maxPerFile: options?.maxPerSource,
			skipDirs: [".minsync"],
			signal: options?.signal,
		});
		if (matches.length === 0) return [];
		const staged = loadAppleNotesStagingState(appleNotesStagingStatePath(this.workspaceRoot, this.instanceId));
		const hits: DatasourceGrepHit[] = [];
		for (const match of matches) {
			const relativePath = match.relPath.normalize("NFC");
			const entry = staged.entries[relativePath];
			if (entry === undefined) continue;
			const source = appleNotesNoteSource(this.instanceId, relativePath);
			if (!matchesDatasourceScope(source, options?.scope)) continue;
			hits.push({
				source,
				content: match.snippet,
				lineNumber: match.lineNumber,
				lineEnd: match.lineEnd,
				label: entry.title.length > 0 ? entry.title : entry.id,
				metadata: {
					datasourceId: APPLE_NOTES_DATASOURCE_ID,
					instanceId: this.instanceId,
					noteId: entry.id,
					title: entry.title,
					folder: entry.folder,
				},
			});
		}
		return hits;
	}

	describeSources(): readonly SourceDescription[] {
		return this.instances.map((instanceId) => ({
			source: appleNotesInstanceSource(instanceId),
			datasourceId: APPLE_NOTES_DATASOURCE_ID,
			skill: APPLE_NOTES_DATASOURCE_ID,
			instanceId,
			contentType: "note",
			metadata: { datasourceId: APPLE_NOTES_DATASOURCE_ID, instanceId, tags: this.tags },
		}));
	}

	skillManifest(): DatasourceSkillManifest {
		const instanceScopes = this.instances
			.map((instanceId) => `- \`${appleNotesInstanceSource(instanceId)}\``)
			.join("\n");
		const folderExample = `${appleNotesInstanceSource(this.instances[0] ?? this.instanceId)}/<folder>`;
		const cadence =
			this.pollingIntervalMs > 0
				? `roughly every ${Math.round(this.pollingIntervalMs / 60000)} minute(s) when auto-refresh runs`
				: "on manual refresh only";
		return {
			name: `datasource-${APPLE_NOTES_DATASOURCE_ID}`,
			description:
				"Search the user's Apple Notes (macOS Notes app) with BM25 and semantic retrieval, optionally limited to a Notes folder. Use for questions about personal memos, lists, and things the user wrote down.",
			content: [
				`# Apple Notes datasource (${APPLE_NOTES_SKILL_TYPE})`,
				"",
				"The Notes app's local database is read read-only and each note's text is indexed by MinSync in a workspace of its own. Locked (password-protected) notes, notes in Recently Deleted, and attachments are not indexed.",
				"",
				"## When to use",
				"Use this skill when the question is about something the user wrote in Apple Notes: memos, checklists, password hints, plans, or meeting notes.",
				"",
				"## Indexing",
				`Indexing is server-managed and refreshed ${cadence}; only notes whose modification date changed are re-indexed. You do not trigger indexing; just search.`,
				"",
				"## How to search",
				`Call the dedicated \`${datasourceSearchToolName(APPLE_NOTES_DATASOURCE_ID)}\` tool with a natural-language \`query\`. Optionally pass \`topK\` and a \`scope\`. Each note's source is its Notes folder followed by an opaque note id, so a folder is a scope. Available scopes:`,
				instanceScopes.length > 0 ? instanceScopes : "- (no Notes instances configured)",
				"",
				`Narrow to a folder with \`${folderExample}\`. \`#\`, \`%\`, \`*\`, \`/\` and \`\\\` in a folder name appear as \`%23\`, \`%25\`, \`%2A\`, \`%2F\` and \`%5C\`.`,
				"",
				"## Output rules",
				"Result metadata carries the note's `title`, `folder`, and last-modified time; cite the title and folder so the user can find the note in the Notes app. Privacy is the operator's responsibility: run AutoRAG with a local LLM if results must not leave this machine.",
			].join("\n"),
		};
	}
}
