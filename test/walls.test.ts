import assert from "node:assert/strict";
import { test } from "node:test";
import { decode } from "jpeg-js";
import { LONGEST, MOST_BYTES, wallPhoto } from "../src/walls.ts";
import { EXIF_MARK, jpeg } from "./support/jpeg.ts";

test("an own photo is decoded and encoded again at home: no EXIF kept, at most 1920 on its longest side and 400 KB", async () => {
  const given = jpeg(2400, 1600, { exif: true, quality: 98 });
  assert.ok(given.includes(Buffer.from(EXIF_MARK)));
  const kept = await wallPhoto(given.toString("base64"));
  assert.deepEqual([kept.width, kept.height], [LONGEST, 1280]);
  assert.ok(kept.photo.length <= MOST_BYTES, String(kept.photo.length));
  assert.ok(!kept.photo.includes(Buffer.from(EXIF_MARK)), "nothing of the original's metadata");
  assert.ok(!kept.photo.includes(Buffer.from("Exif")));
  assert.deepEqual([decode(kept.photo).width, decode(kept.photo).height], [LONGEST, 1280]);
});

test("a photo that fits is kept at its size", async () => {
  const kept = await wallPhoto(jpeg(800, 600).toString("base64"));
  assert.deepEqual([kept.width, kept.height], [800, 600]);
});

test("an own photo is refused when it is no JPEG, does not decode, or a side is under 320 or over 2560 pixels", async () => {
  const refused = async (given: Buffer, detail: RegExp) =>
    assert.rejects(wallPhoto(given.toString("base64")), (e: any) => e.coded?.code === "wall invalid" && detail.test(e.coded.detail));
  await refused(Buffer.from("\x89PNG\r\n\x1a\n0000"), /not a JPEG/);
  await refused(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200, 7)]), /does not decode/);
  await refused(jpeg(300, 900), /300 by 900/);
  await refused(jpeg(2600, 400), /2600 by 400/);
});
