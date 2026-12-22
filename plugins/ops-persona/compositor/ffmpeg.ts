import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { resolveBinary } from "../lib/core/cli.ts";
import { ToolError } from "../lib/core/schema-helpers.ts";
import type { ComposeRequest, ComposeResult, ComposeScene } from "../types.ts";
import { personaDir } from "../vault.ts";
import { chooseEncoder, codecArgs, preflight } from "./local.ts";
import { applyEdits, captionGroups, chapterMetadata } from "./timeline.ts";

const execFileAsync = promisify(execFile);
const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v"]);

export interface SampleIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface SampleMetrics {
  ok: boolean;
  filePath: string;
  durationSec: number;
  video?: { width: number; height: number; fps?: number | undefined } | undefined;
  audio?:
    | {
        sampleRateHz?: number | undefined;
        channels?: string | undefined;
        meanVolumeDb?: number | undefined;
        maxVolumeDb?: number | undefined;
      }
    | undefined;
  issues: SampleIssue[];
}

export function isVideoFile(filePath: string): boolean {
  return VIDEO_EXTENSIONS.has(extname(filePath).toLowerCase());
}

/** Parse duration, video dimensions, audio stream info, and volumedetect levels from FFmpeg stderr. */
export function parseSampleMetrics(filePath: string, stderr: string): SampleMetrics {
  const issues: SampleIssue[] = [];
  let durationSec = 0;
  const durMatch = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (durMatch) {
    durationSec = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
  }

  let video: SampleMetrics["video"];
  const videoLine = stderr.match(/Stream\s+#\d+:\d+[^\n]*Video:[^\n]+/)?.[0];
  if (videoLine) {
    const dim = videoLine.match(/\b(\d{3,4})x(\d{3,4})\b/);
    const fps = videoLine.match(/\b(\d+(?:\.\d+)?)\s+fps\b/);
    if (dim) {
      video = {
        width: Number(dim[1]),
        height: Number(dim[2]),
        ...(fps ? { fps: Number(fps[1]) } : {}),
      };
    }
  }

  let audio: SampleMetrics["audio"];
  const audioLine = stderr.match(/Stream\s+#\d+:\d+[^\n]*Audio:[^\n]+/)?.[0];
  if (audioLine) {
    const rate = audioLine.match(/\b(\d{4,6})\s+Hz\b/);
    const ch = audioLine.match(/\b(mono|stereo|\d+\.\d+)\b/i);
    const mean = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    const max = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    audio = {
      ...(rate ? { sampleRateHz: Number(rate[1]) } : {}),
      ...(ch?.[1] ? { channels: ch[1].toLowerCase() } : {}),
      ...(mean ? { meanVolumeDb: Number(mean[1]) } : {}),
      ...(max ? { maxVolumeDb: Number(max[1]) } : {}),
    };
  }

  if (!audio) {
    issues.push({
      severity: "error",
      code: "no_audio_stream",
      message: "No audio stream detected in sample.",
    });
  } else {
    if (audio.maxVolumeDb !== undefined && audio.maxVolumeDb <= -60) {
      issues.push({
        severity: "error",
        code: "silent_audio",
        message: `Audio track is silent (max_volume: ${audio.maxVolumeDb} dB). Check microphone input/mute and re-record before uploading.`,
      });
    } else {
      if (audio.maxVolumeDb !== undefined && audio.maxVolumeDb >= -0.5) {
        issues.push({
          severity: "warning",
          code: "audio_clipping",
          message: `Audio is clipping (max_volume: ${audio.maxVolumeDb} dB). Lower mic gain slightly for cleaner cloning.`,
        });
      }
      if (audio.meanVolumeDb !== undefined && audio.meanVolumeDb < -38) {
        issues.push({
          severity: "warning",
          code: "quiet_audio",
          message: `Audio is quiet (mean_volume: ${audio.meanVolumeDb} dB). Move closer to the microphone.`,
        });
      }
    }
  }

  if (durationSec > 0 && durationSec < 30) {
    issues.push({
      severity: "warning",
      code: "short_duration",
      message: `Sample is ${Math.round(durationSec)}s; 90–150s is recommended for realistic voice and video cloning.`,
    });
  }
  if (video && (video.width < 1280 || video.height < 720)) {
    issues.push({
      severity: "warning",
      code: "low_resolution",
      message: `Video is ${video.width}x${video.height}; 1080p is recommended for video-trained avatars.`,
    });
  }

  return {
    ok: !issues.some((i) => i.severity === "error"),
    filePath,
    durationSec: Math.round(durationSec * 100) / 100,
    video,
    audio,
    issues,
  };
}

/** Run FFmpeg volumedetect to inspect a calibration audio/video sample before uploading. */
export async function inspectSample(filePath: string): Promise<SampleMetrics> {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    throw new ToolError(`sample file not found: ${filePath}`);
  }
  let ffmpegBin: { command: string; prefixArgs: string[] };
  try {
    ffmpegBin = resolveBinary("ffmpeg");
  } catch {
    throw new ToolError("ffmpeg not found. Install it with `ops setup ops-persona`.");
  }
  const nullSink = process.platform === "win32" ? "NUL" : "/dev/null";
  const args = [
    ...ffmpegBin.prefixArgs,
    "-hide_banner",
    "-i",
    filePath,
    "-vn",
    "-af",
    "volumedetect",
    "-f",
    "null",
    nullSink,
  ];
  try {
    const { stderr } = await execFileAsync(ffmpegBin.command, args, {
      timeout: FFMPEG_TIMEOUT_MS,
      windowsHide: true,
    });
    return parseSampleMetrics(filePath, stderr);
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? "";
    if (stderr.includes("Input #0")) {
      return parseSampleMetrics(filePath, stderr);
    }
    throw new ToolError(`ffmpeg sample inspection failed: ${(err as Error).message}`);
  }
}

/** Extract a clean 44.1 kHz mono 192 kbps MP3 track from a video file (stays well under ElevenLabs' 11 MB limit). */
export async function extractVoiceAudio(videoPath: string, outputMp3Path: string): Promise<string> {
  let ffmpegBin: { command: string; prefixArgs: string[] };
  try {
    ffmpegBin = resolveBinary("ffmpeg");
  } catch {
    throw new ToolError("ffmpeg not found. Install it with `ops setup ops-persona`.");
  }
  mkdirSync(dirname(outputMp3Path), { recursive: true });
  const args = [
    ...ffmpegBin.prefixArgs,
    "-y",
    "-hide_banner",
    "-i",
    videoPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "44100",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "192k",
    outputMp3Path,
  ];
  await execFileAsync(ffmpegBin.command, args, {
    timeout: FFMPEG_TIMEOUT_MS,
    windowsHide: true,
  });
  return outputMp3Path;
}

/** Compress an oversized calibration video to <= 1080p H.264 CRF 23 + 128k AAC so it fits HeyGen's 50 MB /v3/assets cap. */
export async function compressAvatarVideo(
  videoPath: string,
  outputMp4Path: string,
): Promise<string> {
  let ffmpegBin: { command: string; prefixArgs: string[] };
  try {
    ffmpegBin = resolveBinary("ffmpeg");
  } catch {
    throw new ToolError("ffmpeg not found. Install it with `ops setup ops-persona`.");
  }
  mkdirSync(dirname(outputMp4Path), { recursive: true });
  const args = [
    ...ffmpegBin.prefixArgs,
    "-y",
    "-hide_banner",
    "-i",
    videoPath,
    "-vf",
    "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease",
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-b:v",
    "2400k",
    "-maxrate",
    "2800k",
    "-bufsize",
    "5600k",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    outputMp4Path,
  ];
  await execFileAsync(ffmpegBin.command, args, {
    timeout: FFMPEG_TIMEOUT_MS,
    windowsHide: true,
  });
  return outputMp4Path;
}

/** Extract a 1080p portrait keyframe PNG from a calibration video (for photo-avatar look registration). */
export async function extractPortraitPng(
  videoPath: string,
  outputPngPath: string,
): Promise<string> {
  let ffmpegBin: { command: string; prefixArgs: string[] };
  try {
    ffmpegBin = resolveBinary("ffmpeg");
  } catch {
    throw new ToolError("ffmpeg not found. Install it with `ops setup ops-persona`.");
  }
  mkdirSync(dirname(outputPngPath), { recursive: true });
  const args = [
    ...ffmpegBin.prefixArgs,
    "-y",
    "-hide_banner",
    "-ss",
    "00:00:01",
    "-i",
    videoPath,
    "-frames:v",
    "1",
    outputPngPath,
  ];
  await execFileAsync(ffmpegBin.command, args, {
    timeout: FFMPEG_TIMEOUT_MS,
    windowsHide: true,
  });
  return outputPngPath;
}

export interface FfmpegSceneArgs {
  inputs: string[];
  filterComplex: string;
  mapVideo: string;
  mapAudio: string;
}

function formatSrtTime(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const mins = Math.floor((clamped % 3_600_000) / 60_000);
  const secs = Math.floor((clamped % 60_000) / 1000);
  const rem = clamped % 1000;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(rem).padStart(3, "0")}`;
}

/** Build a synchronized SRT subtitle file across sequential scenes. */
export function buildSrt(scenes: ComposeScene[]): { srt: string; totalDurationMs: number } {
  const blocks: string[] = [];
  let cursorMs = 0;
  let index = 1;

  for (const scene of scenes) {
    const dur = scene.durationMs;
    if (!dur) throw new ToolError("Caption timing requires a measured duration");
    for (const cue of captionGroups(scene, dur)) {
      blocks.push(
        `${index++}\n${formatSrtTime(cursorMs + cue.startMs)} --> ${formatSrtTime(cursorMs + cue.endMs)}\n${cue.word}`,
      );
    }
    cursorMs += dur;
  }
  return {
    srt: blocks.length ? `${blocks.join("\n\n")}\n` : "",
    totalDurationMs: Math.round(cursorMs),
  };
}

/** Build deterministic FFmpeg inputs and filter_complex for one storyboard scene. */
export function buildSceneFilterGraph(
  scene: ComposeScene,
  opts: { width: number; height: number; fps: number; pipWidth: number },
): FfmpegSceneArgs {
  const { width, height, fps, pipWidth } = opts;
  const scaleCanvas = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,fps=${fps},format=yuv420p`;

  if (scene.layout === "fullscreen-avatar") {
    if (!scene.avatarVideoPath) {
      throw new ToolError(
        `scene "${scene.id}" with layout fullscreen-avatar requires avatarVideoPath`,
      );
    }
    return {
      inputs: [scene.avatarVideoPath, scene.audioPath],
      filterComplex: `[0:v]${scaleCanvas}[vout]`,
      mapVideo: "[vout]",
      mapAudio: "1:a",
    };
  }

  if (scene.layout === "screen-only") {
    if (!scene.screenVideoPath) {
      throw new ToolError(`scene "${scene.id}" with layout screen-only requires screenVideoPath`);
    }
    return {
      inputs: [scene.screenVideoPath, scene.audioPath],
      filterComplex: `[0:v]${scaleCanvas},tpad=stop_mode=clone:stop=-1[vout]`,
      mapVideo: "[vout]",
      mapAudio: "1:a",
    };
  }

  if (!scene.screenVideoPath || !scene.avatarVideoPath) {
    throw new ToolError(
      `scene "${scene.id}" with layout ${scene.layout} requires both screenVideoPath and avatarVideoPath`,
    );
  }
  const margin = 32;
  const left = scene.layout === "pip-bottom-left" ? margin : `W-w-${margin}`;
  const bottom = scene.removeBackground || scene.chromaKey ? "H-h" : `H-h-${margin}`;
  const position = `${left}:${bottom}`;
  const chromaFilter = scene.removeBackground
    ? "[3:v]alphamerge,"
    : scene.chromaKey
      ? "chromakey=0x00FF00:0.18:0.08,"
      : "";

  return {
    inputs: [scene.screenVideoPath, scene.avatarVideoPath, scene.audioPath],
    filterComplex: [
      `[0:v]${scaleCanvas},tpad=stop_mode=clone:stop=-1[base]`,
      `[1:v]${chromaFilter}scale=${pipWidth}:-2,fps=${fps}[pip]`,
      `[base][pip]overlay=${position}:shortest=0,format=yuv420p[vout]`,
    ].join(";"),
    mapVideo: "[vout]",
    mapAudio: "2:a",
  };
}

