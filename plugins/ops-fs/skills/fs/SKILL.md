---
name: fs
description: >-
  Index, label, and search personal and coding folders in the local SQLite +
  FTS5 filesystem tree under ~/.ops/fs/index.sqlite. Use when locating projects
  or files across local roots, registering scan roots, marking noisy folders
  as skip/noise, or enriching project metadata from README, package.json, and
  pyproject.toml.
---

# Filesystem Tree Index

`ops-fs` is a read-only plugin that maintains a local SQLite + FTS5 index of your personal and coding directories under `~/.ops/fs/index.sqlite` (respecting `OPS_HOME` and `OPS_FS_DB`). It never modifies user files and never reads secret files (`.env*`, `*.jks`, `*.pem`, `*.key`, `*password*`).

## Folder labels

Directories have three labels:

- `root`: top-level folders to scan when `fs_scan` is called without `paths`.
- `project`: auto-detected on directories containing `.git`, `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, etc., or set manually.
- `skip` (alias `noise`): stops traversal immediately and prunes any previously indexed descendants. Built-in skip rules cover `node_modules`, `.git`, `.venv`, `System32`, `$RECYCLE.BIN`, `Temp`, `/tmp`, `dist`, `build`, etc.

User-set labels (`fs_label`) are preserved across re-scans; pass `clear` to revert a directory to automatic labeling.

## Workflow

1. Check `fs_status` or `fs_roots` to see registered roots and index counts.
2. Register roots with `fs_label` (`label: "root"`) and mark unwanted subtrees with `label: "skip"`.
3. Run `fs_scan` for fast incremental `mtime`/`size` updates.
4. Run `fs_enrich` on specific directories or pending projects to extract `package.json`, `pyproject.toml`, and `README` summaries into FTS5.
   - For personal or course folders without manifest files, pass `path` with manual `summary` and/or `tags` to annotate them directly.
   - Pass `semantic: true` to run semantic enrichment (`packages/core/enrich`, controlled by `OPS_ENRICH_BACKEND=cursor-agent|agy|none` and `OPS_ENRICH_MODEL`) over safe metadata, filenames, and excerpts while preserving secret-file exclusion and `findSecrets()` redaction.
5. Query with `fs_search` (FTS5 + `label`/`kind`/`ext`/`underPath` filters) or browse with `fs_tree` (automatically refreshes changed top-level entries on disk and paginates large trees via `offset` / `nextOffset` within a 45,000-char JSON budget).
6. When creating a new project, app, game, video, or standalone deliverable without an explicit target path, call `fs_roots` (and `fs_tree` on the matching coding root) first so files land in a clean `kebab-case` folder (reusing or creating category folders such as `games/` or `videos/` when appropriate) under the user's real root rather than a harness scratch/outputs folder.
7. Keep the index fresh from the terminal or a scheduled task with `ops fs refresh --semantic` (logs to `~/.ops/fs/refresh.log`; inspect with `ops fs status`).
