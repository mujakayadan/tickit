---
name: readme-authoring
description: Write or redesign a concise GitHub README for first-time visitors, organize supporting docs, or tune the README standard.
---

# README authoring

Read the [README standard](references/readme-standard.md) and apply any local overrides from `~/.ops/readme-standard.md`.

## Find the story

- Inspect the current README, contributor instructions, manifest, entrypoints, tests, workflows, and existing guides.
- Identify the reader, the problem, and the distinctive mechanism that solves it. Map the major capabilities to concrete tasks before deciding what to cut.
- Check commands and claims against the implementation. Measure any performance claim and document how to reproduce it.

## Edit for a first visit

- Lead with the payoff. Show one real interaction and the shortest honest path to try it.
- Create a visual that explains a real workflow. Show representative capabilities, include relevant measured results when available, and invite readers to star public GitHub projects.
- Move reference material into focused guides under `docs/` or link to an existing source. Repair inbound links, relative paths, anchors, and agent instructions when moving content.
- For a suite, show the range of work on the page and link to the catalog for details. Add a new example only when it broadens the story.

## Check the result

- Skim the opening on its own. Can a newcomer name the problem, several useful tasks for a suite, and a concrete reason to choose it without opening the docs? Can they find the first action?
- Apply the growth test in the standard. Trim repetition across prose, artwork, navigation, and badges.
- Check local links and fragments, command spelling, prerequisites, and example outputs. Validate SVG markup and check layout at narrow widths.
- Keep examples portable and free of personal paths and credentials.

For suite-wide style changes, edit the standard alongside this workflow and deliver through GitOps to `dev`. Keep machine-specific preferences in the local override.
