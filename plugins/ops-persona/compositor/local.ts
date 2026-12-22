import { execFile } from "node:child_process";
import { constants, existsSync, type Stats } from "node:fs";
import { access, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveBinary } from "../lib/core/cli.ts";
import { absPath, checkPath, isWithinRoot } from "../lib/core/paths.ts";
import { int, obj, oneOf, str, ToolError, tool } from "../lib/core/schema-helpers.ts";
import { sanitizeErrorText } from "../providers/job-error.ts";
import type { ComposeScene, SceneCue } from "../types.ts";

export const encoderOption = oneOf(
  ["auto", "cpu", "nvenc"],
  "Auto tests NVIDIA H.264 encoding and falls back to software.",
  "auto",
);
export type Encoder = "auto" | "cpu" | "nvenc";

export interface PreflightIssue {
  sceneIndex: number;
  sceneId: string;
  field: "audioPath" | "screenVideoPath" | "avatarVideoPath" | "cue";
  cueIndex?: number | undefined;
  cueKind?: SceneCue["kind"] | undefined;
  path: string;
  reason: "missing" | "not_file" | "unreadable";
}

export interface ResolveFontOptions {
  fontPath?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  exists?: ((path: string) => boolean) | undefined;
}

const WINDOWS_FONT_FILES = [
  "segoeui.ttf",
  "arial.ttf",
  "calibri.ttf",
  "tahoma.ttf",
  "verdana.ttf",
] as const;

const MACOS_FONT_CANDIDATES = [
  "/System/Library/Fonts/Supplemental/Arial.ttf",
  "/System/Library/Fonts/SFNS.ttf",
  "/System/Library/Fonts/Helvetica.ttc",
  "/System/Library/Fonts/HelveticaNeue.ttc",
  "/Library/Fonts/Arial.ttf",
] as const;

const LINUX_FONT_CANDIDATES = [
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
  "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
  "/usr/share/fonts/TTF/DejaVuSans.ttf",
  "/usr/share/fonts/dejavu/DejaVuSans.ttf",
  "/usr/share/fonts/noto/NotoSans-Regular.ttf",
  "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
  "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
] as const;

const execute = promisify(execFile);

function ffmpeg(args: string[], cwd?: string, timeout = 60000) {
  const { command, prefixArgs } = resolveBinary("ffmpeg");
  return execute(command, [...prefixArgs, "-v", "error", "-nostdin", ...args], {
    cwd,
    timeout,
    windowsHide: true,
  });
}

export async function chooseEncoder(
  mode: Encoder,
  probe = async () => {
    await ffmpeg(
      [
        "-f",
        "lavfi",
        "-i",
        "color=size=640x360",
        "-frames:v",
        "1",
        "-c:v",
        "h264_nvenc",
        "-f",
        "null",
        "-",
      ],
      undefined,
      10000,
    );
  },
) {
  if (mode !== "cpu") {
    try {
      await probe();
      return "nvenc" as const;
    } catch {
      if (mode === "nvenc")
        throw new ToolError(
          "NVENC probe failed. Check FFmpeg and the NVIDIA driver or select cpu.",
        );
    }
  }
  return "cpu" as const;
}

export function codecArgs(encoder: Exclude<Encoder, "auto">) {
  return encoder === "nvenc"
    ? ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "17", "-b:v", "0"]
    : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "17"];
}

/** Return a concise, relative or home-anonymized path suitable for error diagnostics. */
export function sanitizeMediaPath(
  filePath: string,
  opts?: { cwd?: string | undefined; home?: string | undefined },
): string {
  const cwd = opts?.cwd ?? process.cwd();
  const home = opts?.home ?? homedir();
  let formatted: string;
  if (isAbsolute(filePath)) {
    const resolved = resolve(filePath);
    if (cwd && isWithinRoot(resolved, cwd)) {
      formatted = relative(resolve(cwd), resolved).replace(/\\/g, "/") || basename(resolved);
    } else if (home && isWithinRoot(resolved, home)) {
      const rel = relative(resolve(home), resolved).replace(/\\/g, "/");
      formatted = rel ? `~/${rel}` : "~";
    } else {
      formatted = filePath.replace(/\\/g, "/");
    }
  } else {
    formatted = filePath.replace(/\\/g, "/");
  }
  return sanitizeErrorText(formatted, 300);
}

