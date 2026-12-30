export type VoiceProviderId = "elevenlabs" | "local-http";
export type AvatarProviderId = "heygen" | "tavus" | "local-http";
export type AvatarMode = "talking_head" | "3d";
export type AvatarFraming = "pip" | "fullscreen" | "split";
export type AvatarBackground = "transparent" | "chroma" | "original";
export type SceneLayout =
  | "fullscreen-avatar"
  | "pip-bottom-right"
  | "pip-bottom-left"
  | "screen-only";

export type JobStatus = "queued" | "running" | "done" | "failed";

export interface WordTiming {
  word: string;
  startMs: number;
  endMs: number;
}

export interface VoiceEnrollRequest {
  name: string;
  samplePaths: string[];
  description?: string | undefined;
}

export interface VoiceEnrollResult {
  provider: VoiceProviderId;
  voiceId: string;
  name: string;
}

export interface SynthesizeRequest {
  voiceId: string;
  text: string;
  modelId?: string | undefined;
  speed?: number | undefined;
  stability?: number | undefined;
  similarityBoost?: number | undefined;
  style?: number | undefined;
  useSpeakerBoost?: boolean | undefined;
  outputPath: string;
}

export interface SynthesizeResult {
  provider: VoiceProviderId;
  audioPath: string;
  durationMs: number;
  wordTimings: WordTiming[];
  cached: boolean;
  cacheKey: string;
}

export interface AvatarCapabilities {
  talkingHead: boolean;
  view3d: boolean;
  transparentBg: boolean;
}

export interface AvatarEnrollRequest {
  name: string;
  mediaPaths: string[];
  mode: AvatarMode;
}

export interface AvatarEnrollResult {
  provider: AvatarProviderId;
  avatarId: string;
  mode: AvatarMode;
  name: string;
}

export interface AvatarRenderRequest {
  avatarId: string;
  audioPath: string;
  framing: AvatarFraming;
  background: AvatarBackground;
  avatarType?: "video" | "photo" | undefined;
  width?: number | undefined;
  height?: number | undefined;
}

export interface AvatarJobError {
  code?: string | undefined;
  message: string;
  detail?: string | undefined;
}

export interface AvatarJobResult {
  jobId: string;
  provider: AvatarProviderId;
  status: JobStatus;
  videoPath?: string | undefined;
  videoUrl?: string | undefined;
  durationMs?: number | undefined;
  error?: AvatarJobError | undefined;
  cached?: boolean | undefined;
}

export interface VoiceProvider {
  readonly id: VoiceProviderId;
  readonly displayName: string;
  isConfigured(): boolean;
  enrollVoice(req: VoiceEnrollRequest): Promise<VoiceEnrollResult>;
  synthesize(req: SynthesizeRequest): Promise<Omit<SynthesizeResult, "cached" | "cacheKey">>;
}

export interface AvatarProvider {
  readonly id: AvatarProviderId;
  readonly displayName: string;
  readonly capabilities: AvatarCapabilities;
  isConfigured(): boolean;
  enrollLikeness(req: AvatarEnrollRequest): Promise<AvatarEnrollResult>;
  submitRender(req: AvatarRenderRequest): Promise<{ jobId: string }>;
  getJob(jobId: string, cacheVideoPath?: string): Promise<AvatarJobResult>;
}

export interface PersonaVoiceBinding {
  provider: VoiceProviderId;
  voiceId: string;
  modelId?: string | undefined;
  samplePaths?: string[] | undefined;
}

export interface PersonaAvatarBinding {
  provider: AvatarProviderId;
  avatarId: string;
  mode: AvatarMode;
  avatarType?: "video" | "photo" | undefined;
  framing: AvatarFraming;
  background: AvatarBackground;
  samplePaths?: string[] | undefined;
}

export interface PersonaStyleSummary {
  updatedAt: string;
  registers: StyleRegister[];
  languages: string[];
  acceptedSampleCount: number;
  exemplarCount: number;
}

export interface PersonaProfile {
  introPath?: string | undefined;
  outroPath?: string | undefined;
  direction?: string | undefined;
  name: string;
  createdAt: string;
  updatedAt: string;
  consentRecordedAt: string;
  voice?: PersonaVoiceBinding | undefined;
  avatar?: PersonaAvatarBinding | undefined;
  style?: PersonaStyleSummary | undefined;
}

