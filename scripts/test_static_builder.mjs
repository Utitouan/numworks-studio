#!/usr/bin/env node
/**
 * CI smoke & unit test for docs/nwa-builder.js (GitHub Pages static builder).
 * Verifies VFR coalescing, temporal denoise, profiles.json loading, LZ4 icon encoding,
 * NWM2 packing, and ARM ELF32 template patching.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const builder = require(path.join(root, "docs", "nwa-builder.js"));
const profiles = JSON.parse(fs.readFileSync(path.join(root, "docs", "profiles.json"), "utf8"));

// 1. ASCII & filename helpers
assert.equal(builder.sanitizeAscii("Vidéo d'été !", 28, "app"), "Video d'ete !");
assert.equal(builder.slugifyFilename("Ma Vidéo 2026"), "ma-video-2026.nwa");

// 2. Shared profiles.json resolution
const profAuto = builder.resolveProfileClient("auto", 25, "auto", profiles);
assert.equal(profAuto.resMode, "320x240");
assert.equal(profAuto.fps, 15);
const profMax = builder.resolveProfileClient("max", 180, "auto", profiles);
assert.equal(profMax.resMode, "160x120");
assert.equal(profMax.usePframes, true);

// 3. VFR repeat coalescing (bits 26..31)
const vfrEntries = [
  { data: new Uint8Array([1, 2, 3, 4]), flags: builder.FRAME_FLAG_KEYFRAME | builder.FRAME_FLAG_SHARED_HDR, caption: "A" },
];
assert.equal(builder.pushSkipOrCoalesce(vfrEntries, "A"), true);
assert.equal(builder.pushSkipOrCoalesce(vfrEntries, "A"), true);
assert.equal(vfrEntries.length, 1);
assert.equal(builder.countTotalTicks(vfrEntries), 3);
// Caption change forces a separate entry
assert.equal(builder.pushSkipOrCoalesce(vfrEntries, "B"), false);
assert.equal(vfrEntries.length, 2);
assert.equal(builder.countTotalTicks(vfrEntries), 4);

// 4. Temporal denoise gate
const ref = new Uint8ClampedArray([100, 100, 100, 255, 50, 50, 50, 255]);
const cur = new Uint8ClampedArray([103, 98, 102, 255, 180, 180, 180, 255]);
const touched = builder.applyTemporalDenoise(cur, ref);
assert.equal(touched, true);
assert.equal(cur[0], 101); // noise <= 4 damped toward ref
assert.equal(cur[4], 180); // real motion > 4 preserved

// 5. LZ4 NWI icon + NWM2 blob + ELF32 template patching
const rgba = new Uint8ClampedArray(55 * 56 * 4);
rgba.fill(200);
const nwi = builder.rgbaToNwi(rgba);
assert.ok(nwi.length > 0 && nwi.length < 55 * 56 * 2, "NWI compressed size invalid");

const mediaBlob = builder.packNwm2Blob(
  builder.MEDIA_MODE_VIDEO,
  67,
  builder.MEDIA_FLAG_LOOP,
  new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  vfrEntries
);
assert.equal(new DataView(mediaBlob.buffer).getUint32(0, true), 0x4e574d32);

const templatePath = process.argv[2] || path.join(root, "docs", "assets", "template.nwa");
const outPath = process.argv[3] || "/tmp/test_static.nwa";
const templateBytes = new Uint8Array(fs.readFileSync(templatePath));
const patched = builder.patchNwaTemplate(templateBytes, {
  appName: "StaticCI",
  iconNwi: nwi,
  mediaBlob,
});

assert.equal(patched[0], 0x7f);
assert.equal(patched[1], 0x45);
assert.equal(patched[2], 0x4c);
assert.equal(patched[3], 0x46);
fs.writeFileSync(outPath, patched);
console.log(`OK: static builder patched ${patched.length} bytes -> ${outPath}`);
