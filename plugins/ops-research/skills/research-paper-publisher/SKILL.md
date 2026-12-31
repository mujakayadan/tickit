---
name: research-paper-publisher
description: End-to-end workflow for authoring, illustrating, verifying, publishing to a personal blog/papers repository, and archiving research papers with a Zenodo DOI via ops-research, ops-latex, ops-mermaid, and ops-zenodo.
---

# Research Paper Publisher

Use this skill when taking a research paper from initial draft to compiled PDF, blog publication, and permanent DOI archival on Zenodo.

## 0. Resolve Author & Repository Context Dynamically

Never hardcode a personal name, handle, affiliation, ORCID, or local directory path. Resolve identity and target repositories at runtime in this order:

1. **`ops-memory`** (`memory_search` / `memory_query` in `user` scope) for the author's display name, affiliation, ORCID, blog repo, and papers repo.
2. **`ops-yarba`** (`yarba_portfolio` when enabled) for portfolio/profile metadata.
3. **Git / GitHub** (`git config user.name`, `github_whoami`, and `ops-fs` `fs_search` to locate local `papers` / `blog` checkouts).
4. **Ask the user** for any value still missing (or when co-authors are specified).

## 1. Authoring Standards

- **Prose & structure:** Write crisp, publication-grade academic prose with clear thesis framing, explicit assumptions, reproducible methodology, and quantitative evaluation. Avoid filler, hand-waving, or unsupported superlatives.
- **Section pacing:** Keep sections balanced (`Abstract`, `Introduction`, `Related Work` / `Background`, `Methodology` / `Theory`, `Experiments` / `Evaluation`, `Discussion` & `Limitations`, `Conclusion`, `References`). Use `\paragraph{}` or `\subsection{}` to break dense blocks every 2–3 paragraphs.
- **LaTeX2e compatibility:**
  - Call `latex_status` first to verify installed `.sty` packages (`cleveref`, `amsthm`, `booktabs`, `hyperref`, `microtype`, `siunitx`, `forest`); when an optional package is `false`, either ask the user to run the surfaced `install` command or use core LaTeX2e (`Section~\ref{...}`, core `\newtheorem` + `\newenvironment{proof}`).
  - Author standard LaTeX2e in `main.tex` with `\title{}`, `\author{}`, `\begin{abstract}...\end{abstract}`, `\section{}`, `\subsection{}`, `\subsubsection{}`.
  - Keep custom macros simple (`\newcommand{\foo}{...}` with zero arguments) so downstream LaTeX AST importers expand them cleanly.
  - Use standard environments: `figure`, `table` (`tabular`), `equation`/`align`, `itemize`/`enumerate`, and `forest` for trees.
  - Place bibliography entries in `refs.bib` and cite with `\cite{key}` or `\citep{key}`.
  - Include figures via `\includegraphics{figures/<name>}` (compile standalone `tikzpicture` diagrams to PDF/PNG first rather than embedding raw TikZ inline if a blog importer parses `main.tex`).

## 1B. Claim-Status Taxonomy, Formal Verification & Empirical Hygiene

Classify every substantive technical claim in the manuscript under one of five explicit statuses and match the LaTeX environment to its proof standard:

| Claim Status | Definition | Allowed LaTeX Environments | Required Evidence |
| :--- | :--- | :--- | :--- |
| `formal` | Machine-checked proof in a formal proof assistant (Lean 4 / Mathlib). | `Theorem`, `Lemma`, `Proposition`, `Corollary` | Passing `lake build` artifact with zero `sorry` and zero custom `axiom`, linked to the exact theorem identifier. |
| `derived` | Complete, step-by-step on-paper mathematical proof with all premises stated. | `Theorem`, `Lemma`, `Proposition`, `Corollary` | Complete `\begin{proof}...\end{proof}` in the main text or appendix citing every invoked `assumption` or prior lemma. |
| `assumption` | Explicit modeling premise, regularity condition, or threat-model boundary. | `Assumption`, `Definition`, `Condition` | Precise scope statement and discussion of when the premise holds or fails. |
| `observational` | Empirical or benchmark finding bounded by tested datasets, hardware, and seeds. | `Observation`, `Finding` (or prose + table/figure) | Documented experiment arms, baselines, ablations, seeds/confidence intervals, and exact reproduction command. |
| `conjecture` | Plausible, falsifiable statement lacking a complete proof. | `Conjecture`, `Hypothesis` | Explicit statement of what remains unproven and any supporting special cases or counterexample bounds. |