export const STYLE_REGISTERS = [
  "general",
  "chat",
  "email",
  "technical-review",
  "academic-essay",
  "spoken-narration",
] as const;

export type StyleRegister = (typeof STYLE_REGISTERS)[number];

export interface StyleMetrics {
  sampleCount: number;
  wordCount: number;
  sentenceCount: number;
  sentenceWords: {
    mean: number;
    stdDev: number;
    q25: number;
    q50: number;
    q75: number;
    burstiness: number;
    shortSentenceRate: number;
  };
  avgWordLength: number;
  lexicalDiversity: number;
  paragraphSentenceMean: number;
  punctuationPer1kWords: {
    emDash: number;
    hyphenDash: number;
    semicolon: number;
    colon: number;
    exclamation: number;
    question: number;
    parentheses: number;
    ellipsis: number;
  };
  casing: {
    lowercaseSentenceStartRate: number;
    allCapsWordRate: number;
  };
  contractionRatePer100Words: number;
  directness: {
    hedgeRatePer100Words: number;
    directOpenerRate: number;
    firstPersonSingularPer100Words: number;
  };
}

export interface StyleExemplar {
  id: string;
  register: StyleRegister;
  language: string;
  intent?: string | undefined;
  text: string;
  humanScore: number;
}

export interface RegisterStyleOverlay {
  register: StyleRegister;
  metrics?: StyleMetrics | undefined;
  directives?: string[] | undefined;
  greetings?: string[] | undefined;
  signOffs?: string[] | undefined;
}

export interface PersonaStyleProfile {
  profile: string;
  createdAt: string;
  updatedAt: string;
  consentRecordedAt: string;
  summaryDirection?: string | undefined;
  directives: string[];
  preferredPhrases: string[];
  bannedPhrases: string[];
  languages: string[];
  backboneMetrics?: StyleMetrics | undefined;
  registers: Partial<Record<StyleRegister, RegisterStyleOverlay>>;
  exemplars: StyleExemplar[];
  enrollmentStats: {
    totalSubmitted: number;
    acceptedCount: number;
    quarantinedCount: number;
    rejectedAiCount: number;
    lastEnrolledAt?: string | undefined;
  };
}

export type SampleAuthenticityVerdict = "accepted" | "quarantined" | "rejected_ai";

export interface SampleAuthenticityReport {
  humanScore: number;
  aiProbability: number;
  verdict: SampleAuthenticityVerdict;
  signals: string[];
  wordCount: number;
}

export interface JobRecord {
  jobId: string;
  provider: AvatarProviderId;
  profile: string;
  cacheKey: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  videoPath?: string | undefined;
  videoUrl?: string | undefined;
  durationMs?: number | undefined;
  error?: AvatarJobError | undefined;
}

export interface SceneCue {
  kind: "focus" | "reaction" | "animation" | "sound";
  atMs: number;
  durationMs: number;
  path?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  zoom?: number;
}

export interface ComposeScene {
  chapter?: string | undefined;
  cues?: SceneCue[] | undefined;
  id: string;
  screenVideoPath?: string | undefined;
  avatarVideoPath?: string | undefined;
  audioPath: string;
  layout: SceneLayout;
  captionText?: string | undefined;
  wordTimings?: WordTiming[] | undefined;
  durationMs?: number | undefined;
  removeBackground?: boolean | undefined;
  chromaKey?: boolean | undefined;
}

export interface ComposeRequest {
  encoder?: "auto" | "cpu" | "nvenc" | undefined;
  scenes: ComposeScene[];
  outputPath: string;
  width?: number | undefined;
  height?: number | undefined;
  fps?: number | undefined;
  pipWidth?: number | undefined;
  masterAudio?: boolean | undefined;
  overwrite?: boolean | undefined;
}

export interface ComposeResult {
  encoder: "cpu" | "nvenc";
  outputPath: string;
  srtPath: string;
  chapters: { title: string; startMs: number }[];
  sceneCount: number;
  totalDurationMs: number;
}
