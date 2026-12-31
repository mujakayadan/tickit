import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { clearPersonaEnvCache } from "../plugins/ops-persona/env.ts";
import { callTool, toolsForTier } from "../plugins/ops-persona/lib/core/mcp-server.ts";
import personaProvider from "../plugins/ops-persona/provider.ts";
import {
  assessSampleAuthenticity,
  extractProseOnly,
  extractStyleMetrics,
} from "../plugins/ops-persona/style.ts";
import { getProfile, getStyleProfile } from "../plugins/ops-persona/vault.ts";

let workDir = "";
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "ops-persona-style-test-"));
  clearPersonaEnvCache();
  setEnv("OPS_HOME", join(workDir, "ops-home"));
  setEnv("OPS_PERSONA_DIR", workDir);
});

afterEach(() => {
  clearPersonaEnvCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe("ops-persona linguistic style & AI-contamination engine", () => {
  it("strips fenced code blocks, quoted replies, and email headers before stylometric extraction", () => {
    const raw = [
      "looks good overall. let's drop the extra retry wrapper before merging.",
      "",
      "```ts",
      "export function retry() { return 42; };",
      "```",
      "",
      "> Earlier quoted comment — with lots of em-dashes — and semicolons;",
      "On Mon, Dec 14, 2026 at 10:00 AM Alex <alex@example.com> wrote:",
      "I hope this email finds you well! Let's delve into the tapestry.",
    ].join("\n");

    const prose = extractProseOnly(raw);
    assert.ok(!prose.includes("export function"));
    assert.ok(!prose.includes("Earlier quoted"));
    assert.ok(!prose.includes("tapestry"));

    const metrics = extractStyleMetrics(raw);
    assert.equal(metrics.punctuationPer1kWords.emDash, 0);
    assert.equal(metrics.punctuationPer1kWords.semicolon, 0);
    assert.ok(metrics.casing.lowercaseSentenceStartRate > 0.5);
  });

  it("distinguishes organic human writing from AI-generated / RLHF-polished text", () => {
    const organicChat =
      "merged #308. now we need to refactor the plugin because the /mcp route is live. i am leaving the retry timeout to you — wait, no, keep it at 5s.";
    const organicEmail = [
      "Hi Alex,",
      "",
      "Quick update on the benchmark run. Latency dropped from 410ms to 95ms once we removed the N+1 lookup.",
      "Can you check the staging logs before tomorrow morning? If everything looks clean, let's ship it.",
      "",
      "Best,",
      "Casey",
    ].join("\n");

    const aiEmail = [
      "Hi Alex,",
      "",
      "I hope this email finds you well! Thank you for bringing this to my attention.",
      "It's worth noting that optimizing the pipeline plays a pivotal role in ensuring a seamless developer experience — and underscores the importance of our multifaceted architecture.",
      "",
      "- **Performance Optimization:** Seamlessly integrates caching across endpoints.",
      "- **Scalability & Reliability:** Fosters a robust and comprehensive foundation.",
      "- **Developer Velocity:** Not only reduces latency, but also empowers teams.",
      "",
      "In summary, please don't hesitate to reach out if you have any questions.",
    ].join("\n");

    const repChat = assessSampleAuthenticity(organicChat, { register: "chat" });
    const repEmail = assessSampleAuthenticity(organicEmail, { register: "email" });
    const repAi = assessSampleAuthenticity(aiEmail, { register: "email" });

    assert.equal(repChat.verdict, "accepted");
    assert.ok(repChat.humanScore >= 0.75);
    assert.equal(repEmail.verdict, "accepted");
    assert.ok(repEmail.humanScore >= 0.75);
    assert.equal(repAi.verdict, "rejected_ai");
    assert.ok(repAi.humanScore < 0.35);
    assert.ok(repAi.signals.some((s) => s.startsWith("ai-phrase:")));
    assert.ok(repAi.signals.some((s) => s.startsWith("bold-lead-listicle")));

    const agentIssueTemplate = [
      "## Summary",
      "Implement backend legal-document versioning and acceptance evidence.",
      "",
      "## Scope",
      "- Immutable legal document versions",
      "",
      "## Acceptance criteria",
      "- [ ] Migrations and models are idempotent and tested",
      "- [ ] Export covers all user-owned records",
    ].join("\n");
    const repTemplate = assessSampleAuthenticity(agentIssueTemplate, {
      register: "technical-review",
    });
    assert.notEqual(repTemplate.verdict, "accepted");
    assert.ok(repTemplate.signals.some((s) => s.startsWith("structured-spec-or-pr-template")));

    const agentChangelogComment = [
      "Resolved in PR #346 (squash-merged into dev), promoting to main via PR #344.",
      "",
      "### Implemented Tools",
      "- **ops-github_read:** List or search repository discussions.",
      "- **ops-github_write:** Resolve category to categoryId via GraphQL.",
    ].join("\n");
    const repAgentComment = assessSampleAuthenticity(agentChangelogComment, {
      register: "technical-review",
    });
    assert.notEqual(repAgentComment.verdict, "accepted");
    assert.ok(!repAgentComment.signals.includes("organic-lowercase-starts"));

    const nonContractingAnchor = extractStyleMetrics(
      "Hi Sam,\n\nI am glad you started the conversation. My calendar is full these days. It is an active week for my team, and I cannot pick up the phone during work hours. What do you think?\n\nBest regards,\n\nAlex",
    );
    const subtleModernAiReply =
      "Hi Sam, Thanks for following up and for offering to walk me through the platform. To save us both time, I want to be upfront—this isn't something I have a need for on my end, so I'll pass on setting up a call. Appreciate you reaching out, and wishing you a great start to the new year. Best regards, Alex";
    const repSubtleAi = assessSampleAuthenticity(subtleModernAiReply, {
      register: "email",
      anchorMetrics: nonContractingAnchor,
    });
    assert.equal(repSubtleAi.verdict, "rejected_ai");
    assert.ok(repSubtleAi.signals.includes("anchor-mismatch:unexpected-em-dash"));
    assert.ok(repSubtleAi.signals.includes("anchor-mismatch:elevated-contractions"));
  });

  it("enrolls organic multi-register samples, rejects AI-contaminated samples, scrubs PII/secrets, and compiles register cards", async () => {
    const readTools = toolsForTier(personaProvider, "read");
    const writeTools = toolsForTier(personaProvider, "write");

    const sampleFile = join(workDir, "review-note.md");
    writeFileSync(
      sampleFile,
      "Good catch on the race condition. Split the worktree lock into its own helper and add a regression test. Contact reviewer@example.com or Bearer sk_secret_token_abcdefghijklmnopqrstuvwxyz12345 if blocked.",
      "utf8",
    );

    await assert.rejects(
      () =>
        callTool(personaProvider, writeTools, "persona_style_enroll", {
          samples: [{ text: "short sample" }],
          consentConfirmed: false,
        }),
      /consentConfirmed=true/,
    );

    const enrolled = (await callTool(personaProvider, writeTools, "persona_style_enroll", {
      profile: "default",
      consentConfirmed: true,
      samples: [
        {
          text: "agreed with all, full go ahead. check the open reports when CI finishes.",
          register: "chat",
          intent: "Approve plan and ask for report follow-up",
        },
        {
          path: sampleFile,
          register: "technical-review",
          intent: "Request helper extraction and test in code review",
        },
        {
          text: "Hi Sam,\n\nSharing the updated draft before Friday's deadline. Let me know if section 3 needs tighter numbers.\n\nBest,\nJordan",
          register: "email",
        },
        {
          text: "I hope this email finds you well! Let's delve into the rich tapestry of this pivotal milestone. It's worth noting that:\n- **Key Point:** Meticulously crafted.\n- **Next Step:** Please don't hesitate to reach out.",
          register: "email",
          sourceLabel: "ai-drafted-email",
        },
      ],
    })) as {
      audit: {
        totalSubmitted: number;
        acceptedCount: number;
        rejectedAiCount: number;
      };
    };

    assert.equal(enrolled.audit.totalSubmitted, 4);
    assert.equal(enrolled.audit.acceptedCount, 3);
    assert.equal(enrolled.audit.rejectedAiCount, 1);

    const storedStyle = getStyleProfile("default");
    assert.ok(storedStyle);
    assert.equal(storedStyle.exemplars.length, 3);
    for (const ex of storedStyle.exemplars) {
      assert.ok(!ex.text.includes("reviewer@example.com"));
      assert.ok(!ex.text.includes("sk_secret_token_abcdefghijklmnopqrstuvwxyz12345"));
      assert.ok(!ex.text.includes("rich tapestry"));
    }

    const storedProfile = getProfile("default");
    assert.equal(storedProfile?.style?.acceptedSampleCount, 3);

    await callTool(personaProvider, writeTools, "persona_style_set", {
      profile: "default",
      summaryDirection: "Direct, concise, zero throat-clearing, concrete technical nouns.",
      bannedPhrases: ["game-changer", "synergy"],
      register: "email",
      signOffs: ["Best,"],
    });

    const cardOut = (await callTool(personaProvider, readTools, "persona_style_get", {
      profile: "default",
      register: "email",
    })) as { enrolled: boolean; card: string };
    assert.equal(cardOut.enrolled, true);
    assert.ok(cardOut.card.includes("Direct, concise, zero throat-clearing"));
    assert.ok(cardOut.card.includes("game-changer"));
    assert.ok(cardOut.card.includes("Sign-offs: Best,"));

    const badDraft = (await callTool(personaProvider, readTools, "persona_style_check", {
      profile: "default",
      register: "email",
      text: "I hope this email finds you well! This architecture is a total game-changer — and it's worth noting that we delve deeply into every layer.",
    })) as { pass: boolean; alignmentScore: number; issues: { code: string }[] };

    assert.equal(badDraft.pass, false);
    assert.ok(badDraft.alignmentScore < 60);
    assert.ok(badDraft.issues.some((i) => i.code === "banned-phrase"));
    assert.ok(badDraft.issues.some((i) => i.code === "ai-cliche"));

    const goodDraft = (await callTool(personaProvider, readTools, "persona_style_check", {
      profile: "default",
      register: "email",
      text: "Hi Sam,\n\nPushed the worktree fix to dev. Check the CI run when you have a minute.\n\nBest,",
    })) as { pass: boolean; alignmentScore: number };

    assert.equal(goodDraft.pass, true);
    assert.ok(goodDraft.alignmentScore >= 85);
  });

  it("supports standalone authenticityOnly screening before any profile is enrolled", async () => {
    const readTools = toolsForTier(personaProvider, "read");
    const unenrolledCard = (await callTool(personaProvider, readTools, "persona_style_get", {
      register: "chat",
    })) as { enrolled: boolean; card: string };
    assert.equal(unenrolledCard.enrolled, false);

    const screen = (await callTool(personaProvider, readTools, "persona_style_check", {
      authenticityOnly: true,
      register: "email",
      text: "Certainly! I hope this message finds you well. Let's dive right in and delve into the multifaceted landscape.",
    })) as { authenticity: { verdict: string; humanScore: number } };
    assert.equal(screen.authenticity.verdict, "rejected_ai");
    assert.ok(screen.authenticity.humanScore < 0.4);
  });

  it("scrubs international/Turkish PII, anonymizes Unicode greetings, enforces modality consent, and blocks secret-field/JWT leaks", async () => {
    const writeTools = toolsForTier(personaProvider, "write");

    await callTool(personaProvider, writeTools, "persona_profile_set", {
      name: "voice-only",
      consentConfirmed: true,
      direction: "Presenter profile",
    });

    await assert.rejects(
      () =>
        callTool(personaProvider, writeTools, "persona_style_set", {
          profile: "voice-only",
          consentConfirmed: false,
          directives: ["Keep sentences concise."],
        }),
      /consentConfirmed=true/,
    );

    await assert.rejects(
      () =>
        callTool(personaProvider, writeTools, "persona_style_set", {
          profile: "voice-only",
          consentConfirmed: true,
          directives: ['Use api_key="supersecretvalue123" in examples'],
        }),
      /credentials/,
    );

    await callTool(personaProvider, writeTools, "persona_style_enroll", {
      profile: "bilingual",
      consentConfirmed: true,
      samples: [
        {
          text: "Merhaba Çağrı,\n\nToplantı notlarını paylaştım. Sorun olursa +90 532 555 44 33 veya cagri.test@example.com.tr üzerinden yazabilirsin.\n\nSelamlar,\nAli",
          register: "email",
          intent: "Reply to cagri.test@example.com.tr\nwith meeting notes",
        },
      ],
    });

    const trStyle = getStyleProfile("bilingual");
    assert.ok(trStyle);
    assert.deepEqual(trStyle.registers.email?.greetings, ["Merhaba <Name>,"]);
    assert.equal(trStyle.exemplars.length, 1);
    assert.ok(!trStyle.exemplars[0]?.text.includes("532 555"));
    assert.ok(!trStyle.exemplars[0]?.text.includes("cagri.test@example.com.tr"));
    assert.ok(!trStyle.exemplars[0]?.intent?.includes("cagri.test@example.com.tr"));
    assert.ok(!trStyle.exemplars[0]?.intent?.includes("\n"));
  });
});
