import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
  buildSceneFilterGraph,
  buildSrt,
  isVideoFile,
  parseSampleMetrics,
} from "../plugins/ops-persona/compositor/ffmpeg.ts";
import {
  applyEdits,
  captionGroups,
  chapterMetadata,
} from "../plugins/ops-persona/compositor/timeline.ts";
import {
  alignmentToWordTimings,
  createElevenLabsProvider,
} from "../plugins/ops-persona/providers/elevenlabs.ts";
import { createHeyGenProvider, mapHeyGenStatus } from "../plugins/ops-persona/providers/heygen.ts";
import {
  createLocalAvatarProvider,
  createLocalVoiceProvider,
  resolveLocalBaseUrl,
} from "../plugins/ops-persona/providers/local-http.ts";
import { mapTavusStatus } from "../plugins/ops-persona/providers/tavus.ts";
import type { ComposeScene, SceneCue } from "../plugins/ops-persona/types.ts";
import {
  assertProfileName,
  computeCacheKey,
  deleteProfile,
  getProfile,
  listProfiles,
  saveProfile,
} from "../plugins/ops-persona/vault.ts";

let workDir = "";
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "ops-persona-test-"));
  setEnv("OPS_PERSONA_DIR", workDir);
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe("ops-persona vault", () => {
  it("validates profile slugs and rejects traversal", () => {
    assert.equal(assertProfileName("default"), "default");
    assert.equal(assertProfileName("founder_1-v2"), "founder_1-v2");
    assert.throws(() => assertProfileName("../escape"));
    assert.throws(() => assertProfileName("UpperCase"));
  });

  it("saves, lists, fetches, and deletes profiles", () => {
    const now = "2026-01-01T00:00:00.000Z";
    saveProfile({
      name: "founder",
      createdAt: now,
      updatedAt: now,
      consentRecordedAt: now,
      voice: { provider: "elevenlabs", voiceId: "v_123" },
    });
    assert.equal(listProfiles().length, 1);
    assert.equal(getProfile("founder")?.voice?.voiceId, "v_123");
    assert.equal(deleteProfile("founder"), true);
    assert.equal(getProfile("founder"), null);
  });

  it("produces deterministic content-address cache keys regardless of key order", () => {
    const a = computeCacheKey({ text: "hello", voiceId: "v1", speed: 1 });
    const b = computeCacheKey({ speed: 1, voiceId: "v1", text: "hello" });
    assert.equal(a, b);
    assert.match(a, /^[a-f0-9]{64}$/);
  });
});

