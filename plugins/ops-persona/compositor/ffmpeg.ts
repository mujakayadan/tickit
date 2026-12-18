import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { resolveBinary } from "../lib/core/cli.ts";
import { ToolError } from "../lib/core/schema-helpers.ts";
import type { ComposeRequest, ComposeResult, ComposeScene } from "../types.ts";

const execFileAsync = promisify(execFile);
const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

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
    const dur = Math.max(500, scene.durationMs ?? 5000);
    const text = scene.captionText?.trim();
    if (text) {
      blocks.push(
        `${index}\n${formatSrtTime(cursorMs)} --> ${formatSrtTime(cursorMs + dur)}\n${text}`,
      );
      index++;
    }
    cursorMs += dur;
  }
  return { srt: blocks.length ? `${blocks.join("\n\n")}\n` : "", totalDurationMs: cursorMs };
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
      filterComplex: `[0:v]${scaleCanvas},tpad=stop_mode=clone:stop_duration=30[vout]`,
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
  const overlayPos =
    scene.layout === "pip-bottom-left" ? `${margin}:H-h-${margin}` : `W-w-${margin}:H-h-${margin}`;
  const chromaFilter = scene.chromaKey ? "chromakey=0x00FF00:0.18:0.08," : "";

  return {
    inputs: [scene.screenVideoPath, scene.avatarVideoPath, scene.audioPath],
    filterComplex: [
      `[0:v]${scaleCanvas},tpad=stop_mode=clone:stop_duration=30[base]`,
      `[1:v]${chromaFilter}scale=${pipWidth}:-2,fps=${fps}[pip]`,
      `[base][pip]overlay=${overlayPos}:shortest=0,format=yuv420p[vout]`,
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

  let ffmpegBin: { command: string; prefixArgs: string[] };
  try {
    ffmpegBin = resolveBinary("ffmpeg");
  } catch {
    throw new ToolError("ffmpeg not found on PATH. Install it with `ops setup ops-persona`.");
  }

  const width = req.width ?? 1920;
  const height = req.height ?? 1080;
  const fps = req.fps ?? 30;
  const pipWidth = req.pipWidth ?? 360;

  const workDir = mkdtempSync(join(tmpdir(), "ops-persona-compose-"));
  try {
    const segmentPaths: string[] = [];
    for (let i = 0; i < req.scenes.length; i++) {
      const scene = req.scenes[i];
      if (!scene) continue;
      const graph = buildSceneFilterGraph(scene, { width, height, fps, pipWidth });
      const segPath = join(workDir, `scene-${String(i).padStart(3, "0")}.mp4`);
      const args: string[] = [...ffmpegBin.prefixArgs, "-y"];
      for (const inp of graph.inputs) {
        args.push("-i", inp);
      }
      args.push(
        "-filter_complex",
        graph.filterComplex,
        "-map",
        graph.mapVideo,
        "-map",
        graph.mapAudio,
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
        segPath,
      );
      await execFileAsync(ffmpegBin.command, args, {
        timeout: FFMPEG_TIMEOUT_MS,
        windowsHide: true,
      });
      segmentPaths.push(segPath);
    }

    mkdirSync(dirname(req.outputPath), { recursive: true });
    const srtPath = req.outputPath.replace(/\.mp4$/i, ".srt");
    const { srt, totalDurationMs } = buildSrt(req.scenes);
    writeFileSync(srtPath, srt, "utf8");

    const concatList = join(workDir, "concat.txt");
    const lines = segmentPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`);
    writeFileSync(concatList, `${lines.join("\n")}\n`, "utf8");

    const concatArgs = [
      ...ffmpegBin.prefixArgs,
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatList,
      "-c",
      "copy",
      req.outputPath,
    ];
    await execFileAsync(ffmpegBin.command, concatArgs, {
      timeout: FFMPEG_TIMEOUT_MS,
      windowsHide: true,
    });

    return {
      outputPath: req.outputPath,
      srtPath,
      sceneCount: segmentPaths.length,
      totalDurationMs,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
