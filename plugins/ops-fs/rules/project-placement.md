---
trigger: always_on
description: Place new projects, apps, games, and standalone deliverables in the user's real coding/project root via ops-fs instead of harness scratch or outputs directories.
---

# Project and file placement

- Before creating a new project, app, game, script, or standalone deliverable when the user did not specify an exact target directory (and no existing project workspace is active), call `fs_roots` (and `fs_tree` on the matching coding root) to choose the right destination under the user's real roots.
- Use clean `kebab-case` folder and entry-file names (for example, `<code-root>/games/chicken-ninja/index.html` or `<code-root>/my-app/`), matching existing subfolders when a category folder already exists.
- Never place user projects or deliverables inside harness scratch/outputs directories (such as `~/Documents/Codex/.../outputs`, `~/.gemini`, `~/.cursor`, `Desktop`, or OS temp directories) unless the user explicitly asks for that path.
- If `fs_roots` is unavailable or returns no registered roots, ask the user where to create the project (and suggest registering their root with `fs_label`) rather than guessing a scratch folder.
