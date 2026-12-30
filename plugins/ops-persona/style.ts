import { createHash } from "node:crypto";
import { findSecrets, redact } from "./lib/core/redact.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";
import type {
  PersonaProfile,
  PersonaStyleProfile,
  PersonaStyleSummary,
  RegisterStyleOverlay,
  SampleAuthenticityReport,
  SampleAuthenticityVerdict,
  StyleExemplar,
  StyleMetrics,
  StyleRegister,
} from "./types.ts";

export const DEFAULT_MIN_HUMAN_SCORE = 0.65;
const QUARANTINE_FLOOR = 0.45;
const MAX_STORED_EXEMPLARS = 24;
const MAX_EXEMPLAR_CHARS = 380;
const PRE_CHATGPT_CUTOFF_MS = Date.parse("2022-11-30T00:00:00.000Z");

const AI_CLICHE_PHRASES: readonly { label: string; re: RegExp; weight: number }[] = [
  {
    label: "i hope this email/message finds you well",
    re: /\bi hope this (?:email|message|note) finds you well\b/i,
    weight: 0.28,
  },
  {
    label: "please don't hesitate to reach out",
    re: /\bplease (?:do not|don't) hesitate to reach out\b/i,
    weight: 0.2,
  },
  {
    label: "thank you for bringing this to my attention",
    re: /\bthank you for bringing this to (?:my|our) attention\b/i,
    weight: 0.18,
  },
  {
    label: "it's worth noting that",
    re: /\bit(?:'s| is) worth (?:noting|mentioning|highlighting) that\b/i,
    weight: 0.22,
  },
  {
    label: "delve / delving",
    re: /\bdelv(?:e|es|ed|ing)\b/i,
    weight: 0.26,
  },
  {
    label: "tapestry / testament to",
    re: /\b(?:rich tapestry|tapestry of|testament to)\b/i,
    weight: 0.28,
  },
  {
    label: "underscores the importance",
    re: /\bunderscores? the (?:importance|need|significance|value)\b/i,
    weight: 0.24,
  },
  {
    label: "pivotal / multifaceted / meticulously",
    re: /\b(?:pivotal role|multifaceted|meticulously|seamlessly integrat)/i,
    weight: 0.22,
  },
  {
    label: "at its core / in essence",
    re: /\b(?:at its core,|in essence,|in today's fast-paced)\b/i,
    weight: 0.2,
  },
  {
    label: "not only ... but also",
    re: /\bnot only\b[^.?!]{3,80}\bbut also\b/i,
    weight: 0.14,
  },
  {
    label: "let's dive in / here's a breakdown",
    re: /\b(?:let's dive (?:right )?in|here(?:'s| is) a (?:quick )?(?:breakdown|overview|summary of))\b/i,
    weight: 0.24,
  },
  {
    label: "great question / certainly / absolutely opener",
    re: /^\s*(?:great question!|certainly!|absolutely!|of course! here)/i,
    weight: 0.3,
  },
  {
    label: "in conclusion / to summarize",
    re: /(?:^|\n)[ \t]*(?:in conclusion,|to summarize,|in summary,|key takeaways:)/i,
    weight: 0.18,
  },
  {
    label: "moreover / furthermore transition stack",
    re: /\b(?:moreover,|furthermore,|additionally,)\b[\s\S]{10,400}\b(?:moreover,|furthermore,|additionally,)\b/i,
    weight: 0.18,
  },
  {
    label: "to save us both time / want to be upfront",
    re: /\b(?:to save us both time|i want to be upfront[ \t]*[—,-])/i,
    weight: 0.28,
  },
  {
    label: "right in my wheelhouse",
    re: /\bright in (?:my|our) wheelhouse\b/i,
    weight: 0.26,
  },
  {
    label: "appreciate you reaching out + wishing you",
    re: /\bappreciate you reaching out,? and wishing you\b/i,
    weight: 0.22,
  },
];

const HEDGE_WORDS = new Set([
  "perhaps",
  "somewhat",
  "arguably",
  "potentially",
  "seemingly",
  "generally",
  "typically",
  "essentially",
  "basically",
  "slightly",
  "fairly",
  "relatively",
]);

const DIRECT_OPENERS =
  /^(?:let's|lets|please|check|run|fix|merge|ship|use|drop|keep|remove|update|yes|no|agreed|looks good|lgtm|can we|why|what)\b/i;

const TURKISH_HINT_RE =
  /[ğüşöçıİ]|(?:\b(?:ve|bir|için|ama|değil|gibi|olarak|daha|çok|var|yok|ben|biz|bu|şu)\b)/i;

const EMAIL_PII_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9_%+-]{1,64}(?:\.[A-Za-z0-9_%+-]{1,64}){0,8}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}\b/g;
const PHONE_PII_RE =
  /(?:\+\d{8,15}|\+\d{1,3}(?:[ \t.-]\(?\d{2,4}\)?){2,4}|\(?\d{3}\)?[ \t.-]\d{3}[ \t.-]\d{4})\b/g;
const BOLD_LEAD_BULLET_RE =
  /^[ \t]*(?:[-*•]|\d+\.)[ \t]+\*\*[^*\n]{2,60}?(?::\*\*|\*\*[ \t]*[-—:])/gm;

function countBoldLeadBullets(prose: string): number {
  return (prose.match(BOLD_LEAD_BULLET_RE) ?? []).length;
}

function scrubPiiAndWhitespace(text: string): string {
  return redact(text)
    .replace(EMAIL_PII_RE, "[EMAIL]")
    .replace(PHONE_PII_RE, "[PHONE]")
    .replace(/\s+/g, " ")
    .trim();
}

export interface StyleSampleInput {
  text: string;
  register?: StyleRegister | undefined;
  language?: string | undefined;
  intent?: string | undefined;
  createdAt?: string | undefined;
  trustedHuman?: boolean | undefined;
  sourceLabel?: string | undefined;
}

export interface EnrolledSampleAudit {
  index: number;
  sourceLabel?: string | undefined;
  register: StyleRegister;
  language: string;
  authenticity: SampleAuthenticityReport;
}

export interface StyleEnrollOptions {
  profile: string;
  existing?: PersonaStyleProfile | null | undefined;
  samples: StyleSampleInput[];
  minHumanScore?: number | undefined;
  mode?: "merge" | "replace" | undefined;
  redactSecrets?: boolean | undefined;
  now?: string | undefined;
}

export interface StyleEnrollResult {
  styleProfile: PersonaStyleProfile;
  summary: PersonaStyleSummary;
  audit: {
    totalSubmitted: number;
    acceptedCount: number;
    quarantinedCount: number;
    rejectedAiCount: number;
    minHumanScore: number;
    samples: EnrolledSampleAudit[];
  };
}

export interface StyleIssue {
  code:
    | "banned-phrase"
    | "ai-cliche"
    | "ai-listicle-structure"
    | "em-dash-overuse"
    | "sentence-length-drift"
    | "low-burstiness"
    | "excessive-hedging";
  severity: "warn" | "error";
  message: string;
  match?: string | undefined;
}

export interface StyleCheckResult {
  profile?: string | undefined;
  register: StyleRegister;
  language: string;
  alignmentScore: number;
  pass: boolean;
  authenticity: SampleAuthenticityReport;
  metrics: StyleMetrics;
  issues: StyleIssue[];
  suggestions: string[];
}

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function detectLanguage(text: string): string {
  if (TURKISH_HINT_RE.test(text)) return "tr";
  return "en";
}

export function normalizeLanguage(lang: string | undefined, fallbackText: string): string {
  if (lang) {
    const clean = lang.trim().toLowerCase();
    if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(clean)) {
      return clean.slice(0, 2);
    }
  }
  return detectLanguage(fallbackText);
}

