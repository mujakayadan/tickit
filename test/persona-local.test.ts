import assert from "node:assert/strict";
import { it } from "vitest";
import { chooseEncoder, preflight } from "../plugins/ops-persona/compositor/local.ts";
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
it("stops a storyboard with missing media before rendering", async () => {
  await assert.rejects(
    preflight([{ id: "scene", audioPath: "nonexistent-narration.wav", layout: "screen-only" }]),
    /scene 1/,
  );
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
