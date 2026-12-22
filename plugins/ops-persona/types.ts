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
