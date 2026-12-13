---
name: readme-authoring
description: Write or redesign a concise GitHub README for first-time visitors, organize supporting docs, or tune the README standard.
---

# README authoring

Read the [README standard](references/readme-standard.md) and apply any local overrides from `~/.ops/readme-standard.md`.

## Find the story

- Inspect the current README, contributor instructions, manifest, entrypoints, tests, workflows, and existing guides.
- Identify the intended reader, the task they want to finish, and one example that shows why this project helps.
- Check commands and claims against the implementation. Measure any performance claim and document how to reproduce it.

## Edit for a first visit

- Lead with the payoff. Show one real interaction and the shortest honest path to try it.
- Choose visuals that explain the product. Treat badges, cards, diagrams, charts, and star invitations as optional.
- Move reference material into focused guides under `docs/` or link to an existing source. Repair inbound links, relative paths, anchors, and agent instructions when moving content.
- For a suite, link to the catalog. Keep plugin additions out of the README unless they change the central promise or first use.

## Check the result

- Skim the opening on its own. Can a newcomer explain the project and find the first action?
- Apply the growth test in the standard. Trim repetition across prose, artwork, navigation, and badges.
- Check local links and fragments, command spelling, prerequisites, and example outputs. Validate SVG markup and check layout at narrow widths.
- Keep examples portable and free of personal paths and credentials.

For suite-wide style changes, edit the standard alongside this workflow and deliver through GitOps to `dev`. Keep machine-specific preferences in the local override.