describe("ElevenLabs adapter", () => {
  it("converts character-level alignment into word timings", () => {
    const { wordTimings, durationMs } = alignmentToWordTimings({
      characters: ["H", "i", " ", "Y", "a", "r", "b", "a"],
      character_start_times_seconds: [0.0, 0.08, 0.16, 0.2, 0.28, 0.35, 0.42, 0.5],
      character_end_times_seconds: [0.08, 0.16, 0.2, 0.28, 0.35, 0.42, 0.5, 0.62],
    });
    assert.deepEqual(wordTimings, [
      { word: "Hi", startMs: 0, endMs: 160 },
      { word: "Yarba", startMs: 200, endMs: 620 },
    ]);
    assert.equal(durationMs, 620);
  });

  it("synthesizes speech and writes decoded audio via mocked fetch", async () => {
    setEnv("ELEVENLABS_API_KEY", "test-eleven-key");
    const audioBytes = Buffer.from("FAKE_MP3_BYTES");
    const mockFetch: typeof fetch = async (input, init) => {
      assert.match(String(input), /\/text-to-speech\/voice_abc\/with-timestamps$/);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers["xi-api-key"], "test-eleven-key");
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
        voice_settings?: Record<string, unknown>;
      };
      assert.equal(parsedBody.voice_settings?.stability, 0.4);
      assert.equal(parsedBody.voice_settings?.similarity_boost, 0.92);
      assert.equal(parsedBody.voice_settings?.style, 0.2);
      assert.equal(parsedBody.voice_settings?.use_speaker_boost, true);
      return new Response(
        JSON.stringify({
          audio_base64: audioBytes.toString("base64"),
          alignment: {
            characters: ["O", "k"],
            character_start_times_seconds: [0, 0.1],
            character_end_times_seconds: [0.1, 0.25],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider = createElevenLabsProvider(mockFetch);
    const out = join(workDir, "speech.mp3");
    const res = await provider.synthesize({
      voiceId: "voice_abc",
      text: "Ok",
      stability: 0.4,
      similarityBoost: 0.92,
      style: 0.2,
      useSpeakerBoost: true,
      outputPath: out,
    });
    assert.equal(res.durationMs, 250);
    assert.deepEqual(res.wordTimings, [{ word: "Ok", startMs: 0, endMs: 250 }]);
    assert.equal(readFileSync(out, "utf8"), "FAKE_MP3_BYTES");
  });
});

describe("HeyGen & Tavus adapters", () => {
  it("maps provider job statuses consistently", () => {
    assert.equal(mapHeyGenStatus("pending"), "queued");
    assert.equal(mapHeyGenStatus("processing"), "running");
    assert.equal(mapHeyGenStatus("completed"), "done");
    assert.equal(mapHeyGenStatus("failed"), "failed");

    assert.equal(mapTavusStatus("queued"), "queued");
    assert.equal(mapTavusStatus("generating"), "running");
    assert.equal(mapTavusStatus("ready"), "done");
    assert.equal(mapTavusStatus("error"), "failed");
  });

  it("rejects mode=3d on HeyGen with a clear error", async () => {
    setEnv("HEYGEN_API_KEY", "test-heygen-key");
    const provider = createHeyGenProvider();
    await assert.rejects(
      () =>
        provider.enrollLikeness({
          name: "founder",
          mediaPaths: [join(workDir, "video.mp4")],
          mode: "3d",
        }),
      /does not support mode "3d"/,
    );
  });

  it("enrolls a photo avatar look via /v3/assets + /v3/avatars and renders via /v3/videos", async () => {
    setEnv("HEYGEN_API_KEY", "test-heygen-key");
    const portraitFile = join(workDir, "portrait.png");
    writeFileSync(portraitFile, "FAKE_PNG");
    const audioFile = join(workDir, "narration.mp3");
    writeFileSync(audioFile, "FAKE_AUDIO");

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v3/assets")) {
        return new Response(JSON.stringify({ data: { asset_id: "ast_99" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/v3/avatars")) {
        return new Response(JSON.stringify({ data: { avatar_item: { id: "look_123" } } }), {
          status: 200,
        });
      }
      if (url.endsWith("/v3/videos")) {
        return new Response(JSON.stringify({ data: { video_id: "vid_42" } }), { status: 200 });
      }
      if (url.endsWith("/v3/videos/vid_42")) {
        return new Response(
          JSON.stringify({
            data: {
              status: "completed",
              video_url: "https://cdn.heygen.test/vid_42.mp4",
              duration: 4.5,
            },
          }),
          { status: 200 },
        );
      }
      if (url === "https://cdn.heygen.test/vid_42.mp4") {
        return new Response(Buffer.from("FAKE_MP4"), { status: 200 });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const provider = createHeyGenProvider(mockFetch);
    const enrolled = await provider.enrollLikeness({
      name: "default",
      mediaPaths: [portraitFile],
      mode: "talking_head",
    });
    assert.equal(enrolled.avatarId, "look_123");

    const { jobId } = await provider.submitRender({
      avatarId: enrolled.avatarId,
      audioPath: audioFile,
      framing: "pip",
      background: "chroma",
    });
    assert.equal(jobId, "vid_42");

    const cacheMp4 = join(workDir, "avatar.mp4");
    const job = await provider.getJob(jobId, cacheMp4);
    assert.equal(job.status, "done");
    assert.equal(job.durationMs, 4500);
    assert.equal(job.videoPath, cacheMp4);
    assert.equal(existsSync(cacheMp4), true);
  });
});

describe("local-http adapter", () => {
  it("allows loopback http and remote https, rejects remote plain http", () => {
    assert.equal(resolveLocalBaseUrl("http://127.0.0.1:8765/"), "http://127.0.0.1:8765");
    assert.equal(
      resolveLocalBaseUrl("https://gpu.example.com/api/"),
      "https://gpu.example.com/api",
    );
    assert.throws(() => resolveLocalBaseUrl("http://example.com:8765"));
    assert.throws(() => resolveLocalBaseUrl("http://169.254.169.254/latest/meta-data"));
  });

  it("supports both talking_head and 3d capabilities", () => {
    const voice = createLocalVoiceProvider(fetch, "http://127.0.0.1:8765");
    const avatar = createLocalAvatarProvider(fetch, "http://127.0.0.1:8765");
    assert.equal(voice.isConfigured(), true);
    assert.equal(avatar.capabilities.view3d, true);
  });
});

describe("FFmpeg compositor helpers", () => {
  it("builds PiP filter graph with optional chroma key", () => {
    const graph = buildSceneFilterGraph(
      {
        id: "scene-1",
        layout: "pip-bottom-right",
        screenVideoPath: "/tmp/screen.mp4",
        avatarVideoPath: "/tmp/avatar.mp4",
        audioPath: "/tmp/audio.mp3",
        chromaKey: true,
      },
      { width: 1920, height: 1080, fps: 30, pipWidth: 360 },
    );
    assert.equal(graph.inputs.length, 3);
    assert.match(graph.filterComplex, /chromakey=0x00FF00/);
    assert.match(graph.filterComplex, /overlay=W-w-32:H-h/);
    assert.equal(graph.mapAudio, "2:a");
  });

  it("generates sequential SRT captions", () => {
    const { srt, totalDurationMs } = buildSrt([
      {
        id: "intro",
        layout: "fullscreen-avatar",
        avatarVideoPath: "/tmp/a.mp4",
        audioPath: "/tmp/a.mp3",
        captionText: "Welcome to Yarba.",
        durationMs: 3200,
      },
      {
        id: "walkthrough",
        layout: "screen-only",
        screenVideoPath: "/tmp/b.mp4",
        audioPath: "/tmp/b.mp3",
        captionText: "Here is the dashboard.",
        durationMs: 4800,
      },
    ]);
    assert.equal(totalDurationMs, 8000);
    assert.match(srt, /00:00:00,000 --> 00:00:03,200\nWelcome to Yarba\./);
    assert.match(srt, /00:00:03,200 --> 00:00:08,000\nHere is the dashboard\./);
  });

  it("detects video extensions for auto-extraction", () => {
    assert.equal(isVideoFile("/tmp/calib.mp4"), true);
    assert.equal(isVideoFile("/tmp/calib.MOV"), true);
    assert.equal(isVideoFile("/tmp/voice.wav"), false);
  });

  it("flags silent audio tracks and accepts healthy 1080p calibration samples", () => {
    const silentStderr = [
      "Duration: 00:01:47.54, start: 0.000000, bitrate: 17769 kb/s",
      "  Stream #0:0[0x1](und): Video: h264 (Main), yuvj420p, 1920x1080, 29.50 fps",
      "  Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo, fltp, 192 kb/s",
      "[Parsed_volumedetect_0] mean_volume: -91.0 dB",
      "[Parsed_volumedetect_0] max_volume: -91.0 dB",
    ].join("\n");
    const silent = parseSampleMetrics("/tmp/muted.mp4", silentStderr);
    assert.equal(silent.ok, false);
    assert.equal(silent.video?.width, 1920);
    assert.equal(silent.video?.height, 1080);
    assert.ok(silent.issues.some((i) => i.code === "silent_audio" && i.severity === "error"));

    const healthyStderr = silentStderr
      .replace("mean_volume: -91.0 dB", "mean_volume: -21.4 dB")
      .replace("max_volume: -91.0 dB", "max_volume: -3.2 dB");
    const healthy = parseSampleMetrics("/tmp/good.mp4", healthyStderr);
    assert.equal(healthy.ok, true);
    assert.equal(healthy.issues.length, 0);
    assert.equal(healthy.audio?.sampleRateHz, 48000);
  });
});

describe("presentation timeline", () => {
  const scene: ComposeScene = {
    id: "capture",
    layout: "screen-only",
    audioPath: "voice.wav",
    screenVideoPath: "screen.mp4",
    durationMs: 3000,
  };
  const graph = buildSceneFilterGraph(scene, { width: 1280, height: 720, fps: 30, pipWidth: 250 });
  const edit = (...cues: SceneCue[]) => applyEdits(graph, { ...scene, cues }, 1280, 720, 30, 3);
  const focus: SceneCue = {
    kind: "focus",
    atMs: 250,
    durationMs: 1400,
    x: 0.2,
    y: 0.3,
    width: 0.4,
    height: 0.25,
  };
  const reaction: SceneCue = {
    kind: "reaction",
    path: "reaction.mp4",
    atMs: 1700,
    durationMs: 1100,
  };
  it("uses the same frame boundaries for captions and metadata", () => {
    const scenes = [
      { ...scene, durationMs: 1000 / 30 },
      {
        ...scene,
        chapter: "Setup #1; ready",
        wordTimings: [
          { word: "Hello", startMs: 55, endMs: 420 },
          { word: "world.", startMs: 430, endMs: 840 },
        ],
      },
    ];
    const { chapters, metadata, totalDurationMs } = chapterMetadata(scenes, 30);
    assert.equal(chapters[0]?.title, "Introduction");
    assert.equal(chapters[1]?.startMs, 33);
    assert.match(metadata, /END=3033/);
    assert.ok(metadata.includes("Setup \\#1\\; ready"));
    const captions = buildSrt(scenes);
    assert.equal(captions.totalDurationMs, totalDurationMs);
    assert.match(captions.srt, /00:00:00,088 --> 00:00:00,873\nHello world\./);
  });
  it("bounds caption groups and rejects reversed timings", () => {
    assert.equal(
      captionGroups(
        { ...scene, captionText: "one two three four five six seven eight nine ten" },
        3000,
      ).length,
      2,
    );
    assert.throws(
      () =>
        captionGroups({ ...scene, wordTimings: [{ word: "word", startMs: 8, endMs: 1 }] }, 3000),
      /alignment/,
    );
  });
  it("mutes reactions and mixes an independently delayed accent", () => {
    const g = edit(focus, reaction, {
      kind: "sound",
      atMs: 1740,
      durationMs: 100,
      path: "tick.wav",
    });
    assert.deepEqual(g.inputs, ["screen.mp4", "voice.wav", "reaction.mp4", "tick.wav"]);
    assert.match(g.filterComplex, /zoompan/);
    assert.match(g.filterComplex, /drawbox/);
    assert.match(g.filterComplex, /adelay=1740/);
    assert.doesNotMatch(g.filterComplex, /\[2:a\]/);
    assert.equal(g.mapAudio, "[a2]");
  });
  it("keeps inserts short and visual decisions unambiguous", () => {
    assert.throws(() => edit({ ...focus, x: 0.9 }), /rectangle/);
    assert.throws(() => edit(focus, { ...reaction, atMs: 900 }), /overlap/);
    assert.throws(() => edit({ ...reaction, atMs: 0, durationMs: 2001 }), /two seconds/);
    assert.throws(() => edit({ ...reaction, atMs: 2200 }), /duration/);
    assert.throws(() => edit({ kind: "animation", atMs: 0, durationMs: 200 }), /local path/);
  });
});