const BARE_EMAIL_LINE_RE =
  /^[A-Za-z0-9_%+-]{1,64}(?:\.[A-Za-z0-9_%+-]{1,64}){0,8}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}$/;

/**
 * Strip fenced code blocks, quoted reply chains, and email header blocks so
 * stylometric metrics reflect the author's prose rather than code or quoted peers.
 */
export function extractProseOnly(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n");
  text = text.replace(/```[\s\S]*?```/g, " ");
  text = text.replace(/~~~[\s\S]*?~~~/g, " ");
  text = text.replace(/`[^`\n]{1,120}`/g, "CODE_REF");
  text = text.replace(/<[^>]{1,200}>/g, " ");

  const lines = text.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^>/.test(trimmed)) continue;
    if (/^_{6,}$/.test(trimmed)) break;
    if (/^On .+ wrote:$/i.test(trimmed)) break;
    if (/^-{3,}\s*Original Message\s*-{3,}$/i.test(trimmed)) break;
    if (/^(?:From|Sent|To|Subject):\s+.+$/i.test(trimmed) && kept.length > 0) break;
    kept.push(line);
  }

  // Strip trailing email contact-card lines (bare URLs, phone numbers, email addresses).
  while (kept.length > 0) {
    const tail = (kept[kept.length - 1] ?? "").trim();
    if (!tail) {
      kept.pop();
      continue;
    }
    if (
      /^https?:\/\/\S+$/i.test(tail) ||
      BARE_EMAIL_LINE_RE.test(tail) ||
      /^\+?\d[\d \t().-]{7,}$/.test(tail)
    ) {
      kept.pop();
      continue;
    }
    break;
  }
  return kept.join("\n").trim();
}

export function sanitizeExemplarText(
  raw: string,
  options?: {
    allowSecretRedaction?: boolean | undefined;
    precomputedProse?: string | undefined;
  },
): string {
  const allowRedaction = options?.allowSecretRedaction ?? true;
  if (!allowRedaction && (findSecrets(raw).length > 0 || redact(raw) !== raw)) {
    const kinds = findSecrets(raw);
    throw new ToolError(
      `style sample contains credentials (${kinds.length > 0 ? kinds.join(", ") : "secret"})`,
    );
  }
  const prose = options?.precomputedProse ?? extractProseOnly(raw);
  const bounded =
    prose.length > MAX_EXEMPLAR_CHARS * 4 ? prose.slice(0, MAX_EXEMPLAR_CHARS * 4) : prose;
  let clean = scrubPiiAndWhitespace(bounded);
  if (clean.length > MAX_EXEMPLAR_CHARS) {
    clean = `${clean.slice(0, MAX_EXEMPLAR_CHARS - 1).trimEnd()}…`;
  }
  return clean;
}

const STANDALONE_SALUTATION_LINE_RE =
  /^[ \t]*(?:hi|hey|hello|dear|merhaba|selam|good (?:morning|afternoon|evening))(?:[ \t]+[\p{L}][\p{L}'’.-]{0,24}){0,3}[,!:]?[ \t]*$/gimu;
const STANDALONE_SIGNOFF_LINE_RE =
  /^[ \t]*(?:best|best regards|thanks|thank you|cheers|regards|kind regards|warm regards|sincerely|iyi çalışmalar|selamlar|teşekkürler)[,!]?[ \t]*(?:\n[ \t]*[\p{L}][\p{L}'’.-]{1,24}(?:[ \t]+[\p{L}][\p{L}'’.-]{1,24}){0,2}[ \t]*)*$/imu;

function splitSentences(prose: string): string[] {
  const withoutEnvelope = prose
    .replace(/^#{1,6}[ \t]+.*$/gm, " ")
    .replace(STANDALONE_SIGNOFF_LINE_RE, " ")
    .replace(STANDALONE_SALUTATION_LINE_RE, " ");
  const normalized = withoutEnvelope
    .replace(/\n{2,}/g, "\n")
    .split(/\n/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && /[\p{L}\p{N}]/u.test(s));
  return normalized;
}

function tokenizeWords(text: string): string[] {
  const matches = text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu);
  return matches ?? [];
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lo = sorted[base] ?? 0;
  const hi = sorted[base + 1] ?? lo;
  return lo + rest * (hi - lo);
}

function movingAverageTtr(words: readonly string[], windowSize = 50): number {
  if (words.length === 0) return 0;
  const lower = words.map((w) => w.toLowerCase());
  if (lower.length <= windowSize) {
    return new Set(lower).size / lower.length;
  }
  let total = 0;
  let windows = 0;
  for (let i = 0; i + windowSize <= lower.length; i += 10) {
    const slice = lower.slice(i, i + windowSize);
    total += new Set(slice).size / windowSize;
    windows++;
  }
  return windows > 0 ? total / windows : new Set(lower).size / lower.length;
}

export function extractStyleMetrics(
  rawText: string,
  sampleCount = 1,
  options?: { alreadyExtractedProse?: boolean | undefined },
): StyleMetrics {
  const prose = options?.alreadyExtractedProse ? rawText : extractProseOnly(rawText);
  const paragraphs = prose
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const sentences = splitSentences(prose);
  const allWords = tokenizeWords(prose);
  const wordCount = allWords.length;
  const sentenceWordCounts = sentences
    .map((s) => tokenizeWords(s).length)
    .filter((count) => count > 0);

  const sortedCounts = [...sentenceWordCounts].sort((a, b) => a - b);
  const nSent = sentenceWordCounts.length;
  const mean = nSent > 0 ? sentenceWordCounts.reduce((acc, c) => acc + c, 0) / nSent : 0;
  const variance =
    nSent > 1 ? sentenceWordCounts.reduce((acc, c) => acc + (c - mean) ** 2, 0) / nSent : 0;
  const stdDev = Math.sqrt(variance);
  const burstiness = mean + stdDev > 0 ? (stdDev - mean) / (stdDev + mean) : 0;
  const shortSentenceRate = nSent > 0 ? sentenceWordCounts.filter((c) => c <= 6).length / nSent : 0;

  const scale1k = wordCount > 0 ? 1000 / wordCount : 0;
  const scale100 = wordCount > 0 ? 100 / wordCount : 0;

  const countMatches = (re: RegExp): number => (prose.match(re) ?? []).length;

  let lowercaseStarts = 0;
  let alphaSentenceStarts = 0;
  let directOpeners = 0;
  for (const s of sentences) {
    // Skip markdown bullet headers (`- **tool_name:**`) so identifier slugs do not count as lowercase prose starts.
    if (/^(?:[-*•]|\d+\.)[ \t]+(?:\*\*|CODE_REF)/.test(s)) continue;
    const leadWord = s.match(/^["'‘“([ \t]*([\p{L}][\p{L}\p{N}_-]*)/u)?.[1];
    if (leadWord && !/[_-]/.test(leadWord) && leadWord !== "CODE_REF") {
      const firstAlpha = leadWord[0];
      if (firstAlpha) {
        alphaSentenceStarts++;
        if (firstAlpha === firstAlpha.toLowerCase() && firstAlpha !== firstAlpha.toUpperCase()) {
          lowercaseStarts++;
        }
      }
    }
    if (DIRECT_OPENERS.test(s)) directOpeners++;
  }

  let allCapsWords = 0;
  let contractions = 0;
  let hedges = 0;
  let firstPerson = 0;
  let totalChars = 0;

  for (const w of allWords) {
    totalChars += w.length;
    if (w !== "CODE_REF" && w.length >= 2 && w === w.toUpperCase() && /[A-Z]/.test(w)) {
      allCapsWords++;
    }
    if (/[\p{L}]['’][\p{L}]/u.test(w)) contractions++;
    const lw = w.toLowerCase();
    if (HEDGE_WORDS.has(lw)) hedges++;
    if (
      lw === "i" ||
      lw === "i'm" ||
      lw === "i’m" ||
      lw === "i've" ||
      lw === "my" ||
      lw === "ben"
    ) {
      firstPerson++;
    }
  }

  return {
    sampleCount,
    wordCount,
    sentenceCount: nSent,
    sentenceWords: {
      mean: round(mean, 2),
      stdDev: round(stdDev, 2),
      q25: round(quantile(sortedCounts, 0.25), 2),
      q50: round(quantile(sortedCounts, 0.5), 2),
      q75: round(quantile(sortedCounts, 0.75), 2),
      burstiness: round(burstiness, 3),
      shortSentenceRate: round(shortSentenceRate, 3),
    },
    avgWordLength: wordCount > 0 ? round(totalChars / wordCount, 2) : 0,
    lexicalDiversity: round(movingAverageTtr(allWords), 3),
    paragraphSentenceMean:
      paragraphs.length > 0 ? round(nSent / paragraphs.length, 2) : round(nSent, 2),
    punctuationPer1kWords: {
      emDash: round(countMatches(/—|--/g) * scale1k, 2),
      hyphenDash: round(countMatches(/\s-\s/g) * scale1k, 2),
      semicolon: round(countMatches(/;/g) * scale1k, 2),
      colon: round(countMatches(/:/g) * scale1k, 2),
      exclamation: round(countMatches(/!/g) * scale1k, 2),
      question: round(countMatches(/\?/g) * scale1k, 2),
      parentheses: round(countMatches(/\(/g) * scale1k, 2),
      ellipsis: round(countMatches(/\.{3}|…/g) * scale1k, 2),
    },
    casing: {
      lowercaseSentenceStartRate:
        alphaSentenceStarts > 0 ? round(lowercaseStarts / alphaSentenceStarts, 3) : 0,
      allCapsWordRate: wordCount > 0 ? round(allCapsWords / wordCount, 3) : 0,
    },
    contractionRatePer100Words: round(contractions * scale100, 2),
    directness: {
      hedgeRatePer100Words: round(hedges * scale100, 2),
      directOpenerRate: nSent > 0 ? round(directOpeners / nSent, 3) : 0,
      firstPersonSingularPer100Words: round(firstPerson * scale100, 2),
    },
  };
}

export function mergeStyleMetrics(a: StyleMetrics, b: StyleMetrics): StyleMetrics {
  if (a.wordCount === 0) return b;
  if (b.wordCount === 0) return a;

  const totalWords = a.wordCount + b.wordCount;
  const wA = a.wordCount / totalWords;
  const wB = b.wordCount / totalWords;

  const totalSent = a.sentenceCount + b.sentenceCount;
  const sA = totalSent > 0 ? a.sentenceCount / totalSent : 0.5;
  const sB = totalSent > 0 ? b.sentenceCount / totalSent : 0.5;

  const mean = a.sentenceWords.mean * sA + b.sentenceWords.mean * sB;
  const delta = b.sentenceWords.mean - a.sentenceWords.mean;
  const m2A = a.sentenceWords.stdDev ** 2 * a.sentenceCount;
  const m2B = b.sentenceWords.stdDev ** 2 * b.sentenceCount;
  const combinedVar =
    totalSent > 0
      ? (m2A + m2B + (delta ** 2 * a.sentenceCount * b.sentenceCount) / totalSent) / totalSent
      : 0;
  const stdDev = Math.sqrt(Math.max(0, combinedVar));
  const burstiness = mean + stdDev > 0 ? (stdDev - mean) / (stdDev + mean) : 0;

  return {
    sampleCount: a.sampleCount + b.sampleCount,
    wordCount: totalWords,
    sentenceCount: totalSent,
    sentenceWords: {
      mean: round(mean, 2),
      stdDev: round(stdDev, 2),
      q25: round(a.sentenceWords.q25 * sA + b.sentenceWords.q25 * sB, 2),
      q50: round(a.sentenceWords.q50 * sA + b.sentenceWords.q50 * sB, 2),
      q75: round(a.sentenceWords.q75 * sA + b.sentenceWords.q75 * sB, 2),
      burstiness: round(burstiness, 3),
      shortSentenceRate: round(
        a.sentenceWords.shortSentenceRate * sA + b.sentenceWords.shortSentenceRate * sB,
        3,
      ),
    },
    avgWordLength: round(a.avgWordLength * wA + b.avgWordLength * wB, 2),
    lexicalDiversity: round(a.lexicalDiversity * wA + b.lexicalDiversity * wB, 3),
    paragraphSentenceMean: round(a.paragraphSentenceMean * sA + b.paragraphSentenceMean * sB, 2),
    punctuationPer1kWords: {
      emDash: round(a.punctuationPer1kWords.emDash * wA + b.punctuationPer1kWords.emDash * wB, 2),
      hyphenDash: round(
        a.punctuationPer1kWords.hyphenDash * wA + b.punctuationPer1kWords.hyphenDash * wB,
        2,
      ),
      semicolon: round(
        a.punctuationPer1kWords.semicolon * wA + b.punctuationPer1kWords.semicolon * wB,
        2,
      ),
      colon: round(a.punctuationPer1kWords.colon * wA + b.punctuationPer1kWords.colon * wB, 2),
      exclamation: round(
        a.punctuationPer1kWords.exclamation * wA + b.punctuationPer1kWords.exclamation * wB,
        2,
      ),
      question: round(
        a.punctuationPer1kWords.question * wA + b.punctuationPer1kWords.question * wB,
        2,
      ),
      parentheses: round(
        a.punctuationPer1kWords.parentheses * wA + b.punctuationPer1kWords.parentheses * wB,
        2,
      ),
      ellipsis: round(
        a.punctuationPer1kWords.ellipsis * wA + b.punctuationPer1kWords.ellipsis * wB,
        2,
      ),
    },
    casing: {
      lowercaseSentenceStartRate: round(
        a.casing.lowercaseSentenceStartRate * sA + b.casing.lowercaseSentenceStartRate * sB,
        3,
      ),
      allCapsWordRate: round(a.casing.allCapsWordRate * wA + b.casing.allCapsWordRate * wB, 3),
    },
    contractionRatePer100Words: round(
      a.contractionRatePer100Words * wA + b.contractionRatePer100Words * wB,
      2,
    ),
    directness: {
      hedgeRatePer100Words: round(
        a.directness.hedgeRatePer100Words * wA + b.directness.hedgeRatePer100Words * wB,
        2,
      ),
      directOpenerRate: round(
        a.directness.directOpenerRate * sA + b.directness.directOpenerRate * sB,
        3,
      ),
      firstPersonSingularPer100Words: round(
        a.directness.firstPersonSingularPer100Words * wA +
          b.directness.firstPersonSingularPer100Words * wB,
        2,
      ),
    },
  };
}

/**
 * Estimate whether a candidate writing sample is authentic organic writing by the user
 * versus AI-generated or heavily AI-polished text, preventing RLHF contamination of the
 * author profile during corpus enrollment.
 */
export function assessSampleAuthenticity(
  rawText: string,
  options?: {
    register?: StyleRegister | undefined;
    createdAt?: string | undefined;
    trustedHuman?: boolean | undefined;
    anchorMetrics?: StyleMetrics | undefined;
    minHumanScore?: number | undefined;
    precomputedProse?: string | undefined;
    precomputedMetrics?: StyleMetrics | undefined;
  },
): SampleAuthenticityReport {
  const minHumanScore = options?.minHumanScore ?? DEFAULT_MIN_HUMAN_SCORE;
  const prose = options?.precomputedProse ?? extractProseOnly(rawText);
  const metrics =
    options?.precomputedMetrics ?? extractStyleMetrics(prose, 1, { alreadyExtractedProse: true });
  const signals: string[] = [];

  if (options?.trustedHuman) {
    return {
      humanScore: 1,
      aiProbability: 0,
      verdict: "accepted",
      signals: ["trusted-human-anchor"],
      wordCount: metrics.wordCount,
    };
  }

  let aiPenalty = 0;
  let humanBonus = 0;

  if (options?.createdAt) {
    const ts = Date.parse(options.createdAt);
    if (!Number.isNaN(ts) && ts < PRE_CHATGPT_CUTOFF_MS) {
      humanBonus += 0.25;
      signals.push("pre-2022-11-timestamp");
    }
  }

  for (const pat of AI_CLICHE_PHRASES) {
    if (pat.re.test(prose)) {
      aiPenalty += pat.weight;
      signals.push(`ai-phrase:${pat.label}`);
    }
  }

  const boldLeadBullets = countBoldLeadBullets(prose);
  if (boldLeadBullets >= 2) {
    const weight = options?.register === "email" || options?.register === "chat" ? 0.42 : 0.36;
    aiPenalty += weight;
    signals.push(`bold-lead-listicle(${boldLeadBullets})`);
  }

  const templateHeadings = (
    prose.match(
      /^#{2,3}[ \t]+(?:Summary|Scope|Purpose|Goal|Acceptance [Cc]riteria|Implemented Tools|Changes|Product decisions|Release gates|Pre-Submission checklist|Relevant issues|Test [Pp]lan|Verification)\b/gm,
    ) ?? []
  ).length;
  const taskCheckboxes = (prose.match(/^[ \t]*-[ \t]+\[[ xX]\][ \t]+/gm) ?? []).length;
  if (
    templateHeadings >= 2 ||
    (templateHeadings >= 1 && (taskCheckboxes >= 2 || boldLeadBullets >= 1))
  ) {
    aiPenalty += templateHeadings >= 3 ? 0.58 : 0.45;
    signals.push(`structured-spec-or-pr-template(h=${templateHeadings},cb=${taskCheckboxes})`);
  }

  const unicodeEmDashes = (prose.match(/—/g) ?? []).length;
  const unspacedEmDashPivots = (prose.match(/[\p{L}]—[\p{L}]/gu) ?? []).length;
  if (unicodeEmDashes >= 2 && metrics.punctuationPer1kWords.emDash >= 12) {
    aiPenalty += 0.18;
    signals.push(`high-em-dash-density(${metrics.punctuationPer1kWords.emDash}/1k)`);
  } else if (
    unspacedEmDashPivots >= 1 &&
    (options?.register === "email" || options?.register === "chat")
  ) {
    aiPenalty += 0.16;
    signals.push(`unspaced-em-dash-pivot(${unspacedEmDashPivots})`);
  }

  if (
    metrics.sentenceCount >= 4 &&
    metrics.sentenceWords.mean >= 15 &&
    metrics.sentenceWords.mean <= 27 &&
    metrics.sentenceWords.stdDev / Math.max(1, metrics.sentenceWords.mean) < 0.26 &&
    metrics.sentenceWords.shortSentenceRate === 0
  ) {
    aiPenalty += 0.2;
    signals.push("uniform-medium-long-sentences");
  }

  if (metrics.directness.hedgeRatePer100Words >= 2.2 && metrics.wordCount >= 40) {
    aiPenalty += 0.12;
    signals.push(`elevated-hedging(${metrics.directness.hedgeRatePer100Words}/100w)`);
  }

  // Organic human signals apply only when structural LLM/template scaffolding is absent.
  if (boldLeadBullets < 2 && templateHeadings === 0) {
    if (metrics.casing.lowercaseSentenceStartRate >= 0.18 && metrics.sentenceCount >= 2) {
      humanBonus += 0.14;
      signals.push("organic-lowercase-starts");
    }
    if (
      metrics.sentenceCount >= 3 &&
      metrics.sentenceWords.shortSentenceRate >= 0.25 &&
      metrics.sentenceWords.stdDev / Math.max(1, metrics.sentenceWords.mean) >= 0.45 &&
      aiPenalty === 0
    ) {
      humanBonus += 0.1;
      signals.push("organic-high-burstiness");
    }
  }

  // Second-pass divergence from user's verified organic anchor core when available.
  const anchor = options?.anchorMetrics;
  if (anchor && anchor.wordCount >= 30 && metrics.wordCount >= 20) {
    if (anchor.punctuationPer1kWords.emDash < 1.0 && unicodeEmDashes >= 1) {
      aiPenalty += 0.22;
      signals.push("anchor-mismatch:unexpected-em-dash");
    }
    if (anchor.contractionRatePer100Words < 0.8 && metrics.contractionRatePer100Words >= 2.5) {
      aiPenalty += 0.22;
      signals.push("anchor-mismatch:elevated-contractions");
    }
    if (
      anchor.sentenceWords.mean <= 13 &&
      metrics.sentenceWords.mean >= anchor.sentenceWords.mean + 8
    ) {
      aiPenalty += 0.14;
      signals.push("anchor-mismatch:inflated-sentence-length");
    }
  }

  const humanScore = round(clamp(1 - aiPenalty + humanBonus, 0, 1), 3);
  const aiProbability = round(1 - humanScore, 3);
  const verdict: SampleAuthenticityVerdict =
    humanScore >= minHumanScore
      ? "accepted"
      : humanScore >= QUARANTINE_FLOOR
        ? "quarantined"
        : "rejected_ai";

  return {
    humanScore,
    aiProbability,
    verdict,
    signals,
    wordCount: metrics.wordCount,
  };
}

function extractGreetingAndSignOff(
  rawOrProse: string,
  alreadyExtractedProse = false,
): {
  greeting?: string | undefined;
  signOff?: string | undefined;
} {
  const prose = alreadyExtractedProse ? rawOrProse : extractProseOnly(rawOrProse);
  const lines = prose
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return {};

  const first = lines[0] ?? "";
  let greeting: string | undefined;
  const greetingMatch = first.match(
    /^((?:hi|hey|hello|dear|merhaba|selam|good (?:morning|afternoon|evening)))(?:[ \t]+[\p{L}][\p{L}'’.-]{0,24}(?:[ \t]+[\p{L}][\p{L}'’.-]{0,24}){0,2})?([,!:])(?=[ \t]|$)/iu,
  );
  if (greetingMatch?.[1] && greetingMatch[2]) {
    const salutation = greetingMatch[1];
    const punct = greetingMatch[2];
    const hasAddressee = greetingMatch[0].trim().length > salutation.length + punct.length;
    greeting = hasAddressee ? `${salutation} <Name>${punct}` : `${salutation}${punct}`;
  }

  let signOff: string | undefined;
  for (let i = Math.max(1, lines.length - 3); i < lines.length; i++) {
    const candidate = lines[i] ?? "";
    if (
      candidate.length <= 32 &&
      /^(?:best|thanks|thank you|cheers|regards|kind regards|warm regards|sincerely|iyi çalışmalar|selamlar|teşekkürler)[,!]?$/i.test(
        candidate,
      )
    ) {
      signOff = candidate;
      break;
    }
  }

  return { greeting, signOff };
}

function dedupeStrings(items: readonly string[], maxItems = 40): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function summarizeStyleProfile(style: PersonaStyleProfile): PersonaStyleSummary {
  const registers = Object.keys(style.registers) as StyleRegister[];
  return {
    updatedAt: style.updatedAt,
    registers: registers.length > 0 ? registers : ["general"],
    languages: style.languages,
    acceptedSampleCount: style.enrollmentStats.acceptedCount,
    exemplarCount: style.exemplars.length,
  };
}

export function enrollStyleSamples(opts: StyleEnrollOptions): StyleEnrollResult {
  const now = opts.now ?? new Date().toISOString();
  const minHumanScore = opts.minHumanScore ?? DEFAULT_MIN_HUMAN_SCORE;
  const mode = opts.mode ?? "merge";
  const allowSecretRedaction = opts.redactSecrets ?? true;

  const base: PersonaStyleProfile =
    mode === "merge" && opts.existing
      ? {
          ...opts.existing,
          updatedAt: now,
          directives: [...opts.existing.directives],
          preferredPhrases: [...opts.existing.preferredPhrases],
          bannedPhrases: [...opts.existing.bannedPhrases],
          languages: [...opts.existing.languages],
          registers: { ...opts.existing.registers },
          exemplars: [...opts.existing.exemplars],
          enrollmentStats: { ...opts.existing.enrollmentStats },
        }
      : {
          profile: opts.profile,
          createdAt: opts.existing?.createdAt ?? now,
          updatedAt: now,
          consentRecordedAt: opts.existing?.consentRecordedAt ?? now,
          summaryDirection: opts.existing?.summaryDirection,
          directives: [...(opts.existing?.directives ?? [])],
          preferredPhrases: [...(opts.existing?.preferredPhrases ?? [])],
          bannedPhrases: [...(opts.existing?.bannedPhrases ?? [])],
          languages: [],
          registers: {},
          exemplars: [],
          enrollmentStats: {
            totalSubmitted: 0,
            acceptedCount: 0,
            quarantinedCount: 0,
            rejectedAiCount: 0,
          },
        };

  // Pass 1: extract prose & metrics once per sample and identify the organic anchor core.
  let anchorMetrics: StyleMetrics | undefined = base.backboneMetrics;
  const pass1 = opts.samples.map((sample) => {
    const register: StyleRegister = sample.register ?? "general";
    const prose = extractProseOnly(sample.text);
    const sampleMetrics = extractStyleMetrics(prose, 1, { alreadyExtractedProse: true });
    const language = normalizeLanguage(sample.language, prose);
    const report = assessSampleAuthenticity(prose, {
      register,
      createdAt: sample.createdAt,
      trustedHuman: sample.trustedHuman,
      minHumanScore,
      precomputedProse: prose,
      precomputedMetrics: sampleMetrics,
    });
    if (report.humanScore >= 0.82 && report.wordCount >= 12) {
      anchorMetrics = anchorMetrics
        ? mergeStyleMetrics(anchorMetrics, sampleMetrics)
        : sampleMetrics;
    }
    return { sample, register, language, prose, sampleMetrics, report };
  });

  // Pass 2: re-evaluate non-trusted samples using the user's organic anchor core.
  const audits: EnrolledSampleAudit[] = [];
  let acceptedNow = 0;
  let quarantinedNow = 0;
  let rejectedNow = 0;

  const existingExemplarIds = new Set(base.exemplars.map((e) => e.id));
  const seenLangs = new Set(base.languages);

  for (let i = 0; i < pass1.length; i++) {
    const entry = pass1[i];
    if (!entry) continue;
    const finalReport = entry.sample.trustedHuman
      ? entry.report
      : assessSampleAuthenticity(entry.prose, {
          register: entry.register,
          createdAt: entry.sample.createdAt,
          anchorMetrics,
          minHumanScore,
          precomputedProse: entry.prose,
          precomputedMetrics: entry.sampleMetrics,
        });

    audits.push({
      index: i,
      sourceLabel: entry.sample.sourceLabel,
      register: entry.register,
      language: entry.language,
      authenticity: finalReport,
    });

    if (finalReport.verdict === "quarantined") {
      quarantinedNow++;
      continue;
    }
    if (finalReport.verdict === "rejected_ai") {
      rejectedNow++;
      continue;
    }
    if (finalReport.wordCount < 3) {
      quarantinedNow++;
      continue;
    }

    acceptedNow++;
    seenLangs.add(entry.language);

    const sanitized = sanitizeExemplarText(entry.sample.text, {
      allowSecretRedaction,
      precomputedProse: entry.prose,
    });
    const sampleMetrics = entry.sampleMetrics;
    base.backboneMetrics = base.backboneMetrics
      ? mergeStyleMetrics(base.backboneMetrics, sampleMetrics)
      : sampleMetrics;

    const prevReg: RegisterStyleOverlay = base.registers[entry.register] ?? {
      register: entry.register,
    };
    const { greeting, signOff } = extractGreetingAndSignOff(entry.prose, true);
    base.registers[entry.register] = {
      ...prevReg,
      register: entry.register,
      metrics: prevReg.metrics ? mergeStyleMetrics(prevReg.metrics, sampleMetrics) : sampleMetrics,
      greetings: greeting
        ? dedupeStrings([...(prevReg.greetings ?? []), greeting], 8)
        : prevReg.greetings,
      signOffs: signOff
        ? dedupeStrings([...(prevReg.signOffs ?? []), signOff], 8)
        : prevReg.signOffs,
    };

    if (sanitized.length >= 20) {
      const id = createHash("sha256")
        .update(`${entry.register}:${entry.language}:${sanitized}`)
        .digest("hex")
        .slice(0, 16);
      if (!existingExemplarIds.has(id)) {
        existingExemplarIds.add(id);
        const sanitizedIntent = entry.sample.intent
          ? scrubPiiAndWhitespace(entry.sample.intent) || undefined
          : undefined;
        base.exemplars.push({
          id,
          register: entry.register,
          language: entry.language,
          intent: sanitizedIntent,
          text: sanitized,
          humanScore: finalReport.humanScore,
        });
      }
    }
  }

  // Keep highest-confidence diverse exemplars within budget.
  if (base.exemplars.length > MAX_STORED_EXEMPLARS) {
    base.exemplars = [...base.exemplars]
      .sort((a, b) => b.humanScore - a.humanScore)
      .slice(0, MAX_STORED_EXEMPLARS);
  }

  base.languages = [...seenLangs].sort();
  base.enrollmentStats = {
    totalSubmitted: base.enrollmentStats.totalSubmitted + opts.samples.length,
    acceptedCount: base.enrollmentStats.acceptedCount + acceptedNow,
    quarantinedCount: base.enrollmentStats.quarantinedCount + quarantinedNow,
    rejectedAiCount: base.enrollmentStats.rejectedAiCount + rejectedNow,
    lastEnrolledAt: now,
  };

  return {
    styleProfile: base,
    summary: summarizeStyleProfile(base),
    audit: {
      totalSubmitted: opts.samples.length,
      acceptedCount: acceptedNow,
      quarantinedCount: quarantinedNow,
      rejectedAiCount: rejectedNow,
      minHumanScore,
      samples: audits,
    },
  };
}

export interface StyleSetPatch {
  summaryDirection?: string | undefined;
  directives?: string[] | undefined;
  preferredPhrases?: string[] | undefined;
  bannedPhrases?: string[] | undefined;
  register?: StyleRegister | undefined;
  registerDirectives?: string[] | undefined;
  greetings?: string[] | undefined;
  signOffs?: string[] | undefined;
  exemplars?:
    | {
        register?: StyleRegister | undefined;
        language?: string | undefined;
        intent?: string | undefined;
        text: string;
      }[]
    | undefined;
  replaceLists?: boolean | undefined;
}

export function applyStylePatch(
  profileName: string,
  existing: PersonaStyleProfile | null,
  patch: StyleSetPatch,
  now = new Date().toISOString(),
): PersonaStyleProfile {
  for (const field of [
    patch.summaryDirection,
    ...(patch.directives ?? []),
    ...(patch.preferredPhrases ?? []),
    ...(patch.bannedPhrases ?? []),
    ...(patch.registerDirectives ?? []),
    ...(patch.greetings ?? []),
    ...(patch.signOffs ?? []),
    ...(patch.exemplars ?? []).map((e) => `${e.intent ?? ""} ${e.text}`),
  ]) {
    if (field === undefined) continue;
    const secrets = findSecrets(field);
    if (secrets.length > 0 || redact(field) !== field) {
      throw new ToolError(
        `persona style must not hold credentials (${secrets.length > 0 ? secrets.join(", ") : "secret-field"})`,
      );
    }
  }

  const replace = patch.replaceLists ?? false;
  const next: PersonaStyleProfile = existing
    ? {
        ...existing,
        updatedAt: now,
        directives: [...existing.directives],
        preferredPhrases: [...existing.preferredPhrases],
        bannedPhrases: [...existing.bannedPhrases],
        languages: [...existing.languages],
        registers: { ...existing.registers },
        exemplars: [...existing.exemplars],
      }
    : {
        profile: profileName,
        createdAt: now,
        updatedAt: now,
        consentRecordedAt: now,
        directives: [],
        preferredPhrases: [],
        bannedPhrases: [],
        languages: ["en"],
        registers: {},
        exemplars: [],
        enrollmentStats: {
          totalSubmitted: 0,
          acceptedCount: 0,
          quarantinedCount: 0,
          rejectedAiCount: 0,
        },
      };

  if (patch.summaryDirection !== undefined) {
    next.summaryDirection = scrubPiiAndWhitespace(patch.summaryDirection) || undefined;
  }
  if (patch.directives) {
    const cleaned = patch.directives.map(scrubPiiAndWhitespace);
    next.directives = dedupeStrings(replace ? cleaned : [...next.directives, ...cleaned]);
  }
  if (patch.preferredPhrases) {
    const cleaned = patch.preferredPhrases.map(scrubPiiAndWhitespace);
    next.preferredPhrases = dedupeStrings(
      replace ? cleaned : [...next.preferredPhrases, ...cleaned],
    );
  }
  if (patch.bannedPhrases) {
    const cleaned = patch.bannedPhrases.map(scrubPiiAndWhitespace);
    next.bannedPhrases = dedupeStrings(replace ? cleaned : [...next.bannedPhrases, ...cleaned]);
  }

  if (patch.register || patch.registerDirectives || patch.greetings || patch.signOffs) {
    const reg: StyleRegister = patch.register ?? "general";
    const prev = next.registers[reg] ?? { register: reg };
    const cleanRegDirs = patch.registerDirectives?.map(scrubPiiAndWhitespace);
    const cleanGreetings = patch.greetings?.map(scrubPiiAndWhitespace);
    const cleanSignOffs = patch.signOffs?.map(scrubPiiAndWhitespace);
    next.registers[reg] = {
      ...prev,
      register: reg,
      directives: cleanRegDirs
        ? dedupeStrings(replace ? cleanRegDirs : [...(prev.directives ?? []), ...cleanRegDirs])
        : prev.directives,
      greetings: cleanGreetings
        ? dedupeStrings(
            replace ? cleanGreetings : [...(prev.greetings ?? []), ...cleanGreetings],
            10,
          )
        : prev.greetings,
      signOffs: cleanSignOffs
        ? dedupeStrings(replace ? cleanSignOffs : [...(prev.signOffs ?? []), ...cleanSignOffs], 10)
        : prev.signOffs,
    };
  }

  if (patch.exemplars && patch.exemplars.length > 0) {
    const langs = new Set(next.languages);
    const ids = new Set(next.exemplars.map((e) => e.id));
    if (replace) {
      next.exemplars = [];
      ids.clear();
    }
    for (const ex of patch.exemplars) {
      const register = ex.register ?? patch.register ?? "general";
      const language = normalizeLanguage(ex.language, ex.text);
      const clean = sanitizeExemplarText(ex.text, { allowSecretRedaction: false });
      const id = createHash("sha256")
        .update(`${register}:${language}:${clean}`)
        .digest("hex")
        .slice(0, 16);
      if (!ids.has(id) && clean.length > 0) {
        ids.add(id);
        langs.add(language);
        next.exemplars.push({
          id,
          register,
          language,
          intent: ex.intent ? scrubPiiAndWhitespace(ex.intent) || undefined : undefined,
          text: clean,
          humanScore: 1,
        });
      }
    }
    next.languages = [...langs].sort();
    if (next.exemplars.length > MAX_STORED_EXEMPLARS) {
      next.exemplars = next.exemplars.slice(-MAX_STORED_EXEMPLARS);
    }
  }

  return next;
}

export function buildStyleCard(args: {
  styleProfile: PersonaStyleProfile;
  personaProfile?: PersonaProfile | null | undefined;
  register?: StyleRegister | undefined;
  language?: string | undefined;
  maxChars?: number | undefined;
}): {
  card: string;
  register: StyleRegister;
  language: string;
  targetMetrics?: StyleMetrics | undefined;
  exemplars: StyleExemplar[];
} {
  const register: StyleRegister = args.register ?? "general";
  const language =
    args.language?.trim().toLowerCase().slice(0, 2) || args.styleProfile.languages[0] || "en";
  const maxChars = args.maxChars ?? 2400;

  const regOverlay = args.styleProfile.registers[register];
  const targetMetrics = regOverlay?.metrics ?? args.styleProfile.backboneMetrics;

  const lines: string[] = [
    `# Author Voice Card (${args.styleProfile.profile} · register=${register} · lang=${language})`,
  ];

  const summary = args.styleProfile.summaryDirection ?? args.personaProfile?.direction;
  if (summary) {
    lines.push(`Voice summary: ${summary}`);
  }

  const allDirectives = dedupeStrings([
    ...args.styleProfile.directives,
    ...(regOverlay?.directives ?? []),
  ]);
  if (allDirectives.length > 0) {
    lines.push(`Directives: ${allDirectives.join(" | ")}`);
  }

  if (targetMetrics && targetMetrics.wordCount > 0) {
    const sw = targetMetrics.sentenceWords;
    const p = targetMetrics.punctuationPer1kWords;
    const emDashGuidance =
      p.emDash < 1.5
        ? "do NOT use unspaced em-dashes (—); prefer periods, commas, or parentheses"
        : `em-dash rate ~${p.emDash}/1k words`;
    const casingGuidance =
      targetMetrics.casing.lowercaseSentenceStartRate >= 0.2
        ? `informal lowercase sentence starts appear (${Math.round(targetMetrics.casing.lowercaseSentenceStartRate * 100)}%)`
        : "standard sentence capitalization";
    lines.push(
      `Cadence: median ~${sw.q50} words/sentence (IQR ${sw.q25}–${sw.q75}, mean ${sw.mean}, burstiness ${sw.burstiness}); ${Math.round(sw.shortSentenceRate * 100)}% short (<=6w) sentences.`,
    );
    lines.push(
      `Punctuation & casing: ${emDashGuidance}; questions ${p.question}/1k; parentheses ${p.parentheses}/1k; ${casingGuidance}.`,
    );
  }

  if (regOverlay?.greetings?.length || regOverlay?.signOffs?.length) {
    const parts: string[] = [];
    if (regOverlay.greetings?.length) {
      parts.push(`Openings: ${regOverlay.greetings.join(" / ")}`);
    }
    if (regOverlay.signOffs?.length) {
      parts.push(`Sign-offs: ${regOverlay.signOffs.join(" / ")}`);
    }
    lines.push(parts.join(" · "));
  }

  if (args.styleProfile.preferredPhrases.length > 0) {
    lines.push(`Characteristic phrases: ${args.styleProfile.preferredPhrases.join(", ")}`);
  }

  const autoBans = [
    ...args.styleProfile.bannedPhrases,
    "delve",
    "tapestry",
    "it's worth noting",
    "I hope this email finds you well",
    "please don't hesitate to reach out",
  ];
  lines.push(`Avoid (never use): ${dedupeStrings(autoBans, 16).join(", ")}`);

  // Rank exemplars: exact (register + language) > exact register > general + language > any.
  const rankedExemplars = [...args.styleProfile.exemplars]
    .sort((a, b) => {
      const score = (e: StyleExemplar) =>
        (e.register === register ? 4 : e.register === "general" ? 1 : 0) +
        (e.language === language ? 2 : 0) +
        e.humanScore;
      return score(b) - score(a);
    })
    .slice(0, 4);

  const chosenExemplars: StyleExemplar[] = [];
  if (rankedExemplars.length > 0) {
    lines.push("Reference exemplars (match rhythm & directness, not old facts):");
    for (const ex of rankedExemplars) {
      const line = ex.intent
        ? `- [${ex.register}/${ex.language}] (${ex.intent}) -> "${ex.text}"`
        : `- [${ex.register}/${ex.language}] "${ex.text}"`;
      if (lines.join("\n").length + line.length + 1 > maxChars) break;
      lines.push(line);
      chosenExemplars.push(ex);
    }
  }

  let card = lines.join("\n");
  if (card.length > maxChars) {
    card = `${card.slice(0, maxChars - 1).trimEnd()}…`;
  }

  return {
    card,
    register,
    language,
    targetMetrics,
    exemplars: chosenExemplars,
  };
}

