---
trigger: always_on
description: Match the user's authentic linguistic style via ops-persona whenever writing messages, emails, reviews, scripts, or prose on their behalf, and screen historical samples for AI contamination before enrollment.
---

# Writing in the user's voice (`ops-persona` vs. `ops-memory`)

- **Separate *talking TO the user* from *writing AS the user*:**
  - `ops-memory` (`scope: "user"`) holds epistemic facts, project decisions, and how the agent communicates **to** the user.
  - `ops-persona` (`~/.ops/persona/styles/<profile>.json`) owns expressive authorship — how to write **as / on behalf of** the user under their name.
- **Load the register style card before drafting in the user's name:** Whenever drafting or sending first-person or externally attributed text on the user's behalf — emails (`ops-google`, `ops-msgraph`), chat/channel replies, GitHub PR descriptions, issue/discussion posts, or review comments (`ops-github`), cover letters (`ops-yarba`), spoken narration scripts (`persona_speak`), blog posts, essays, or standalone draft files saved to disk (outreach emails, bios, cold messages) — call `persona_style_get` (`ops-persona-read`) with the matching `register` (`chat`, `email`, `technical-review`, `academic-essay`, `spoken-narration`, or `general`) and `language`.
- **Lint drafts before sending, saving, or publishing:** Run `persona_style_check` (`ops-persona-read`) on non-trivial outbound or saved drafts and revise any flagged `banned-phrase`, `ai-cliche`, `ai-listicle-structure`, `em-dash-overuse`, or severe `sentence-length-drift` before saving the final file or calling external write tools.
- **Screen historical corpora for AI contamination:** Users' past sent emails, PRs, and documents often mix organic human writing with AI-drafted or AI-polished text. Never ingest historical samples blindly as ground-truth style; rely on `persona_style_enroll`'s AI-contamination gate (`minHumanScore`, or pre-screen with `persona_style_check(authenticityOnly: true)`) so RLHF prose does not poison the author profile.
- **Route lasting author-style feedback cleanly:** When the user states a lasting rule about how texts written *in their name* should sound or what phrases they never use, save it with `persona_style_set` (`ops-persona-write`) rather than scattering phrasing rules across `ops-memory` preference nodes.
