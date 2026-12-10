export { type AppleNotesMethodOptions, AppleNotesSemanticMethod, AppleNotesSparseMethod } from "./methods.ts";
export { decodeNoteBody, type NoteBodyResult } from "./note-body.ts";
export { type AppleNote, AppleNoteStore, NoteStoreError, type NoteStoreListing } from "./note-store.ts";
export type { AppleNotesMinSyncOptions, AppleNotesSearchMode } from "./notes-index.ts";
export {
	APPLE_NOTES_DATASOURCE_ID,
	appleNotesInstanceSource,
	appleNotesMinSyncWorkspace,
	defaultNoteStorePath,
	resolveNoteStorePath,
} from "./paths.ts";
export { AppleNotesSkill, type AppleNotesSkillOptions } from "./skill.ts";
