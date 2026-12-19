import { execFile } from "node:child_process";
import { access, copyFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveBinary } from "../lib/core/cli.ts";
import { absPath, checkPath } from "../lib/core/paths.ts";
import { int, obj, oneOf, str, ToolError, tool } from "../lib/core/schema-helpers.ts";
import type { ComposeScene } from "../types.ts";

export const encoderOption = oneOf(
  ["auto", "cpu", "nvenc"],
  "Auto tests NVIDIA H.264 encoding and falls back to software.",
  "auto",
);
export type Encoder = "auto" | "cpu" | "nvenc";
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
export async function preflight(scenes: ComposeScene[]) {
  const seen = new Set<string>();
  for (const [index, scene] of scenes.entries()) {
    const paths = [
      scene.audioPath,
      scene.avatarVideoPath,
      scene.screenVideoPath,
      ...(scene.cues ?? []).map((c) => c.path),
    ];
    for (const path of paths) {
      if (!path || seen.has(path)) continue;
      seen.add(path);
      if (!(await stat(path).catch(() => null))?.isFile())
        throw new ToolError(`Missing local media at scene ${index + 1}`);
      await access(path);
    }
  }
}
export const motionCard = tool({
  name: "persona_motion_card",
  title: "Render a local motion card",
  tier: "write",
  description:
    "Create a 1080p animated title, chapter or reaction MP4 with an optional synthesized accent. Local FFmpeg only. Requires drawtext.",
  input: obj(
    {
      outputPath: absPath("New MP4 destination."),
      title: str("Headline.", { minLength: 1, maxLength: 64 }),
      subtitle: str("Supporting line.", { maxLength: 100 }),
      theme: oneOf(["paper", "night"], "Card palette.", "paper"),
      sound: oneOf(["silent", "click", "chime"], "Original accent.", "silent"),
      durationMs: int("Duration in milliseconds.", { minimum: 500, maximum: 15000, default: 3000 }),
      encoder: encoderOption,
    },
    ["outputPath", "title"],
  ),
  summarize: (a) => `render ${a.durationMs} ms local card`,
  run: async (a, ctx) => {
    const output = checkPath(a.outputPath, ctx.provider.scope.allowedRoots, "persona");
    if (!/\.mp4$/i.test(output)) throw new ToolError("Expected an MP4 output");
    const encoder = await chooseEncoder(a.encoder);
    const cwd = await mkdtemp(join(tmpdir(), "persona-card-"));
    try {
      const [bg, fg, accent] =
        a.theme === "night" ? ["142e2a", "f8f4ea", "fa9662"] : ["f8f4ea", "142e2a", "ac4121"];
      const duration = a.durationMs / 1000;
      const windows = process.platform === "win32";
      if (windows)
        await copyFile(
          join(process.env.SystemRoot ?? "", "Fonts", "segoeui.ttf"),
          join(cwd, "system.ttf"),
        );
      const filters: string[] = [];
      for (const [i, text] of [a.title, a.subtitle].entries()) {
        if (!text) continue;
        if (/[\r\n\0]/.test(text)) throw new ToolError("Card lines must be single-line text");
        const file = `line${i}.txt`;
        await writeFile(join(cwd, file), text);
        const size = Math.min(i ? 55 : 106, Math.floor(1700 / text.length));
        filters.push(
          `drawtext=${windows ? "fontfile=system.ttf:" : ""}textfile=${file}:expansion=none:fontsize=${size}:fontcolor=0x${i ? accent : fg}:x=(w-tw)/2:y='${i ? 640 : 450}-th/2+100*pow(1-clip((t-${i * 0.08})/0.32,0,1),3)'`,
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
