import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import {
  buildDrawtextFilter,
  chooseEncoder,
  escapeDrawtextPath,
  inspectComposeMedia,
  preflight,
  resolveDrawtextFont,
  sanitizeMediaPath,
} from "../plugins/ops-persona/compositor/local.ts";
import { alignedTrack, parseSrt } from "../plugins/ops-persona/compositor/subtitles.ts";

it("probes NVENC only when requested and respects forced modes", async () => {
  const failure = async () => {
    throw new Error("not supported");
  };
  assert.equal(await chooseEncoder("auto", async () => {}), "nvenc");
  assert.equal(await chooseEncoder("auto", failure), "cpu");
  await assert.rejects(chooseEncoder("nvenc", failure), /NVENC/);
  let calls = 0;
  await chooseEncoder("cpu", async () => {
    calls++;
  });
  assert.equal(calls, 0);
});

it("stops a storyboard with missing media before rendering and reports every missing scene and cue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-persona-preflight-"));
  try {
    const existingAudio = join(dir, "narration.wav");
    const subDir = join(dir, "not-a-file");
    writeFileSync(existingAudio, "WAV");
    mkdirSync(subDir);

    const issues = await inspectComposeMedia(
      [
        {
          id: "intro",
          audioPath: "nonexistent-narration.wav",
          layout: "screen-only",
          screenVideoPath: subDir,
        },
        {
          id: "demo",
          audioPath: existingAudio,
          layout: "screen-only",
          screenVideoPath: join(dir, "missing-screen.mp4"),
          cues: [
            { kind: "focus", atMs: 100, durationMs: 500, x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
            { kind: "animation", atMs: 700, durationMs: 1000, path: join(dir, "cutaway.mp4") },
            { kind: "sound", atMs: 700, durationMs: 200, path: join(dir, "click.wav") },
          ],
        },
      ],
      { cwd: dir },
    );

    assert.equal(issues.length, 5);
    assert.deepEqual(issues[0], {
      sceneIndex: 1,
      sceneId: "intro",
      field: "audioPath",
      path: "nonexistent-narration.wav",
      reason: "missing",
    });
    assert.deepEqual(issues[1], {
      sceneIndex: 1,
      sceneId: "intro",
      field: "screenVideoPath",
      path: "not-a-file",
      reason: "not_file",
    });
    assert.deepEqual(issues[2], {
      sceneIndex: 2,
      sceneId: "demo",
      field: "screenVideoPath",
      path: "missing-screen.mp4",
      reason: "missing",
    });
    assert.deepEqual(issues[3], {
      sceneIndex: 2,
      sceneId: "demo",
      field: "cue",
      cueIndex: 2,
      cueKind: "animation",
      path: "cutaway.mp4",
      reason: "missing",
    });
    assert.deepEqual(issues[4], {
      sceneIndex: 2,
      sceneId: "demo",
      field: "cue",
      cueIndex: 3,
      cueKind: "sound",
      path: "click.wav",
      reason: "missing",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  await assert.rejects(
    preflight([{ id: "scene", audioPath: "nonexistent-narration.wav", layout: "screen-only" }]),
    (err: unknown) => {
      const msg = (err as Error).message;
      assert.match(msg, /scene 1 \("scene"\) audioPath \[missing\]: nonexistent-narration\.wav/);
      assert.doesNotMatch(msg, /ffmpeg/i);
      return true;
    },
  );
});

it("sanitizes media paths to cwd-relative or home-anonymized form", () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-persona-path-"));
  try {
    const insideCwd = join(dir, "clips", "cutaway.mp4");
    assert.equal(sanitizeMediaPath(insideCwd, { cwd: dir, home: tmpdir() }), "clips/cutaway.mp4");
    assert.match(
      sanitizeMediaPath(insideCwd, { cwd: join(dir, "other"), home: dir }),
      /^~\/clips\/cutaway\.mp4$/,
    );
    assert.equal(sanitizeMediaPath("media\\scene.mp4"), "media/scene.mp4");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("drawtext cross-platform font resolution and FFmpeg escaping", () => {
  it("resolves explicit fontPath first and rejects missing explicit fontPath", () => {
    const font = resolveDrawtextFont({
      fontPath: "C:\\Custom\\MyFont.ttf",
      platform: "win32",
      exists: (p) => p === "C:\\Custom\\MyFont.ttf",
    });
    assert.equal(font, "C:\\Custom\\MyFont.ttf");

    assert.throws(
      () =>
        resolveDrawtextFont({
          fontPath: "C:\\Custom\\Missing.ttf",
          platform: "win32",
          exists: () => false,
        }),
      /Font file not found/,
    );
  });

  it("resolves Windows WINDIR\\Fonts candidates and falls back from segoeui to arial/calibri", () => {
    assert.equal(
      resolveDrawtextFont({
        platform: "win32",
        env: { WINDIR: "D:\\WinNT\\" },
        exists: (p) => p === "D:\\WinNT\\Fonts\\arial.ttf",
      }),
      "D:\\WinNT\\Fonts\\arial.ttf",
    );

    assert.equal(
      resolveDrawtextFont({
        platform: "win32",
        env: {},
        exists: (p) => p === "C:\\Windows\\Fonts\\calibri.ttf",
      }),
      "C:\\Windows\\Fonts\\calibri.ttf",
    );

    assert.throws(
      () =>
        resolveDrawtextFont({
          platform: "win32",
          env: { WINDIR: "C:\\Windows" },
          exists: () => false,
        }),
      /No system font found for FFmpeg drawtext on Windows/,
    );
  });

  it("resolves macOS and Linux system font candidates and allows fontconfig fallback if absent", () => {
    assert.equal(
      resolveDrawtextFont({
        platform: "darwin",
        exists: (p) => p === "/System/Library/Fonts/SFNS.ttf",
      }),
      "/System/Library/Fonts/SFNS.ttf",
    );
    assert.equal(
      resolveDrawtextFont({
        platform: "darwin",
        exists: () => false,
      }),
      undefined,
    );

    assert.equal(
      resolveDrawtextFont({
        platform: "linux",
        exists: (p) => p === "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
      }),
      "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    );
    assert.equal(
      resolveDrawtextFont({
        platform: "linux",
        exists: () => false,
      }),
      undefined,
    );
  });

  it("escapes Windows drive colons, backslashes, and quotes for FFmpeg drawtext fontfile", () => {
    assert.equal(
      escapeDrawtextPath("C:\\Windows\\Fonts\\segoeui.ttf"),
      "C\\:/Windows/Fonts/segoeui.ttf",
    );
    assert.equal(
      escapeDrawtextPath("D:\\Team Fonts\\o'brien.ttf"),
      "D\\:/Team Fonts/o'\\\\\\''brien.ttf",
    );
    assert.equal(
      escapeDrawtextPath("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
      "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    );

    const winFilter = buildDrawtextFilter({
      fontFile: "C:\\Windows\\Fonts\\segoeui.ttf",
      textFile: "line0.txt",
      fontSize: 96,
      fontColor: "142e2a",
      yCenter: 450,
      delaySec: 0,
    });
    assert.ok(
      winFilter.startsWith(
        "drawtext=fontfile='C\\:/Windows/Fonts/segoeui.ttf':textfile=line0.txt:",
      ),
    );

    const fallbackFilter = buildDrawtextFilter({
      fontFile: undefined,
      textFile: "line0.txt",
      fontSize: 96,
      fontColor: "142e2a",
      yCenter: 450,
      delaySec: 0,
    });
    assert.ok(fallbackFilter.startsWith("drawtext=textfile=line0.txt:"));
  });
});

it("keeps SRT ranges across translations and rejects malformed cue lists", () => {
  const input =
    "1\r\n00:00:00,000 --> 00:00:01,500\r\nHello\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,000\r\nGoodbye";
  const cues = parseSrt(input);
  const output = parseSrt(alignedTrack(cues, ["Merhaba", "Görüşürüz"]));
  assert.equal(output[1]?.range, cues[1]?.range);
  assert.equal(output[1]?.text, "Görüşürüz");
  assert.throws(() => alignedTrack(cues, ["Missing"]), /exactly/);
  assert.throws(() => alignedTrack(cues, ["Hi\n\n1", "End"]), /Invalid/);
  assert.throws(() => parseSrt(input.replace("02,000", "01,000")), /Invalid/);
});