async function checkReadableFile(filePath: string): Promise<PreflightIssue["reason"] | null> {
  let st: Stats;
  try {
    st = await stat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EACCES" || code === "EPERM" ? "unreadable" : "missing";
  }
  if (!st.isFile()) return "not_file";
  try {
    await access(filePath, constants.R_OK);
  } catch {
    return "unreadable";
  }
  return null;
}

/** Validate every local media/cutaway/audio path referenced by scenes and cues before invoking FFmpeg. */
export async function inspectComposeMedia(
  scenes: ComposeScene[],
  opts?: { cwd?: string | undefined; home?: string | undefined },
): Promise<PreflightIssue[]> {
  const issues: PreflightIssue[] = [];
  const cache = new Map<string, PreflightIssue["reason"] | null>();

  const verify = async (
    sceneIndex: number,
    sceneId: string,
    field: PreflightIssue["field"],
    filePath: string,
    cueIndex?: number,
    cueKind?: SceneCue["kind"],
  ) => {
    let reason = cache.get(filePath);
    if (reason === undefined) {
      reason = await checkReadableFile(filePath);
      cache.set(filePath, reason);
    }
    if (reason) {
      issues.push({
        sceneIndex,
        sceneId,
        field,
        ...(cueIndex !== undefined ? { cueIndex } : {}),
        ...(cueKind !== undefined ? { cueKind } : {}),
        path: sanitizeMediaPath(filePath, opts),
        reason,
      });
    }
  };

  for (const [index, scene] of scenes.entries()) {
    const sceneIndex = index + 1;
    await verify(sceneIndex, scene.id, "audioPath", scene.audioPath);
    if (scene.screenVideoPath) {
      await verify(sceneIndex, scene.id, "screenVideoPath", scene.screenVideoPath);
    }
    if (scene.avatarVideoPath) {
      await verify(sceneIndex, scene.id, "avatarVideoPath", scene.avatarVideoPath);
    }
    for (const [cueIdx, cue] of (scene.cues ?? []).entries()) {
      if (cue.path) {
        await verify(sceneIndex, scene.id, "cue", cue.path, cueIdx + 1, cue.kind);
      }
    }
  }
  return issues;
}

/** Format structured preflight issues into a concise user-facing error message. */
export function formatPreflightError(issues: PreflightIssue[]): string {
  const lines = issues.map((issue) => {
    const location =
      issue.field === "cue"
        ? `cue ${issue.cueIndex ?? 0} (${issue.cueKind ?? "media"})`
        : issue.field;
    return `- scene ${issue.sceneIndex} ("${issue.sceneId}") ${location} [${issue.reason}]: ${issue.path}`;
  });
  return `Preflight failed: ${issues.length} missing or unreadable media file(s):\n${lines.join("\n")}`;
}

export async function preflight(
  scenes: ComposeScene[],
  opts?: { cwd?: string | undefined; home?: string | undefined },
): Promise<void> {
  const issues = await inspectComposeMedia(scenes, opts);
  if (issues.length > 0) {
    throw new ToolError(formatPreflightError(issues));
  }
}

/** Resolve an explicit or platform-standard font file for FFmpeg drawtext without relying on fontconfig. */
export function resolveDrawtextFont(opts: ResolveFontOptions = {}): string | undefined {
  const exists = opts.exists ?? existsSync;
  if (opts.fontPath) {
    if (!exists(opts.fontPath)) {
      throw new ToolError(`Font file not found: ${sanitizeMediaPath(opts.fontPath)}`);
    }
    return opts.fontPath;
  }

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  if (platform === "win32") {
    const windir = (env.WINDIR || env.SystemRoot || "C:\\Windows").replace(/[\\/]+$/, "");
    for (const fontName of WINDOWS_FONT_FILES) {
      const candidate = `${windir}\\Fonts\\${fontName}`;
      if (exists(candidate)) return candidate;
    }
    throw new ToolError(
      "No system font found for FFmpeg drawtext on Windows (checked WINDIR\\Fonts). Pass fontPath with an explicit .ttf/.otf font file.",
    );
  }

  const candidates = platform === "darwin" ? MACOS_FONT_CANDIDATES : LINUX_FONT_CANDIDATES;
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/** Escape a local font path for use inside single quotes in an FFmpeg drawtext filter (`fontfile='...'`). */
export function escapeDrawtextPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/'/g, "'\\\\\\''").replace(/:/g, "\\:");
}