export function hasFfmpeg(): boolean {
  try {
    resolveBinary("ffmpeg");
    return true;
  } catch {
    return false;
  }
}

async function mattePresenter(
  scene: ComposeScene,
  dir: string,
  duration: number,
  fps: number,
  run: (args: string[]) => Promise<unknown>,
) {
  if (!scene.avatarVideoPath || !scene.layout.startsWith("pip-"))
    throw new ToolError("Local matting requires a PiP presenter");
  const python = join(
    personaDir(),
    "matting",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  if (!existsSync(python))
    throw new ToolError("Install the optional matting environment in persona-setup");
  const source = join(dir, "presenter.mp4");
  const mask = join(dir, "mask.mkv");
  await run([
    "-protocol_whitelist",
    "file",
    "-i",
    scene.avatarVideoPath,
    "-an",
    "-t",
    String(duration),
    "-vf",
    `scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2,fps=${fps}`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "15",
    source,
  ]);
  await execFileAsync(python, ["-I", join(import.meta.dirname, "matte.py"), source, mask], {
    cwd: dir,
    timeout: FFMPEG_TIMEOUT_MS,
    windowsHide: true,
  });
  return { source, mask };
}

export async function composeVideo(req: ComposeRequest): Promise<ComposeResult> {
  if (!req.scenes.length) {
    throw new ToolError("compose requires at least one scene");
  }
  if (extname(req.outputPath).toLowerCase() !== ".mp4") {
    throw new ToolError("outputPath must end with .mp4");
  }
  if (existsSync(req.outputPath) && !req.overwrite) {
    throw new ToolError(`${req.outputPath} exists; pass overwrite=true to replace it`);
  }

  await preflight(req.scenes);

  let ffmpegBin: { command: string; prefixArgs: string[] };
  try {
    ffmpegBin = resolveBinary("ffmpeg");
  } catch {
    throw new ToolError("ffmpeg not found on PATH. Install it with `ops setup ops-persona`.");
  }

  const encoder = await chooseEncoder(req.encoder ?? "auto");
  const width = req.width ?? 1920;
  const height = req.height ?? 1080;
  const fps = req.fps ?? 30;
  const pipWidth = req.pipWidth ?? 360;

  const workDir = mkdtempSync(join(tmpdir(), "ops-persona-compose-"));
  try {
    const srtPath = req.outputPath.replace(/\.mp4$/i, ".srt");
    if (!req.overwrite && existsSync(srtPath)) throw new ToolError("Subtitle file already exists");
    if (width % 2 || height % 2) throw new ToolError("Output dimensions must be even");
    const encoded: ComposeScene[] = [];
    const lines: string[] = [];
    const run = async (args: string[]) =>
      execFileAsync(
        ffmpegBin.command,
        [...ffmpegBin.prefixArgs, "-v", "error", "-nostdin", "-y", ...args],
        { cwd: workDir, timeout: FFMPEG_TIMEOUT_MS, windowsHide: true },
      );
    for (const [i, scene] of req.scenes.entries()) {
      // Decode once to count real samples, discarding container timestamp gaps and encoder delay.
      const pcm = join(workDir, "voice.pcm");
      const raw = ["-f", "s16le", "-ar", "48000", "-ac", "2"];
      await run([
        "-protocol_whitelist",
        "file",
        "-i",
        scene.audioPath,
        "-map",
        "0:a:0",
        "-t",
        "601",
        ...raw,
        pcm,
      ]);
      const samples = statSync(pcm).size / 4;
      if (!samples || samples > 48000 * 600)
        throw new ToolError("Narration must be nonempty and at most ten minutes");
      const frames = Math.ceil(
        (scene.durationMs === undefined ? samples / 48000 : scene.durationMs / 1000) * fps,
      );
      const duration = frames / fps;
      const matte = scene.removeBackground
        ? await mattePresenter(scene, workDir, duration, fps, run)
        : undefined;
      const baseGraph = buildSceneFilterGraph(
        { ...scene, audioPath: pcm, avatarVideoPath: matte?.source ?? scene.avatarVideoPath },
        { width, height, fps, pipWidth },
      );
      if (matte) baseGraph.inputs.push(matte.mask);
      const graph = applyEdits(baseGraph, scene, width, height, fps, duration);
      const segment = `scene-${i}.mov`;
      const inputs = graph.inputs.flatMap((path) => [
        ...(path === pcm ? raw : []),
        "-protocol_whitelist",
        "file",
        "-i",
        path,
      ]);
      await run([
        ...inputs,
        "-filter_complex",
        graph.filterComplex,
        "-map",
        graph.mapVideo,
        "-map",
        graph.mapAudio,
        "-t",
        String(duration),
        ...codecArgs(encoder),
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "pcm_s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        segment,
      ]);
      encoded.push({ ...scene, durationMs: duration * 1000 });
      lines.push(`file '${segment}'`, `duration ${duration}`);
    }
    const { metadata, chapters, totalDurationMs } = chapterMetadata(encoded, fps);
    const { srt } = buildSrt(encoded);
    writeFileSync(join(workDir, "concat.txt"), `${lines.join("\n")}\n`);
    writeFileSync(join(workDir, "chapters.txt"), metadata);
    mkdirSync(dirname(req.outputPath), { recursive: true });
    let mastering = "asetpts=N/SR/TB";
    if (req.masterAudio !== false) {
      const target = "loudnorm=I=-15:TP=-1.5:LRA=7";
      const { stderr } = await run([
        "-v",
        "info",
        "-nostats",
        "-f",
        "concat",
        "-i",
        "concat.txt",
        "-vn",
        "-af",
        `${target}:print_format=json`,
        "-f",
        "null",
        "-",
      ]);
      const report = stderr.match(/\{[^{}]*"input_i"[^{}]*\}/)?.[0];
      if (!report) throw new ToolError("Missing loudness measurement");
      const stats = JSON.parse(report);
      const values = [
        stats.input_i,
        stats.input_tp,
        stats.input_lra,
        stats.input_thresh,
        stats.target_offset,
      ].map(Number);
      if (values.every(Number.isFinite)) {
        const [i, tp, lra, threshold, offset] = values;
        mastering = `${target}:measured_I=${i}:measured_TP=${tp}:measured_LRA=${lra}:measured_thresh=${threshold}:offset=${offset}:linear=true,aresample=48000,asetpts=N/SR/TB`;
      }
    }
    await run([
      "-f",
      "concat",
      "-i",
      "concat.txt",
      "-f",
      "ffmetadata",
      "-i",
      "chapters.txt",
      "-map",
      "0:v:0",
      "-map",
      "0:a:0",
      "-map_chapters",
      "1",
      "-c:v",
      "copy",
      "-af",
      mastering,
      "-c:a",
      "aac",
      "-ar",
      "48000",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      req.outputPath,
    ]);
    writeFileSync(srtPath, srt, "utf8");
    return {
      outputPath: req.outputPath,
      srtPath,
      chapters,
      encoder,
      sceneCount: encoded.length,
      totalDurationMs,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