export function checkDraftStyle(args: {
  text: string;
  styleProfile?: PersonaStyleProfile | null | undefined;
  register?: StyleRegister | undefined;
  language?: string | undefined;
}): StyleCheckResult {
  const register: StyleRegister = args.register ?? "general";
  const language = normalizeLanguage(args.language, args.text);
  const prose = extractProseOnly(args.text);
  const metrics = extractStyleMetrics(prose, 1, { alreadyExtractedProse: true });
  const targetMetrics =
    args.styleProfile?.registers[register]?.metrics ?? args.styleProfile?.backboneMetrics;

  const authenticity = assessSampleAuthenticity(prose, {
    register,
    anchorMetrics: targetMetrics,
    precomputedProse: prose,
    precomputedMetrics: metrics,
  });

  const issues: StyleIssue[] = [];
  const suggestions: string[] = [];
  let penalty = 0;

  // 1. Explicit user-banned phrases.
  for (const banned of args.styleProfile?.bannedPhrases ?? []) {
    const clean = banned.trim();
    if (!clean) continue;
    if (prose.toLowerCase().includes(clean.toLowerCase())) {
      issues.push({
        code: "banned-phrase",
        severity: "error",
        message: `Draft contains banned phrase "${clean}".`,
        match: clean,
      });
      penalty += 22;
    }
  }

  // 2. Baseline AI clichés.
  for (const pat of AI_CLICHE_PHRASES) {
    const m = prose.match(pat.re);
    if (m) {
      issues.push({
        code: "ai-cliche",
        severity: "error",
        message: `Draft uses generic AI cliché (${pat.label}).`,
        match: m[0],
      });
      penalty += 18;
    }
  }

  // 3. Structural listicle artifacts in conversational/email registers.
  const boldLeadBullets = countBoldLeadBullets(prose);
  if (boldLeadBullets >= 2 && (register === "email" || register === "chat")) {
    issues.push({
      code: "ai-listicle-structure",
      severity: "warn",
      message: `Draft uses ${boldLeadBullets} bold-lead listicle bullets ("- **Heading:** ...") in ${register} register.`,
    });
    suggestions.push(
      "Replace bold-headed bullet lists with direct plain sentences or compact unbolded bullets.",
    );
    penalty += 15;
  }

  // 4. Drift against enrolled stylometric distribution.
  if (targetMetrics && targetMetrics.wordCount >= 30 && metrics.wordCount >= 15) {
    const unicodeEmDashes = (prose.match(/—/g) ?? []).length;
    if (targetMetrics.punctuationPer1kWords.emDash < 2 && unicodeEmDashes >= 1) {
      issues.push({
        code: "em-dash-overuse",
        severity: "warn",
        message: `Draft contains ${unicodeEmDashes} em-dash(es) ("—"), whereas the enrolled profile rarely uses them (${targetMetrics.punctuationPer1kWords.emDash}/1k words).`,
        match: "—",
      });
      suggestions.push("Split em-dash clauses into separate sentences or use commas/parentheses.");
      penalty += 12;
    }

    const meanDiff = metrics.sentenceWords.mean - targetMetrics.sentenceWords.mean;
    const tolerance = Math.max(6, targetMetrics.sentenceWords.stdDev * 1.25);
    if (Math.abs(meanDiff) > tolerance && metrics.sentenceCount >= 2) {
      issues.push({
        code: "sentence-length-drift",
        severity: "warn",
        message: `Draft mean sentence length (${metrics.sentenceWords.mean}w) drifts from enrolled ${register} target (${targetMetrics.sentenceWords.mean}w ± ${round(tolerance, 1)}w).`,
      });
      suggestions.push(
        meanDiff > 0
          ? `Shorten sentences toward ~${targetMetrics.sentenceWords.q50} words and remove filler transitions.`
          : `Combine overly clipped fragments closer to ~${targetMetrics.sentenceWords.q50} words per sentence.`,
      );
      penalty += 12;
    }

    if (
      metrics.sentenceCount >= 4 &&
      targetMetrics.sentenceWords.shortSentenceRate >= 0.2 &&
      metrics.sentenceWords.shortSentenceRate === 0
    ) {
      issues.push({
        code: "low-burstiness",
        severity: "warn",
        message: `Draft lacks short punchy sentences (0% <=6 words vs. ${Math.round(targetMetrics.sentenceWords.shortSentenceRate * 100)}% in enrolled profile).`,
      });
      suggestions.push(
        "Vary sentence rhythm by mixing at least one short, direct sentence (< 7 words).",
      );
      penalty += 8;
    }

    if (
      metrics.directness.hedgeRatePer100Words >
      Math.max(1.8, targetMetrics.directness.hedgeRatePer100Words * 2.2)
    ) {
      issues.push({
        code: "excessive-hedging",
        severity: "warn",
        message: `Draft hedges more heavily (${metrics.directness.hedgeRatePer100Words}/100w) than the enrolled voice (${targetMetrics.directness.hedgeRatePer100Words}/100w).`,
      });
      suggestions.push(
        "State conclusions directly and cut hedge adverbs (perhaps, somewhat, arguably, generally).",
      );
      penalty += 10;
    }
  }

  if (issues.some((i) => i.code === "ai-cliche" || i.code === "banned-phrase")) {
    suggestions.push(
      "Strip flagged cliché phrases and open directly with the concrete point or question.",
    );
  }

  const alignmentScore = Math.max(0, Math.min(100, Math.round(100 - penalty)));
  const hasError = issues.some((i) => i.severity === "error");
  const pass = !hasError && alignmentScore >= 75 && authenticity.humanScore >= 0.6;

  return {
    profile: args.styleProfile?.profile,
    register,
    language,
    alignmentScore,
    pass,
    authenticity,
    metrics,
    issues,
    suggestions: dedupeStrings(suggestions, 8),
  };
}
