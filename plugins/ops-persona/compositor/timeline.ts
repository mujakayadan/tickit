import { ToolError } from "../lib/core/schema-helpers.ts";
import type { ComposeScene, SceneCue, WordTiming } from "../types.ts";
import type { FfmpegSceneArgs } from "./ffmpeg.ts";

export function captionGroups(scene: ComposeScene, duration: number): WordTiming[] {
  const words = scene.wordTimings;
  if (!words?.length) {
    const tokens = scene.captionText?.trim().split(/\s+/).filter(Boolean) ?? [];
    const count = Math.ceil(tokens.length / 9);
    return Array.from({ length: count }, (_, i) => ({
      word: tokens.slice(i * 9, i * 9 + 9).join(" "),
      startMs: (duration * i) / count,
      endMs: (duration * (i + 1)) / count,
    }));
  }
  const groups: WordTiming[] = [];
  let last = 0;
  for (const w of words) {
    if (w.startMs < last || w.endMs <= w.startMs) throw new ToolError("Invalid word alignment");
    last = w.startMs;
    if (w.startMs >= duration) break;
    const prev = groups.at(-1);
    if (
      prev &&
      prev.word.length + w.word.length < 50 &&
      w.endMs - prev.startMs < 3800 &&
      w.startMs - prev.endMs < 600 &&
      !/[.!?]$/.test(prev.word)
    ) {
      prev.word += ` ${w.word}`;
      prev.endMs = Math.min(duration, w.endMs);
    } else groups.push({ ...w, endMs: Math.min(duration, w.endMs) });
  }
  return groups;
}

export function chapterMetadata(scenes: ComposeScene[], fps: number) {
  let frames = 0;
  const chapters: { title: string; startMs: number }[] = [];
  for (const scene of scenes) {
    if (scene.chapter) {
      if (/[\r\n\0]/.test(scene.chapter)) throw new ToolError("Invalid chapter title");
      chapters.push({ title: scene.chapter, startMs: Math.round((frames * 1000) / fps) });
    }
    frames += Math.round(((scene.durationMs ?? 0) * fps) / 1000);
  }
  const totalDurationMs = Math.round((frames * 1000) / fps);
  if (chapters[0]?.startMs) chapters.unshift({ title: "Introduction", startMs: 0 });
  const metadata = `${[
    ";FFMETADATA1",
    ...chapters.map(
      ({ title, startMs }, i) =>
        `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${startMs}\nEND=${chapters[i + 1]?.startMs ?? totalDurationMs}\ntitle=${title.replace(/[\\=;#]/g, "\\$&")}`,
    ),
  ].join("\n")}\n`;
  return { metadata, chapters, totalDurationMs };
}

function focus(c: SceneCue, w: number, h: number, fps: number) {
  const { x, y, width, height, zoom = 1.35 } = c;
  if (
    x === undefined ||
    y === undefined ||
    !width ||
    !height ||
    x + width > 1 ||
    y + height > 1 ||
    c.path
  )
    throw new ToolError("Focus requires an in-frame normalized rectangle");
  const start = c.atMs / 1000,
    end = start + c.durationMs / 1000;
  const ramp = Math.min(0.5, (end - start) / 2);
  const progress = `clip(min(on/${fps}-${start},${end}-on/${fps})/${ramp},0,1)`;
  const z = `1+${zoom - 1}*(1-cos(PI*${progress}))/2`;
  const box = `drawbox=x=iw*${x}:y=ih*${y}:w=iw*${width}:h=ih*${height}:color=0xf18c46@0.88:t=4:enable='between(t,${start + ramp / 2},${end - ramp / 2})'`;
  return `${box},zoompan=z='${z}':x='clip(iw*${x + width / 2}-iw/zoom/2,0,iw-iw/zoom)':y='clip(ih*${y + height / 2}-ih/zoom/2,0,ih-ih/zoom)':d=1:s=${w}x${h}:fps=${fps}`;
}

export function applyEdits(
  graph: FfmpegSceneArgs,
  scene: ComposeScene,
  w: number,
  h: number,
  fps: number,
  duration: number,
) {
  const camera = (scene.cues ?? [])
    .filter((c) => c.kind === "focus")
    .map((c) => focus(c, w, h, fps));
  const target = scene.layout.startsWith("pip-") ? "base" : "vout";
  const parts = [
    camera.length
      ? graph.filterComplex.replace(`[${target}]`, `,${camera.join(",")}[${target}]`)
      : graph.filterComplex,
  ];
  const inputs = [...graph.inputs];
  let video = "canvas",
    audio = "voice",
    visualEnd = 0;
  parts.push(`[${graph.mapAudio}]asetpts=N/SR/TB,apad,atrim=duration=${duration}[voice]`);
  parts.push(`[vout]setsar=1,tpad=stop_mode=clone:stop=-1,trim=duration=${duration}[canvas]`);

  for (const [i, c] of [...(scene.cues ?? [])].sort((a, b) => a.atMs - b.atMs).entries()) {
    if (c.atMs + c.durationMs > duration * 1000 + 1)
      throw new ToolError("Cue exceeds scene duration");
    if (c.kind !== "sound") {
      if (c.atMs < visualEnd) throw new ToolError("Visual cues must not overlap");
      visualEnd = c.atMs + c.durationMs;
    }
    if (c.kind === "focus") continue;
    if (!c.path) throw new ToolError("Media cue requires a local path");
    const input = inputs.push(c.path) - 1;
    const len = c.durationMs / 1000;
    if (c.kind === "sound") {
      parts.push(
        `[${input}:a]asetpts=N/SR/TB,atrim=duration=${len},volume=0.22,afade=t=out:st=${Math.max(0, len - 0.05)}:d=0.05,adelay=${c.atMs}:all=1[s${i}]`,
      );
      parts.push(`[${audio}][s${i}]amix=inputs=2:duration=first:normalize=0[a${i}]`);
      audio = `a${i}`;
    } else {
      if (c.kind === "reaction" && len > 2)
        throw new ToolError("Reactions are limited to two seconds");
      parts.push(
        `[${input}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,fps=${fps},trim=duration=${len},setpts=PTS-STARTPTS+${c.atMs}/1000/TB[cut${i}]`,
      );
      parts.push(
        `[${video}][cut${i}]overlay=eof_action=pass:repeatlast=0:enable='between(t,${c.atMs / 1000},${visualEnd / 1000})'[v${i}]`,
      );
      video = `v${i}`;
    }
  }
  return { inputs, filterComplex: parts.join(";"), mapVideo: `[${video}]`, mapAudio: `[${audio}]` };
}
