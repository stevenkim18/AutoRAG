import { join } from "node:path";
import { resolveUserHome } from "../../../config/home.ts";
import { sanitizeIdSegment } from "../../connector.ts";
import { encodeSourceSegment } from "../obsidian/paths.ts";

export const APPLE_NOTES_DATASOURCE_ID = "apple-notes";
export const APPLE_NOTES_SKILL_TYPE = "apple-notes";
export const APPLE_NOTES_STORE_RELATIVE_PATH = [
	"Library",
	"Group Containers",
	"group.com.apple.notes",
	"NoteStore.sqlite",
] as const;

export function defaultNoteStorePath(env: NodeJS.ProcessEnv = process.env): string {
	return join(resolveUserHome(env), ...APPLE_NOTES_STORE_RELATIVE_PATH);
}

export function resolveNoteStorePath(configured: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
	if (configured === undefined || configured.length === 0) return defaultNoteStorePath(env);
	if (configured === "~") return resolveUserHome(env);
	if (configured.startsWith("~/")) return join(resolveUserHome(env), configured.slice(2));
	return configured;
}

export function appleNotesDatasourceDir(workspaceRoot: string, instanceId: string): string {
	return join(workspaceRoot, ".autorag", "datasources", APPLE_NOTES_DATASOURCE_ID, sanitizeIdSegment(instanceId));
}

export function appleNotesMinSyncWorkspace(workspaceRoot: string, instanceId: string): string {
	return join(appleNotesDatasourceDir(workspaceRoot, instanceId), "minsync");
}

export function appleNotesStagingStatePath(workspaceRoot: string, instanceId: string): string {
	return join(appleNotesDatasourceDir(workspaceRoot, instanceId), "staging.json");
}

export function appleNotesInstanceSource(instanceId: string): string {
	return `/${APPLE_NOTES_DATASOURCE_ID}/${encodeSourceSegment(instanceId)}`;
}

export function appleNotesStagedPath(folderPath: readonly string[], noteId: string): string {
	return [...folderPath, noteId].map((segment) => encodeSourceSegment(segment.normalize("NFC"))).join("/");
}

export function appleNotesNoteSource(instanceId: string, stagedPath: string): string {
	return `${appleNotesInstanceSource(instanceId)}/${stagedPath.replace(/\.md$/u, "")}`;
}
