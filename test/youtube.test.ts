import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { callTool } from "../plugins/ops-google/lib/core/mcp-server.ts";
import google from "../plugins/ops-google/provider.ts";
import { clientFor } from "../plugins/ops-google/youtube-api.ts";

const channelId = `UC${"a".repeat(22)}`;
const videoId = "abcdefghijk";
const details = {
  title: "Demo",
  description: "Overview",
  language: "en",
  madeForKids: false,
  syntheticMedia: true,
};
const dirs: string[] = [];
async function asset(name: string, data: string | Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "media-test-"));
  dirs.push(dir);
  const file = join(dir, name);
  await writeFile(file, data);
  return file;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const channel = () => Response.json({ items: [{ id: channelId, snippet: { title: "Demo" } }] });
const video = (status = {}) =>
  Response.json({
    items: [
      {
        id: videoId,
        snippet: { channelId },
        status: {
          privacyStatus: "private",
          uploadStatus: "processed",
          embeddable: true,
          ...status,
        },
      },
    ],
  });
const tracks = (state = "serving", draft = false) =>
  Response.json({
    items: [
      {
        id: "manual",
        snippet: { language: "en", status: state, isDraft: draft, trackKind: "standard" },
      },
    ],
  });
function mock(...responses: Response[]) {
  const calls: { url: string; options: RequestInit }[] = [];
  const client = clientFor("fixture", async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return responses.shift() ?? new Response(null, { status: 500 });
  });
  return { client, calls };
}
function session(path: string) {
  return new Response(null, {
    headers: { location: `https://www.googleapis.com/upload/youtube/v3/${path}?upload_id=test` },
  });
}
it("stages private uploads in chunks without notifying subscribers", async () => {
  const data = Buffer.alloc(8 * 1024 * 1024 + 3);
  data.write("ftyp", 4);
  const file = await asset("clip.mp4", data);
  const { client, calls } = mock(
    channel(),
    session("videos"),
    new Response(null, { status: 308, headers: { Range: "bytes=0-8388607" } }),
    Response.json({ id: videoId, snippet: { channelId }, status: { privacyStatus: "private" } }),
  );
  await client.stage(channelId, file, details);
  assert.match(calls[1]?.url ?? "", /notifySubscribers=false/);
  assert.deepEqual(JSON.parse(String(calls[1]?.options.body)).status, {
    privacyStatus: "private",
    selfDeclaredMadeForKids: false,
    containsSyntheticMedia: true,
  });
  assert.equal(
    new Headers(calls[3]?.options.headers).get("content-range"),
    "bytes 8388608-8388610/8388611",
  );
});
it("rejects a wrong channel and untrusted upload destination", async () => {
  const data = await asset("clip.mp4", "0000ftypdemo");
  await assert.rejects(mock(channel()).client.stage("other", data, details), /matching/);
  const { calls, client } = mock(
    channel(),
    new Response(null, {
      headers: { location: "https://example.com/upload/youtube/v3/videos?upload_id=test" },
    }),
  );
  await assert.rejects(client.stage(channelId, data, details), /session/);
  assert.equal(calls.length, 2);
});
it("adds a separate timed Turkish track and refuses duplicates", async () => {
  const file = await asset("clip.tr.srt", "1\n00:00:00,000 --> 00:00:02,000\nGörüşürüz\n");
  const { client, calls } = mock(
    channel(),
    video(),
    tracks(),
    session("captions"),
    Response.json({ id: "caption", snippet: { status: "syncing" } }),
  );
  await client.caption(channelId, videoId, "tr", file);
  assert.deepEqual(JSON.parse(String(calls[3]?.options.body)).snippet, {
    videoId,
    language: "tr",
    name: "tr",
    isDraft: false,
  });
  await assert.rejects(
    mock(channel(), video(), tracks()).client.caption(channelId, videoId, "en", file),
    /already exists/,
  );
});
it("does not release without matching approval, processing and selected captions", async () => {
  await assert.rejects(
    callTool(google, google.tools, "google_youtube_publish", {
      channelId,
      videoId,
      languages: ["en", "tr"],
      visibility: "public",
      confirm: "wrong",
    }),
    /Confirmation mismatch/,
  );
  for (const [v, c, lang] of [
    [video(), tracks(), "tr"],
    [video(), tracks("syncing"), "en"],
    [video(), tracks("serving", true), "en"],
    [video({ uploadStatus: "uploaded" }), tracks(), "en"],
    [video({ publishAt: "scheduled" }), tracks(), "en"],
  ] as const) {
    const { client, calls } = mock(channel(), v, c);
    await assert.rejects(client.release(channelId, videoId, "public", [lang]), /requires|Missing/);
    assert.equal(calls.length, 3);
  }
});
it("releases only the selected private video and preserves status fields", async () => {
  const { client, calls } = mock(
    channel(),
    video(),
    tracks(),
    Response.json({ id: videoId, status: { privacyStatus: "unlisted" } }),
  );
  await client.release(channelId, videoId, "unlisted", ["en"]);
  assert.deepEqual(JSON.parse(String(calls[3]?.options.body)), {
    id: videoId,
    status: { privacyStatus: "unlisted", embeddable: true },
  });
});
