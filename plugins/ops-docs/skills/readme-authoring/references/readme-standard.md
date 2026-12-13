# README standard

A visitor should understand the payoff in ten seconds and find a useful first action without scrolling through a manual. Optimize for understanding before length. Trim implementation detail first. Keep the evidence a visitor needs to decide whether to try the project.

## What belongs on the page

- **A recognizable opening.** Start with a situation the reader recognizes. Name the friction, the outcome, and the mechanism that makes this project worth choosing. Show the difference with a worked example.
- **Visible capabilities.** For a broad product, pick four to six distinct jobs that show its range. Pair each with an example prompt, result, or artifact. Group by what people accomplish. A single demo can anchor the page, but a visitor should see the breadth without clicking away.
- **Evidence.** Show a real output, a visual walkthrough, or a relevant benchmark. Include measured results when available, label the scope and units, and link to the environment and reproduction steps. A chart helps when comparing several values.
- **One first success.** Offer a copyable prompt, command, or small example. Include essential prerequisites, expected results, and any approvals or restarts. Promise a time only if verified.
- **A way deeper.** Link directly to a few high-value destinations using labels that tell readers what they will find. Reuse the existing docs structure.

These are reader needs. A single example can meet several at once. Close public GitHub READMEs with a short, friendly invitation to star the project. Skip repeated pitches and generic praise.

## Growth test

Imagine the next plugin, provider, adapter, or package lands tomorrow. Would you have to change the README, a badge, or the hero? If so, move the inventory or count to its maintained source. Revisit the landing page when the audience, payoff, or first action changes.

| Reader task | Best home |
| --- | --- |
| Decide whether to try the project | README with the problem, distinctive capabilities, examples, and evidence |
| Compare integrations or supported environments | Catalog or compatibility guide |
| Install for a specific platform | Setup guide |
| Look up commands, flags, or settings | Reference guide or generated CLI help |
| Understand internals or contribute | Architecture or contributor guide |
| Follow agent-specific procedures | AGENTS.md or a skill |

Skip repository trees by default. Keep one only in contributor docs when it explains a non-obvious boundary. Move lengthy details to linked pages even if they fit inside a collapsed section. Preserve useful information and fix cross-links in the same change.

## Visual design

Create a visual that shows the product at work. For flows, draw a polished custom SVG with clear paths, labeled decisions, and a consistent palette. Keep raw Mermaid in technical guides unless requested. A screenshot, example, or custom banner can carry the opening. Use whitespace and readable type. Add badges only for useful signals and cards only when they help readers compare choices.

For custom vectors, use self-contained SVGs in `docs/assets/` with a viewBox, system fonts, strong contrast, and accessible descriptions. Check light and dark backgrounds and mobile scaling. Keep essential information in readable Markdown. Avoid external resources and scripts.

Use architecture diagrams or benchmark charts when they explain a deciding benefit. Link to detailed design notes or reproducible measurements, including command and environment. Never fabricate numbers.

## Voice

Write in the present tense, as a teammate explaining a useful tool. Prefer short sentences, specific outcomes, and plain language. Avoid em dashes, buzzwords, release history, and unsupported superlatives.
