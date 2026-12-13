# README standard

Editable baseline for `readme-authoring`. Tune any setting or rule here to update how READMEs are written across projects, or override locally in `~/.ops/readme-standard.md`.

## Tunable profile

| Knob | Default | Notes |
| --- | --- | --- |
| `audience` | `human-visitor` | Write to convince and onboard a human developer in 10 seconds, not as an agent spec |
| `hero_visual` | `docs/assets/hero.svg` | Custom SVG hero banner (`960x260` or `960x280`) with centered quick-nav and badges |
| `badge_style` | `for-the-badge` | Shields.io `?style=for-the-badge` chips (4 to 6 honest signals, including GitHub Stars) |
| `accent_color` | `FE428E` | Primary accent hex (brand/highlight chips and SVG accents) |
| `dark_color` | `1A1B27` | Slate card/badge color (`#0D1117` / `#161B22` canvas for dark-card SVGs) |
| `neutral_color` | `181717` | Charcoal badge color (GitHub, runtime, CLI) |
| `highlight_color` | `30A2FF` | Cyan highlight for secondary callouts and SVG connectors |
| `tone` | `friendly-convincing` | Warm, crisp, outcome-driven, zero em-dashes, zero hollow marketing buzzwords |
| `no_em_dashes` | `true` | Never use em-dashes or en-dashes in prose; use commas, colons, or short sentences |
| `card_grid` | `2-column` | HTML `<table>` with `width="50%" valign="top"` focused on user outcomes (no `src/*.ts` clutter) |
| `diagrams` | `custom-svg` | Crisp vector SVGs in `docs/assets/*.svg` instead of raw Mermaid; TikZ only for scientific/math figures |
| `benchmarks` | `measured-with-chart` | Include a real measured benchmark table + `docs/assets/benchmarks.svg` chart when performance/size/tokens matter |
| `star_cta` | `true` | End with a friendly Star CTA callout + live GitHub Stars badge in the hero |

## Voice and style

- **Write for humans, not agents.** Lead with the problem a developer actually feels and the concrete payoff. Avoid dumping internal filenames (`src/frontmatter.ts`) or 12-flag CLI reference walls above the fold. Put exhaustive matrices and full flag references inside collapsible `<details>` blocks.
- **Sound natural, clear, and convincing.** Write like an engineer demoing a tool they are genuinely proud of. Skip hollow buzzwords ("seamlessly empowers", "next-generation", "cutting-edge", "robust and scalable"). Use concrete verbs, real numbers, and real examples.
- **No em-dashes.** Never use `—` or `–` in sentences, taglines, or list items (not even for empty table cells; use `-` or `n/a` instead). Use commas, periods, colons, or parentheses.
- **Bold lead-ins for scannable bullets.** Write `- **Zero runtime deps.** Built on Node 24 built-ins only.` rather than flat unanchored bullets.
- **Current state only.** Describe how the code works right now. No history narration ("previously", "replaced", "no longer"), migration essays, or roadmap promises.

## Hero block template

```html
<p align="center">
  <img src="docs/assets/hero.svg" alt="project-name banner" width="100%" />
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick Start</strong></a> ·
  <a href="#features"><strong>Features</strong></a> ·
  <a href="#architecture"><strong>Architecture</strong></a> ·
  <a href="#benchmarks"><strong>Benchmarks</strong></a> ·
  <a href="https://github.com/<owner>/<repo>"><strong>Star on GitHub</strong></a>
</p>

<p align="center">
  <a href="https://github.com/<owner>/<repo>/stargazers">
    <img src="https://img.shields.io/github/stars/<owner>/<repo>?style=for-the-badge&color=FE428E&logo=github" alt="GitHub Stars" />
  </a>
  <img src="https://img.shields.io/badge/Node-%3E%3D24-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-1A1B27?style=for-the-badge" alt="MIT License" />
  </a>
</p>
```

Follow the hero with a `---` divider and a punchy 2 to 3 sentence hook explaining the pain and the payoff in plain terms.

## Fancy custom SVG diagrams (`docs/assets/*.svg`)

Avoid raw Mermaid blocks in public READMEs (GitHub's default Mermaid styling looks cramped and generic). Instead, author clean, self-contained vector SVGs under `docs/assets/`:

- **Canvas & theme:** Dark card background (`#0D1117` with `#161B22` elevated cards and `#30363D` 1px borders, `rx="16"` outer frame) so the diagram looks crisp on both GitHub light mode and dark mode.
- **Palette:** Match the hero palette (`#30A2FF` cyan, `#FE428E` pink/magenta, `#3FB950` green, `#A371F7` purple, `#F0F6FC` primary text, `#8B949E` secondary text).
- **Typography:** `font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"` for labels and `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` for code pills.
- **Craft:** Subtle dot/grid background or soft radial glow, clean Bezier paths with arrowheads, generous padding so text never clips, and valid standalone XML (`xmlns="http://www.w3.org/2000/svg"`, explicit `viewBox`).
- **Zero external dependencies:** Never reference external fonts, CDNs, or scripts inside SVGs (GitHub strips them).

## Structure patterns

### 1. 30-Second Quick Start

Put 3 to 5 short, copy-pasteable commands near the top so a visitor can try the tool immediately. Use neutral placeholders (`~/code/app`, `<owner>/<repo>`, `example.com`), never personal paths or secrets. Tuck exhaustive CLI flag tables into `<details>`.

### 2. Outcome-driven Feature Cards

Use a 2-column HTML grid (2, 4, or 6 cards) describing what the user gets, not internal module paths:

```html
<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Feature title</h3>
      <p>Two crisp sentences explaining what it solves and why you'll love it.</p>
    </td>
    <td width="50%" valign="top">
      <h3>Second feature</h3>
      <p>Concrete benefit with exact capability names and zero fluff.</p>
    </td>
  </tr>
</table>
```

### 3. Visual Architecture & Benchmarks

- Embed `docs/assets/architecture.svg` (`width="100%"`) under `## Architecture` with a 3-bullet human summary underneath.
- When latency, startup time, bundle size, or token reduction matters, embed `docs/assets/benchmarks.svg` alongside a compact table stating the exact measured numbers and how to reproduce them. Never fabricate numbers.

### 4. Star CTA

Close the README with a warm, concise Star callout:

```markdown
---

<p align="center">
  <strong>If this project saved you time, consider giving it a star on GitHub!</strong><br/>
  It helps other developers discover the project and keeps development going.
</p>
```