### Manuscript Environment Hygiene

- **Strict `Theorem` boundary:** Reserve `Theorem`, `Lemma`, `Proposition`, and `Corollary` strictly for claims with `formal` or `derived` status backed by a complete machine-checked or on-paper proof. Never wrap heuristic arguments, empirical trends, proof sketches, or unverified formulas in `Theorem`; use `Hypothesis`, `Conjecture`, `Observation`, or `Assumption` instead.

### Optional Lean 4 + Mathlib Verification Workflow (for Formalizable Claims)

When a paper contains formalizable mathematical, algorithmic, or protocol claims (and the user wants machine-checked verification or the repository includes Lean proofs):

1. **Pin toolchain and Mathlib:** Place the Lean project in `formal/` (or repo root) with an exact `lean-toolchain` file (e.g., `leanprover/lean4:v4.x.y`) and a pinned Mathlib revision in `lakefile.toml` / `lakefile.lean` plus committed `lake-manifest.json`.
2. **Zero `sorry` / custom `axiom` policy:** Every theorem cited as `formal` in `main.tex` must compile cleanly under `lake build` with zero `sorry`, zero `admit`, and zero user-declared `axiom` declarations (verify standard axioms via `#print axioms <theorem_name>`).
3. **SHA-pinned CI verification job:** Enforce verification in GitHub Actions using full-commit-SHA-pinned actions:
   ```yaml
   lean-verify:
     runs-on: ubuntu-latest
     permissions:
       contents: read
     steps:
       - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
       - uses: leanprover/lean-action@841eaf6e2f0625d0822542fb7d8c2ebde453927c # v1.8.0
         with:
           lake-package-directory: formal
   ```

### Experiment Arms Documentation Standard (for `observational` Claims)

Every empirical or benchmark claim must document its experimental design reproducibly in the manuscript and repository:

- **Control / baseline arms:** Named baseline implementations, versions, and hyperparameter parity rules.
- **Treatment & ablation arms:** Each modified factor isolated as an explicit arm so gains are attributable rather than bundled.
- **Statistical reporting:** Trial count / random seeds, central tendency, and dispersion (95% confidence intervals, standard error, or quantiles) across identical hardware/load conditions.
- **Exact reproduction command:** Copy-pasteable command(s), dataset/fixture identifier, and commit/config path producing the table or figure in `paper/figures/`.

## 2. Literature & Citation Verification

- **Zero invented citations:** Every `\cite{...}` key must correspond to a verified entry in `refs.bib`.
- **Grounded search:** Use `ops-research` (`research-workflow` skill) or `scientific-literature` to search OpenAlex, arXiv, and Semantic Scholar, resolve real identifiers (DOI, arXiv ID, S2 ID), and append verified BibTeX entries to `refs.bib`.
- **Cross-check before compile:** Confirm every `\cite{key}` in `main.tex` exists in `refs.bib`, and compile with `ops-latex` (`latex-documents`) until zero undefined citations remain.

## 3. Visuals, Charts, Graphics & Cover Page

Export high-resolution PNG (`>= 220 DPI`) or vector PDF into `figures/`:

