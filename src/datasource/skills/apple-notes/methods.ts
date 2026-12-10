import type {
	RetrievalMethod,
	RetrievalMethodDescriptor,
	RetrievalOptions,
	RetrievalResult,
} from "../../../retrieval/types.ts";
import type { AppleNotesIndex, AppleNotesSearchMode } from "./notes-index.ts";
import { APPLE_NOTES_DATASOURCE_ID } from "./paths.ts";

export interface AppleNotesMethodOptions {
	readonly index: AppleNotesIndex;
	readonly tags: readonly string[];
}

const COMMON_CAPABILITIES = ["scoped", "incremental", "path-opaque-sources"] as const;

class AppleNotesMinSyncMethod implements RetrievalMethod {
	private readonly index: AppleNotesIndex;
	private readonly tags: readonly string[];
	private readonly mode: AppleNotesSearchMode;

	constructor(mode: AppleNotesSearchMode, options: AppleNotesMethodOptions) {
		this.mode = mode;
		this.index = options.index;
		this.tags = options.tags;
	}

	describe(): RetrievalMethodDescriptor {
		return this.mode === "sparse"
			? {
					name: "apple-notes-sparse",
					type: "sparse",
					description: "SPLADE sparse retrieval over Apple Notes, indexed by MinSync",
					status: "active",
					capabilities: ["lexical", ...COMMON_CAPABILITIES],
					datasourceId: APPLE_NOTES_DATASOURCE_ID,
					tags: this.tags,
				}
			: {
					name: "apple-notes-semantic",
					type: "vector",
					description: "Semantic vector retrieval over Apple Notes, indexed by MinSync",
					status: "active",
					capabilities: ["semantic", ...COMMON_CAPABILITIES],
					datasourceId: APPLE_NOTES_DATASOURCE_ID,
					tags: this.tags,
				};
	}

	retrieve(query: string, options: RetrievalOptions): Promise<RetrievalResult[]> {
		return this.index.query(this.mode, query, {
			...(options.topK === undefined ? {} : { topK: options.topK }),
			...(options.scope === undefined ? {} : { scope: options.scope }),
			...(options.signal === undefined ? {} : { signal: options.signal }),
		});
	}
}

export class AppleNotesSparseMethod extends AppleNotesMinSyncMethod {
	constructor(options: AppleNotesMethodOptions) {
		super("sparse", options);
	}
}

export class AppleNotesSemanticMethod extends AppleNotesMinSyncMethod {
	constructor(options: AppleNotesMethodOptions) {
		super("semantic", options);
	}
}
