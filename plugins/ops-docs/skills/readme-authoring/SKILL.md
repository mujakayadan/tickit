---
name: readme-authoring
description: Create, redesign, or polish repository README.md files for human visitors with custom SVG hero banners, fancy vector architecture diagrams, benchmark charts, clear feature showcases, 30-second quick starts, and a Star CTA. Use when the user asks to write, spruce up, or standardize a README, or to tune the README style standard.
---

# README authoring

Write READMEs for **human visitors first**, not as dense reference manuals for agents. A first-time visitor landing on GitHub should understand what the project solves, see its key capabilities visually, know how to try it in 30 seconds, see real proof (benchmarks or concrete outputs), and want to star it.

## 1. Load the standard

Read [the README standard](references/readme-standard.md) before drafting. If `~/.ops/readme-standard.md` exists on the machine, apply its overrides on top of the baseline standard.

## 2. Inspect the repo before writing

Never invent flags, scripts, exports, badges, or benchmark numbers. Read the source of truth first:

1. **Package / build manifest** (`package.json`, `pyproject.toml`, `Cargo.toml`, `pom.xml`): exact package name, license, runtime floor (`engines`, `requires-python`), package manager, and runnable scripts.
2. **Entrypoints and CLI**: public exports (`src/index.ts`, `__init__.py`) and CLI commands/flags (`src/cli.ts`).
3. **Repository layout**: top-level files, `LICENSE`, `.github/workflows/` (real CI check names), `docs/assets/`, and tests.
4. **Real measurements**: if latency, throughput, bundle size, or token reduction is a selling point, run a quick reproducible measurement locally and report exact observed numbers (never fabricate benchmarks).

## 3. Design for human visitors (10-second conviction flow)

Follow the visitor journey in [the README standard](references/readme-standard.md):

1. **Hero banner + quick-nav + honest badges**: custom SVG hero (`docs/assets/hero.svg`), one-line human pitch, quick jump links (`Quick Start · Features · Architecture · Benchmarks`), and 4 to 6 `for-the-badge` chips (including live GitHub Stars and CI status when applicable).
2. **The problem and payoff (Before vs. After)**: plain-English explanation of the pain and why this tool exists, before showing any internal filenames.
3. **30-second Quick Start**: 3 to 5 short, copy-pasteable commands that deliver an immediate win. Move exhaustive CLI flag walls and reference matrices into collapsible `<details>` blocks.
4. **Clear Feature Showcase**: 2-column visual cards focused on **user outcomes** (what you get and why it matters), not internal `src/*.ts` file paths.
5. **Fancy Custom SVG Diagrams**: commit crisp, dark-styled vector SVGs (`docs/assets/architecture.svg`, `docs/assets/benchmarks.svg`) instead of raw Mermaid flowcharts. Custom SVGs render identically at Retina sharpness on GitHub with rounded cards, subtle gradients, icons, and zero external CDNs. *(Use TikZ via `ops-latex` only for publication-grade math/scientific diagrams; avoid raw Mermaid unless the user explicitly asks for Mermaid.)*
6. **Real Benchmarks (when available)**: a visual SVG chart + compact reproducible table showing real measured numbers and the environment/command used.
7. **Star CTA**: close with a warm, grounded call-to-action inviting visitors to star the repo if it saved them time.

## 4. Apply voice and accuracy rules

- **Voice**: natural, friendly, confident, and direct, with zero em-dashes (`—`/`–`), zero empty corporate hype ("seamlessly empowers", "next-generation"), and bold lead-ins on list items.
- **Accuracy (`docs-current`)**: present tense only (no "previously", "migrated from", or changelogs), verified relative links, exact script/flag names, and zero personal paths, usernames, or secrets.

## 5. Verify before finishing

1. Check every relative link (`[label](path)` and `<img src="...">`) resolves to an existing file in the repo.
2. Check every command, flag, and benchmark number against the code and measurements you ran.
3. Confirm there are no em-dashes, no user-home paths (`C:\Users\<name>`, `/home/<name>`), and no emails or tokens in examples.
4. Visually inspect generated SVGs (or validate XML well-formedness) so text never clips or overlaps.

## 6. Tune the standard when asked

When the user asks to adjust the README style (colors, badge style, tone, visual layout, or diagram rules):

- Update [the README standard](references/readme-standard.md) for suite-wide changes (and deliver through GitOps PR to `dev`), or `~/.ops/readme-standard.md` for machine-local tweaks.
- Keep this `SKILL.md` aligned if any workflow step changes.