/** Build one FFmpeg drawtext filter string for a motion card text line. */
export function buildDrawtextFilter(opts: {
  fontFile?: string | undefined;
  textFile: string;
  fontSize: number;
  fontColor: string;
  yCenter: number;
  delaySec: number;
}): string {
  const fontArg = opts.fontFile ? `fontfile='${escapeDrawtextPath(opts.fontFile)}':` : "";
  return `drawtext=${fontArg}textfile=${opts.textFile}:expansion=none:fontsize=${opts.fontSize}:fontcolor=0x${opts.fontColor}:x=(w-tw)/2:y='${opts.yCenter}-th/2+100*pow(1-clip((t-${opts.delaySec})/0.32,0,1),3)'`;
}

export const motionCard = tool({
  name: "persona_motion_card",
  title: "Render a local motion card",
  tier: "write",
  description:
    "Create a 1080p animated title, chapter or reaction MP4 with an optional synthesized accent. Local FFmpeg only. Automatically resolves a system font (or optional fontPath) for drawtext without requiring fontconfig.",
  input: obj(
    {
      outputPath: absPath("New MP4 destination."),
      title: str("Headline.", { minLength: 1, maxLength: 64 }),
      subtitle: str("Supporting line.", { maxLength: 100 }),
      fontPath: absPath("Optional absolute path to a local .ttf/.otf/.ttc font file for drawtext."),
      theme: oneOf(["paper", "night"], "Card palette.", "paper"),
      sound: oneOf(["silent", "click", "chime"], "Original accent.", "silent"),
      durationMs: int("Duration in milliseconds.", { minimum: 500, maximum: 15000, default: 3000 }),
      encoder: encoderOption,
    },
    ["outputPath", "title"],
  ),
  scope: (a, pcfg) => {
    for (const p of [a.outputPath, a.fontPath].filter((x): x is string => Boolean(x))) {
      try {
        checkPath(p, pcfg.scope.allowedRoots, "persona");
      } catch (err) {
        return (err as Error).message;
      }
    }
    return undefined;
  },
  summarize: (a) => `render ${a.durationMs} ms local card`,
  run: async (a, ctx) => {
    const output = checkPath(a.outputPath, ctx.provider.scope.allowedRoots, "persona");
    if (!/\.mp4$/i.test(output)) throw new ToolError("Expected an MP4 output");
    const checkedFontPath = a.fontPath
      ? checkPath(a.fontPath, ctx.provider.scope.allowedRoots, "persona")
      : undefined;
    const fontFile = resolveDrawtextFont({ fontPath: checkedFontPath });
    const encoder = await chooseEncoder(a.encoder);
    const cwd = await mkdtemp(join(tmpdir(), "persona-card-"));
    try {
      const [bg, fg, accent] =
        a.theme === "night" ? ["142e2a", "f8f4ea", "fa9662"] : ["f8f4ea", "142e2a", "ac4121"];
      const duration = a.durationMs / 1000;
      const filters: string[] = [];
      for (const [i, text] of [a.title, a.subtitle].entries()) {
        if (!text) continue;
        if (/[\r\n\0]/.test(text)) throw new ToolError("Card lines must be single-line text");
        const file = `line${i}.txt`;
        await writeFile(join(cwd, file), text);
        const size = Math.min(i ? 55 : 106, Math.floor(1700 / text.length));
        filters.push(
          buildDrawtextFilter({
            fontFile,
            textFile: file,
            fontSize: size,
            fontColor: i ? accent : fg,
            yCenter: i ? 640 : 450,
            delaySec: i * 0.08,
          }),
        );
      }
      const audio =
        a.sound === "silent"
          ? "anullsrc=r=48000:cl=stereo"
          : `sine=frequency=${a.sound === "click" ? 920 : 523}:sample_rate=48000,afade=t=out:st=0:d=${a.sound === "click" ? 0.06 : 0.45}`;
      await ffmpeg(
        [
          "-n",
          "-f",
          "lavfi",
          "-i",
          `color=c=0x${bg}:s=1920x1080:r=30`,
          "-f",
          "lavfi",
          "-i",
          audio,
          "-vf",
          filters.join(","),
          "-t",
          String(duration),
          ...codecArgs(encoder),
          "-c:a",
          "aac",
          "-movflags",
          "+faststart",
          output,
        ],
        cwd,
      );
      return { outputPath: output, encoder, durationMs: a.durationMs };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
});
