---
title: "Apple Notes"
description: "Index the macOS Notes app read-only with MinSync in its own workspace and search notes lexically or semantically, optionally by folder."
---

# Apple Notes

The `apple-notes` datasource reads the macOS Notes database read-only, decodes each note's text, and indexes it with MinSync in a workspace of its own, the same way the [Obsidian](obsidian.md) datasource indexes a vault. Use it for questions about anything written in Apple Notes: memos, checklists, plans, and meeting notes. The Notes app's own search matches words; this datasource also finds a note by meaning.

## Prerequisites

- macOS. The datasource is offered and built only on macOS.
- **Full Disk Access** for the app that runs AutoRAG indexing (your terminal, or the app hosting `autorag watch`) under **System Settings → Privacy & Security → Full Disk Access**, then restart that app. macOS protects `~/Library/Group Containers/group.com.apple.notes`, so without it indexing fails with `datasource-permission-denied`. Searching reads only AutoRAG's own index and needs no extra permission.
- A workspace: notes are staged under `<workspace>/.autorag/datasources/apple-notes/<instance>/`.
- MinSync, resolved exactly as for the local-file index. See [Embedding backends](../indexing/embedding-backends.md).

## Connect

Add a `datasources` entry to `~/.autorag/config.json`:

```json
{
  "datasources": {
    "apple-notes": {}
  }
}
```

Limit indexing to some folders (a folder matches itself and its subfolders), or read a copy of the database:

```json
{
  "datasources": {
    "apple-notes": {
      "connector": {
        "folders": ["Work", "Travel/2026"],
        "databasePath": "~/Library/Group Containers/group.com.apple.notes/NoteStore.sqlite"
      }
    }
  }
}
```

Then index it:

```bash
autorag refresh --method datasources
```

## What is indexed

- The plain text of every note in the Notes database, across its accounts (iCloud and On My Mac).
- Skipped: notes in Recently Deleted or marked for deletion, locked (password-protected) notes, which are counted in an info diagnostic, and attachments (images, scans, PDFs, drawings). Table and checklist formatting is reduced to its text.
- The database is opened read-only (`node:sqlite`, `readOnly`); AutoRAG never writes to it.
- Notes are staged as `<folder>/<note id>.md` under `<workspace>/.autorag/datasources/apple-notes/<instance>/minsync/files`. A refresh rewrites only notes whose modification date changed and removes notes that disappeared.
- A source is `/apple-notes/<instance>/<folder>/<note id>`. Nested folders become path segments. `#`, `%`, `*`, `/`, and `\` in a folder name are escaped as `%23`, `%25`, `%2A`, `%2F`, and `%5C`.
- Result metadata carries `noteId`, `title`, `folder`, `sourceMtimeMs` (the note's modification time), and `createdAtMs`.

## Search behavior

- Two methods: `apple-notes-sparse` (SPLADE) and, unless the index is sparse-only, `apple-notes-semantic` (vector), both through MinSync and the shared embedder.
- A folder is an ordinary `scope`: `scope=/apple-notes/default/Work` matches that folder and everything below it, and not a sibling such as `Work old` (see [Scope narrowing](search-semantics.md#scope-narrowing)).
- Time windows use the note's modification time (see [Time windows](search-semantics.md#time-windows)).
- Default poll cadence is 15 minutes while auto-refresh runs.

## Troubleshooting

| Symptom | Diagnostic | Fix |
| --- | --- | --- |
| `EPERM: operation not permitted, access '…/NoteStore.sqlite'` | `datasource-permission-denied` | Grant Full Disk Access to the app running AutoRAG, then restart it. |
| `ENOENT: no such file or directory` | `datasource-unavailable` | Open the Notes app once, or point `connector.databasePath` at the database. |
| `unsupported Notes database layout` | `datasource-unavailable` | The macOS release stores notes differently; open an issue with your macOS version. |
| No notes match the configured folders | warning `datasource-empty` | Check `connector.folders`; the previous index is kept. |
| `N locked note(s) are encrypted and were not indexed` | info `datasource-index-partial` | Expected; unlock a note in the Notes app to make it indexable. |
| Notes that could not be decoded, or that MinSync skipped | warning `datasource-index-partial` | They keep the previous index; the next refresh retries them. |
| Not indexed yet when searching | thrown error naming `autorag refresh --method datasources` | Run the refresh before searching. |