| Asset Type | Tool / Skill | Output & Integration |
| :--- | :--- | :--- |
| **System / architecture / math diagrams** | `ops-latex` (`latex-diagrams`, TikZ standalone) | Compile standalone `.tex` without `--shell-escape`, export `.pdf`/`.png` to `figures/`, include via `\includegraphics`. |
| **Flowcharts & sequence diagrams** | `ops-mermaid` (`mermaid-diagrams`) | Render `.mmd` to `.png`/`.svg` for `figures/`. |
| **Data plots & empirical charts** | Python (`matplotlib` / `seaborn`) | Save deterministic scripts beside `figures/` and export crisp `.png`/`.pdf` with legible axis labels and colorblind-safe palettes. |
| **Conceptual illustrations & cover art** | `image-generator` / `generate_image` | Generate clean raster artwork in `figures/` for conceptual figures or cover thumbnails. |
| **Cover / title page styling** | LaTeX2e (`main.tex`) | Use clean academic title block (`\maketitle`, optional `orcidlink` / affiliation note, `abstract`, and `Index Terms`) or `\begin{titlepage}` while keeping `\title{}` and `\begin{abstract}` parseable. |

## 4. Blog & Repository Publication

Choose the layout based on whether the paper is standalone or backed by a code repository:

### A. Standalone paper (`<papers-repo>/papers/<slug>/`)

1. Place `main.tex`, `refs.bib`, `figures/`, compiled `main.pdf`, and `meta.json`:
   ```json
   {
     "title": "Full Paper Title",
     "subtitle": "Concise subtitle",
     "date": "YYYY-MM-DD",
     "tags": ["Tag1", "Tag2"],
     "authors": ["<Author Name>"],
     "repoUrl": "https://github.com/<owner>/<papers-repo>",
     "bibtexKey": "<surname><year><slug>",
     "doi": "10.5281/zenodo.XXXXXXX"
   }
   ```
   *(Omit `"doi"` until minted in Step 5.)*
2. Deliver via PR / branch rules (`gitops-workflow`); `.github/workflows/notify-blog.yml` triggers the blog update once merged.

### B. Code-backed repository (`<repo>/paper/`)

1. Place `main.tex`, `refs.bib`, `figures/`, and `main.pdf` inside `paper/`.
2. Wire `.github/workflows/notify-blog.yml` to the blog repo's reusable `notify-paper-updated.yml` workflow and register the entry in the blog importer.

### C. Local verification in the blog repository

```bash
pnpm run import:papers
pnpm test
pnpm run check
```

## 5. Zenodo Archival & Metadata Maintenance (`ops-zenodo` MCP First)

- **Always use `ops-zenodo` MCP tools first** (`zenodo-archival` skill) instead of direct `curl`, PowerShell `Invoke-RestMethod`, or ad-hoc `node -e "fetch(...)"` calls. `ops-zenodo` enforces 1,500 ms spacing, `X-RateLimit-*` backoff, and zero-retry fail-fast on WAF `403` HTML challenges.
- **Keep `.github/workflows/publish-zenodo.yml` as the CI fallback** if Zenodo's WAF blocks a local IP.

1. **Verify token:** call `zenodo_status` (use `sandbox: true` for dry-run testing on `sandbox.zenodo.org`).
2. **Create draft with pre-reserved DOI:** call `zenodo_deposition_create` with `metadata` containing `prereserve_doi: true`, and pass the tool argument `formatLatex: true` (so titles render as clean Unicode and descriptions render as Zenodo-safe HTML instead of raw LaTeX).
3. **Stamp DOI & recompile PDF:** record the reserved `10.5281/zenodo.<id>` in `meta.json` and `main.tex`, recompile `main.pdf` so v1.0.0 embeds its permanent DOI, and upload via `zenodo_file_upload`.
4. **Publish (irreversible):** after user approval, call `zenodo_deposition_publish` to mint the permanent DOI.
5. **Account-wide metadata cleanup & updates (no new DOI):**
   - Audit all published records for raw LaTeX with `zenodo_audit_metadata`.
   - Preview (`dryRun: true`) and apply (`dryRun: false`) clean metadata across one or more published records via `zenodo_update_published_metadata` (runs `edit -> PUT -> publish` automatically).
   - For a new PDF/artifact version, call `zenodo_deposition_newversion` (preserving the permanent Concept DOI).
