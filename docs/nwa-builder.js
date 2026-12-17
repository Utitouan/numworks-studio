/**
 * NumWorks Media Studio — Pure-JS Static .nwa Builder (NWM2 Codec, GitHub Pages compatible)
 *
 * Features:
 *  - NWM2 unified format (Video + Photo Gallery)
 *  - Shared JPEG DQT/DHT table stripping (saves ~600 B/frame)
 *  - Inter-frame Tile-Delta P-frames over NumWorks LCD GRAM (2x-10x smaller)
 *  - 160x120 -> 320x240 RGB565 bilinear 2x upscaling + optional Grayscale
 *  - Pure-JS LZ4 NWI 55x56 icon encoder & ARM ELF32 relocatable template patcher
 */

(function (global) {
  "use strict";

  const MEDIA_MAGIC = 0x4e574d32; // "NWM2"
  const MEDIA_MODE_VIDEO = 0;
  const MEDIA_MODE_GALLERY = 1;

  const MEDIA_FLAG_LOOP = 1 << 0;
  const MEDIA_FLAG_SHOW_HUD = 1 << 1;
  const MEDIA_FLAG_SCALE_2X = 1 << 3;
  const MEDIA_FLAG_SCALE_4_3 = 1 << 4;

  const FRAME_LEN_MASK = 0x00ffffff;
  const FRAME_FLAG_KEYFRAME = 1 << 24;
  const FRAME_FLAG_SHARED_HDR = 1 << 25;

  const FLASH_LIMIT_KB = 2496;

  function sanitizeAscii(text, maxLen, fallback) {
    if (!text) return fallback || "";
    const norm = String(text).normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
    let cleaned = "";
    for (let i = 0; i < norm.length; i++) {
      const code = norm.charCodeAt(i);
      cleaned += code >= 32 && code <= 126 ? norm[i] : " ";
    }
    cleaned = cleaned.replace(/\s+/g, " ").trim();
    if (cleaned.length > maxLen) cleaned = cleaned.slice(0, maxLen).trimEnd();
    return cleaned || fallback || "";
  }

  function slugifyFilename(name) {
    const base = sanitizeAscii(name, 28, "numworks-app").toLowerCase();
    const slug = base.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return (slug || "numworks-app") + ".nwa";
  }

  function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /**
   * Parse baseline 4:2:0 JPEG into { tables (SOI+DQT+DHT), entropy (no EOI), is420 }.
   */
  function splitJpegTablesAndEntropy(jb) {
    if (jb.length < 4 || jb[0] !== 0xff || jb[1] !== 0xd8) return null;
    const chunks = [new Uint8Array([0xff, 0xd8])];
    let is420 = false;
    let i = 2;
    const n = jb.length;

    while (i < n - 1) {
      if (jb[i] !== 0xff) return null;
      while (i < n && jb[i] === 0xff) i++;
      if (i >= n) break;
      const marker = jb[i++];
      if (marker === 0xd9) break;
      const segLen = (jb[i] << 8) | jb[i + 1];
      const segEnd = i + segLen;
      if (segEnd > n) return null;

      if (marker === 0xc0) {
        // Check 8-bit, 3 components, Y=2x2 Q0, Cb=1x1 Q1, Cr=1x1 Q1
        if (
          segLen === 17 &&
          jb[i + 2] === 8 &&
          jb[i + 7] === 3 &&
          jb[i + 8] === 1 && jb[i + 9] === 0x22 && jb[i + 10] === 0 &&
          jb[i + 11] === 2 && jb[i + 12] === 0x11 && jb[i + 13] === 1 &&
          jb[i + 14] === 3 && jb[i + 15] === 0x11 && jb[i + 16] === 1
        ) {
          is420 = true;
        }
      } else if (marker === 0xdb || marker === 0xc4) {
        const seg = new Uint8Array(2 + segLen);
        seg[0] = 0xff;
        seg[1] = marker;
        seg.set(jb.subarray(i, segEnd), 2);
        chunks.push(seg);
      } else if (marker === 0xda) {
        let entEnd = n;
        if (n >= segEnd + 2 && jb[n - 2] === 0xff && jb[n - 1] === 0xd9) {
          entEnd = n - 2;
        }
        let tot = 0;
        for (const c of chunks) tot += c.length;
        const tables = new Uint8Array(tot);
        let pos = 0;
        for (const c of chunks) {
          tables.set(c, pos);
          pos += c.length;
        }
        return { tables, entropy: jb.subarray(segEnd, entEnd), is420 };
      }
      i = segEnd;
    }
    return null;
  }

  /**
   * Standard LZ4 raw block compressor (compatible with LZ4_decompress_safe / nwlink NWI).
   */
  function lz4CompressBlock(src) {
    const srcLen = src.length;
    const maxDst = srcLen + Math.ceil(srcLen / 255) + 32;
    const dst = new Uint8Array(maxDst);
    const hashTable = new Int32Array(4096);
    hashTable.fill(-1);

    let s = 0;
    let anchor = 0;
    let d = 0;
    const mflimit = srcLen - 12;
    const matchLimit = srcLen - 5;

    function writeExtLen(len) {
      while (len >= 255) {
        dst[d++] = 255;
        len -= 255;
      }
      dst[d++] = len;
    }

    if (srcLen >= 13) {
      while (s <= mflimit) {
        const seq =
          (src[s] | (src[s + 1] << 8) | (src[s + 2] << 16) | (src[s + 3] << 24)) >>> 0;
        const hash = (Math.imul(seq, 2654435761) >>> 20) & 0xfff;
        const ref = hashTable[hash];
        hashTable[hash] = s;

        if (
          ref >= 0 &&
          s - ref <= 65535 &&
          src[ref] === src[s] &&
          src[ref + 1] === src[s + 1] &&
          src[ref + 2] === src[s + 2] &&
          src[ref + 3] === src[s + 3]
        ) {
          let matchLen = 4;
          while (s + matchLen < matchLimit && src[ref + matchLen] === src[s + matchLen]) {
            matchLen++;
          }

          const litLen = s - anchor;
          const mlCode = matchLen - 4;
          dst[d++] = ((litLen < 15 ? litLen : 15) << 4) | (mlCode < 15 ? mlCode : 15);
          if (litLen >= 15) writeExtLen(litLen - 15);
          for (let i = 0; i < litLen; i++) dst[d++] = src[anchor + i];

          const offset = s - ref;
          dst[d++] = offset & 0xff;
          dst[d++] = (offset >>> 8) & 0xff;
          if (mlCode >= 15) writeExtLen(mlCode - 15);

          s += matchLen;
          anchor = s;
        } else {
          s++;
        }
      }
    }

    const lastLiterals = srcLen - anchor;
    dst[d++] = (lastLiterals < 15 ? lastLiterals : 15) << 4;
    if (lastLiterals >= 15) writeExtLen(lastLiterals - 15);
    for (let i = 0; i < lastLiterals; i++) dst[d++] = src[anchor + i];

    return dst.subarray(0, d);
  }

  function rgbaToNwi(rgba) {
    const pixelCount = rgba.length / 4;
    const rgb565 = new Uint8Array(pixelCount * 2);
    for (let i = 0; i < pixelCount; i++) {
      const r = rgba[i * 4];
      const g = rgba[i * 4 + 1];
      const b = rgba[i * 4 + 2];
      const c = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
      rgb565[i * 2] = c & 0xff;
      rgb565[i * 2 + 1] = (c >> 8) & 0xff;
    }
    return lz4CompressBlock(rgb565);
  }

  /**
   * Pack entries into unified NWM2 binary format.
   * entries: [{ data: Uint8Array, flags: number, caption: string }]
   */
  function packNwm2Blob(mode, frameMs, flags, sharedTables, entries) {
    const n = entries.length;
    const headerSize = 32 + n * 12;

    const sharedLen = sharedTables ? sharedTables.length : 0;
    const sharedPaddedLen = (sharedLen + 3) & ~3;
    const sharedOff = sharedLen > 0 ? headerSize : 0;

    const strPoolBase = headerSize + sharedPaddedLen;
    const captionMap = new Map();
    const stringBytes = [];
    const capOffsets = new Uint32Array(n);

    for (let i = 0; i < n; i++) {
      const cap = sanitizeAscii(entries[i].caption || "", 42, "");
      if (!cap) {
        capOffsets[i] = 0;
      } else {
        if (!captionMap.has(cap)) {
          captionMap.set(cap, stringBytes.length);
          for (let j = 0; j < cap.length; j++) stringBytes.push(cap.charCodeAt(j));
          stringBytes.push(0);
        }
        capOffsets[i] = strPoolBase + captionMap.get(cap);
      }
    }
    while (stringBytes.length % 4 !== 0) stringBytes.push(0);

    let totalLen = strPoolBase + stringBytes.length;
    for (let i = 0; i < n; i++) {
      const dlen = entries[i].data ? entries[i].data.length : 0;
      if (dlen > 0) totalLen += (dlen + 3) & ~3;
    }

    const out = new Uint8Array(totalLen);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, MEDIA_MAGIC, true);
    dv.setUint32(4, mode, true);
    dv.setUint32(8, n, true);
    dv.setUint32(12, Math.round(frameMs), true);
    dv.setUint32(16, flags, true);
    dv.setUint32(20, sharedOff, true);
    dv.setUint32(24, sharedLen, true);
    dv.setUint32(28, 0, true);

    let curOff = strPoolBase + stringBytes.length;
    for (let i = 0; i < n; i++) {
      const base = 32 + i * 12;
      const dlen = entries[i].data ? entries[i].data.length : 0;
      const lf = ((dlen & FRAME_LEN_MASK) | (entries[i].flags & ~FRAME_LEN_MASK)) >>> 0;
      dv.setUint32(base, dlen > 0 ? curOff : 0, true);
      dv.setUint32(base + 4, lf, true);
      dv.setUint32(base + 8, capOffsets[i], true);
      if (dlen > 0) curOff += (dlen + 3) & ~3;
    }

    if (sharedLen > 0) out.set(sharedTables, sharedOff);
    for (let i = 0; i < stringBytes.length; i++) out[strPoolBase + i] = stringBytes[i];

    let writePos = strPoolBase + stringBytes.length;
    for (let i = 0; i < n; i++) {
      const data = entries[i].data;
      if (data && data.length > 0) {
        out.set(data, writePos);
        writePos += (data.length + 3) & ~3;
      }
    }

    return out;
  }

  function readCString(bytes, offset) {
    let end = offset;
    while (end < bytes.length && bytes[end] !== 0) end++;
    let s = "";
    for (let i = offset; i < end; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  /**
   * Patch ARM ELF32 relocatable template.nwa in-memory.
   */
  function patchNwaTemplate(templateBytes, opts) {
    const src = templateBytes instanceof Uint8Array ? templateBytes : new Uint8Array(templateBytes);
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);

    if (src[0] !== 0x7f || src[1] !== 0x45 || src[2] !== 0x4c || src[3] !== 0x46) {
      throw new Error("Template .nwa invalide (en-tête ELF manquant).");
    }

    const e_shoff = dv.getUint32(32, true);
    const e_shentsize = dv.getUint16(46, true);
    const e_shnum = dv.getUint16(48, true);
    const e_shstrndx = dv.getUint16(50, true);

    const sections = [];
    for (let i = 0; i < e_shnum; i++) {
      const off = e_shoff + i * e_shentsize;
      const sh = {
        index: i,
        sh_name: dv.getUint32(off + 0, true),
        sh_type: dv.getUint32(off + 4, true),
        sh_flags: dv.getUint32(off + 8, true),
        sh_addr: dv.getUint32(off + 12, true),
        sh_offset: dv.getUint32(off + 16, true),
        sh_size: dv.getUint32(off + 20, true),
        sh_link: dv.getUint32(off + 24, true),
        sh_info: dv.getUint32(off + 28, true),
        sh_addralign: dv.getUint32(off + 32, true),
        sh_entsize: dv.getUint32(off + 36, true),
        name: "",
        data: null,
      };
      if (i > 0 && sh.sh_type !== 8) {
        sh.data = src.slice(sh.sh_offset, sh.sh_offset + sh.sh_size);
      }
      sections.push(sh);
    }

    const shstrData = sections[e_shstrndx].data;
    for (const sh of sections) sh.name = readCString(shstrData, sh.sh_name);

    const safeName = sanitizeAscii(opts.appName || "Media", 28, "Media");
    const nameBytes = new Uint8Array(safeName.length + 1);
    for (let i = 0; i < safeName.length; i++) nameBytes[i] = safeName.charCodeAt(i);
    nameBytes[safeName.length] = 0;

    let symtabSec = null;
    let strtabSec = null;
    let patchedName = false;
    let patchedIcon = false;
    let patchedVideo = false;

    for (const sh of sections) {
      if (sh.name === ".rodata.eadk_app_name") {
        sh.data = nameBytes;
        sh.sh_size = nameBytes.length;
        patchedName = true;
      } else if (sh.name === ".rodata.eadk_app_icon" && opts.iconNwi) {
        sh.data = opts.iconNwi;
        sh.sh_size = opts.iconNwi.length;
        patchedIcon = true;
      } else if (sh.name === ".rodata.video_data" && opts.mediaBlob) {
        sh.data = opts.mediaBlob;
        sh.sh_size = opts.mediaBlob.length;
        patchedVideo = true;
      } else if (sh.name === ".symtab") {
        symtabSec = sh;
      } else if (sh.name === ".strtab") {
        strtabSec = sh;
      }
    }

    if (!patchedName || !patchedVideo || (opts.iconNwi && !patchedIcon)) {
      throw new Error("Sections requises introuvables dans template.nwa.");
    }

    if (symtabSec && strtabSec) {
      const symDv = new DataView(symtabSec.data.buffer, symtabSec.data.byteOffset, symtabSec.data.byteLength);
      const count = Math.floor(symtabSec.data.length / 16);
      for (let i = 0; i < count; i++) {
        const st_name = symDv.getUint32(i * 16, true);
        if (readCString(strtabSec.data, st_name) === "eadk_app_name") {
          symDv.setUint32(i * 16 + 8, nameBytes.length, true);
        }
      }
    }

    let cursor = 52;
    for (let i = 1; i < sections.length; i++) {
      const sh = sections[i];
      const align = Math.max(1, sh.sh_addralign || 1);
      cursor = Math.ceil(cursor / align) * align;
      sh.sh_offset = cursor;
      if (sh.sh_type !== 8 && sh.data) cursor += sh.data.length;
    }
    cursor = Math.ceil(cursor / 4) * 4;
    const newShoff = cursor;
    const totalSize = newShoff + sections.length * e_shentsize;

    const out = new Uint8Array(totalSize);
    const outDv = new DataView(out.buffer);
    out.set(src.subarray(0, 52), 0);
    outDv.setUint32(32, newShoff, true);

    for (let i = 1; i < sections.length; i++) {
      const sh = sections[i];
      if (sh.sh_type !== 8 && sh.data) out.set(sh.data, sh.sh_offset);
    }

    for (let i = 0; i < sections.length; i++) {
      const sh = sections[i];
      const off = newShoff + i * e_shentsize;
      outDv.setUint32(off + 0, sh.sh_name, true);
      outDv.setUint32(off + 4, sh.sh_type, true);
      outDv.setUint32(off + 8, sh.sh_flags, true);
      outDv.setUint32(off + 12, sh.sh_addr, true);
      outDv.setUint32(off + 16, sh.sh_offset, true);
      outDv.setUint32(off + 20, sh.sh_size, true);
      outDv.setUint32(off + 24, sh.sh_link, true);
      outDv.setUint32(off + 28, sh.sh_info, true);
      outDv.setUint32(off + 32, sh.sh_addralign, true);
      outDv.setUint32(off + 36, sh.sh_entsize, true);
    }

    return out;
  }

  function drawFitted(ctx, source, srcW, srcH, dstW, dstH, fitMode, grayscale) {
    ctx.filter = grayscale ? "grayscale(100%)" : "none";
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, dstW, dstH);
    const targetRatio = dstW / dstH;
    const srcRatio = srcW / srcH;

    let dx = 0, dy = 0, dw = dstW, dh = dstH;
    if (fitMode === "contain") {
      if (srcRatio > targetRatio) {
        dw = dstW; dh = Math.round(dstW / srcRatio); dy = Math.floor((dstH - dh) / 2);
      } else {
        dh = dstH; dw = Math.round(dstH * srcRatio); dx = Math.floor((dstW - dw) / 2);
      }
    } else {
      if (srcRatio > targetRatio) {
        dh = dstH; dw = Math.round(dstH * srcRatio); dx = Math.floor((dstW - dw) / 2);
      } else {
        dw = dstW; dh = Math.round(dstW / srcRatio); dy = Math.floor((dstH - dh) / 2);
      }
    }
    ctx.drawImage(source, dx, dy, dw, dh);
    ctx.filter = "none";
  }

  function canvasToJpegBytes(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (!blob) return reject(new Error("Échec d'encodage JPEG."));
          blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject);
        },
        "image/jpeg",
        Math.max(0.15, Math.min(0.95, quality / 100))
      );
    });
  }

  function seekVideo(video, timeSec) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const onSeeked = () => { if (!settled) { settled = true; cleanup(); resolve(); } };
      const onErr = () => { if (!settled) { settled = true; cleanup(); reject(new Error("Erreur lecture vidéo.")); } };
      const cleanup = () => {
        video.removeEventListener("seeked", onSeeked);
        video.removeEventListener("error", onErr);
      };
      video.addEventListener("seeked", onSeeked, { once: true });
      video.addEventListener("error", onErr, { once: true });
      video.currentTime = Math.max(0, Math.min(timeSec, Math.max(0, (video.duration || 0) - 0.02)));
    });
  }

  function resolveProfileClient(compMode, reqDur, fpsRaw) {
    compMode = (compMode || "auto").toLowerCase();
    const fpsAuto = !fpsRaw || fpsRaw === "auto";
    if (compMode === "mjpeg") {
      const fps = fpsAuto ? (reqDur <= 22 ? 15 : reqDur <= 34 ? 14 : 12) : Number(fpsRaw);
      return { resMode: "320x240", usePframes: false, diffThresh: 0, kfInterval: Math.max(24, fps * 2), fps };
    }
    if (compMode === "hd") {
      const fps = fpsAuto ? (reqDur <= 26 ? 15 : reqDur <= 42 ? 14 : 12) : Number(fpsRaw);
      return { resMode: "320x240", usePframes: true, diffThresh: 2.6, kfInterval: Math.max(24, fps * 2), fps };
    }
    if (compMode === "cinema") {
      const fps = fpsAuto ? (reqDur <= 42 ? 16 : reqDur <= 68 ? 14 : reqDur <= 105 ? 12 : 10) : Number(fpsRaw);
      return { resMode: "240x180", usePframes: false, diffThresh: 0, kfInterval: Math.max(24, fps * 2), fps };
    }
    if (compMode === "balanced") {
      const fps = fpsAuto ? (reqDur <= 60 ? 18 : reqDur <= 110 ? 15 : reqDur <= 170 ? 12 : 10) : Number(fpsRaw);
      return { resMode: "160x120", usePframes: true, diffThresh: 2.6, kfInterval: Math.max(28, fps * 2), fps };
    }
    if (compMode === "max") {
      const fps = fpsAuto ? (reqDur <= 140 ? 14 : reqDur <= 220 ? 12 : 10) : Number(fpsRaw);
      return { resMode: "160x120", usePframes: true, diffThresh: 3.2, kfInterval: Math.max(36, fps * 3), fps };
    }
    // auto: 3-tier clean ladder (320x240 -> 240x180 x4/3 -> 160x120 x2)
    if (fpsAuto) {
      if (reqDur <= 35) return { resMode: "320x240", usePframes: true, diffThresh: 2.6, kfInterval: 30, fps: 15 };
      if (reqDur <= 85) return { resMode: "240x180", usePframes: false, diffThresh: 0, kfInterval: 28, fps: 14 };
      if (reqDur <= 170) return { resMode: "160x120", usePframes: true, diffThresh: 2.6, kfInterval: 30, fps: 15 };
      return { resMode: "160x120", usePframes: true, diffThresh: 3.0, kfInterval: 36, fps: 10 };
    }
    const fps = Math.max(5, Math.min(24, Number(fpsRaw)));
    if (reqDur * fps <= 650 && fps <= 16) {
      return { resMode: "320x240", usePframes: true, diffThresh: 2.6, kfInterval: Math.max(24, fps * 2), fps };
    }
    if (reqDur * fps <= 1200 && fps <= 18) {
      return { resMode: "240x180", usePframes: false, diffThresh: 0, kfInterval: Math.max(24, fps * 2), fps };
    }
    return { resMode: "160x120", usePframes: true, diffThresh: 2.8, kfInterval: Math.max(28, fps * 2), fps };
  }

  let cachedTemplatePromise = null;
  async function loadTemplateNwa(url) {
    if (!cachedTemplatePromise) {
      cachedTemplatePromise = fetch(url || "assets/template.nwa").then((r) => {
        if (!r.ok) throw new Error("Impossible de charger assets/template.nwa");
        return r.arrayBuffer().then((b) => new Uint8Array(b));
      });
    }
    return cachedTemplatePromise;
  }

  /**
   * Build an optimized NWM2 Video .nwa entirely client-side in the browser.
   */
  async function buildVideoNwaStatic(opts) {
    const onProgress = opts.onProgress || function () {};
    const maxKb = Math.min(FLASH_LIMIT_KB, Math.max(256, opts.maxKb || 2496));
    const maxPayloadBytes = maxKb * 1024 - 28672;

    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    const objUrl = URL.createObjectURL(opts.videoFile);

    try {
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = () => reject(new Error("Format vidéo non supporté par ce navigateur (utilisez MP4/WebM ou le serveur local)."));
        video.src = objUrl;
      });

      const totalDur = video.duration || 0;
      const startSec = Math.max(0, Math.min(opts.start || 0, Math.max(0, totalDur - 0.2)));
      let reqDur = opts.duration > 0 ? opts.duration : Math.max(0.5, totalDur - startSec);
      reqDur = Math.min(reqDur, Math.max(0.5, totalDur - startSec), 300);

      const prof = resolveProfileClient(opts.compressionMode, reqDur, opts.fps);
      const fps = prof.fps;
      const [encW, encH] = prof.resMode.split("x").map(Number);
      const effectivePframes = Boolean(prof.usePframes && encH !== 180);
      const cleanThresh = effectivePframes ? Math.max(1.8, Math.min(3.4, prof.diffThresh)) : 0;
      const cols = encW / 16;
      const rows = Math.ceil(encH / 16);
      const nTiles = cols * rows;
      const maskBytes = (nTiles + 7) >> 3;
      const subRows = encH === 240 ? [13, 14] : (encH === 180 ? [10, 11] : [7]);

      const frameCountTarget = Math.max(1, Math.floor(reqDur * fps));
      const canvas = document.createElement("canvas");
      canvas.width = encW;
      canvas.height = encH;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });

      const atlasCanvas = document.createElement("canvas");
      const atlasCtx = atlasCanvas.getContext("2d");

      // Calibrate JPEG quality on 8 sample frames when auto
      let chosenQ = opts.quality === "auto" || !opts.quality ? 56 : Math.max(20, Math.min(92, Number(opts.quality)));
      if (opts.quality === "auto" || !opts.quality) {
        onProgress(5, "Calibration de la qualité optimale…");
        const sampleCount = Math.min(8, frameCountTarget);
        const samples = [];
        for (let i = 0; i < sampleCount; i++) {
          const t = startSec + ((i + 0.5) / sampleCount) * reqDur;
          await seekVideo(video, t);
          const snap = document.createElement("canvas");
          snap.width = encW;
          snap.height = encH;
          drawFitted(snap.getContext("2d"), video, video.videoWidth, video.videoHeight, encW, encH, opts.fitMode || "cover", Boolean(opts.grayscale));
          samples.push(snap);
        }

        const pframeFactor = effectivePframes ? 0.84 : 0.96;
        const huffFactor = global.JpegHuffOpt ? 0.88 : 1.0;
        let lo = 24, hi = 92;
        chosenQ = lo;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          let sum = 0;
          for (const snap of samples) {
            const jb = await canvasToJpegBytes(snap, mid);
            const parsed = splitJpegTablesAndEntropy(jb);
            sum += parsed && parsed.is420 ? parsed.entropy.length : jb.length;
          }
          const avg = sum / samples.length;
          const est = 1200 + Math.ceil((avg * pframeFactor * huffFactor + (effectivePframes ? 40 : 12)) * frameCountTarget * 1.04);
          if (est <= maxPayloadBytes) {
            chosenQ = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
      }

      // Encode frames with shared tables + ultra-clean zero-lag P-frames + exact skips
      const entries = [];
      const subtitles = Array.isArray(opts.subtitles) ? opts.subtitles : [];
      let sharedTables = null;
      let refRgba = null;
      const staleAge = new Uint8Array(nTiles);
      const rawBudget = global.JpegHuffOpt ? Math.floor(maxPayloadBytes * 1.24) : maxPayloadBytes;
      let running = 32 + 640 + 512;
      let truncated = false;
      let kfCount = 0;
      let changedTilesSum = 0;
      let prevCap = "";

      for (let i = 0; i < frameCountTarget; i++) {
        const relT = i / fps;
        await seekVideo(video, startSec + relT);
        drawFitted(ctx, video, video.videoWidth, video.videoHeight, encW, encH, opts.fitMode || "cover", Boolean(opts.grayscale));
        const curRgba = ctx.getImageData(0, 0, encW, encH).data;

        let cap = "";
        for (const sub of subtitles) {
          if (relT >= Number(sub.start) && relT < Number(sub.end) && sub.text) {
            cap = sub.text;
            break;
          }
        }
        const forceSubRefresh = Boolean(prevCap && cap !== prevCap);

        let isKf = i % prof.kfInterval === 0 || !refRgba || !sharedTables;
        let isExactSkip = false;
        const changedIndices = [];

        if (!isKf) {
          let maxTileMad = 0;
          let maxQ4 = 0;
          let maxPx = 0;
          let subtleCount = 0;
          const tileFlags = new Uint8Array(nTiles);

          for (let r = 0; r < rows; r++) {
            const y0 = r * 16;
            const y1 = Math.min(encH, y0 + 16);
            const isSubRow = forceSubRefresh && subRows.includes(r);
            for (let c = 0; c < cols; c++) {
              const tidx = r * cols + c;
              const x0 = c * 16;
              let tileSum = 0;
              let tileCnt = 0;
              let tilePxMax = 0;
              let tileQ4Max = 0;

              for (let qy = y0; qy < y1; qy += 4) {
                const qyEnd = Math.min(y1, qy + 4);
                for (let qx = 0; qx < 16; qx += 4) {
                  let qSum = 0;
                  let qCnt = 0;
                  for (let y = qy; y < qyEnd; y++) {
                    const rowOff = (y * encW + x0 + qx) * 4;
                    for (let x = 0; x < 4; x++) {
                      const p = rowOff + x * 4;
                      const dr = Math.abs(curRgba[p] - refRgba[p]);
                      const dg = Math.abs(curRgba[p + 1] - refRgba[p + 1]);
                      const db = Math.abs(curRgba[p + 2] - refRgba[p + 2]);
                      const px = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
                      if (px > tilePxMax) tilePxMax = px;
                      const lumaCur = (curRgba[p] + curRgba[p + 1] + curRgba[p + 2]) / 3;
                      const lumaRef = (refRgba[p] + refRgba[p + 1] + refRgba[p + 2]) / 3;
                      const lmin = lumaCur < lumaRef ? lumaCur : lumaRef;
                      const boost = lmin < 64 ? 1.55 : (lmin < 104 ? 1.22 : 1.0);
                      const wd = ((dr + dg + db) / 3) * boost;
                      qSum += wd;
                      qCnt++;
                    }
                  }
                  const qMad = qSum / Math.max(1, qCnt);
                  if (qMad > tileQ4Max) tileQ4Max = qMad;
                  tileSum += qSum;
                  tileCnt += qCnt;
                }
              }

              const tMad = tileSum / Math.max(1, tileCnt);
              if (tMad > maxTileMad) maxTileMad = tMad;
              if (tileQ4Max > maxQ4) maxQ4 = tileQ4Max;
              if (tilePxMax > maxPx) maxPx = tilePxMax;
              if (tMad >= 1.3) subtleCount++;

              if (effectivePframes) {
                if (tMad >= 1.1) staleAge[tidx]++;
                else staleAge[tidx] = 0;

                if (
                  isSubRow ||
                  tMad >= cleanThresh ||
                  tileQ4Max >= cleanThresh * 2.3 ||
                  tilePxMax >= Math.max(16, cleanThresh * 7.5) ||
                  staleAge[tidx] >= 3
                ) {
                  tileFlags[tidx] = 1;
                }
              }
            }
          }

          if (!forceSubRefresh && maxTileMad < 1.15 && maxQ4 < 3.0 && maxPx < 10) {
            isExactSkip = true;
          } else if (!effectivePframes) {
            isKf = true;
          } else {
            for (let t = 0; t < nTiles; t++) {
              if (tileFlags[t]) changedIndices.push(t);
            }
            if (changedIndices.length > Math.floor(nTiles * 0.46) || subtleCount > Math.floor(nTiles * 0.56)) {
              isKf = true;
            }
          }
        }

        if (isExactSkip) {
          entries.push({ data: new Uint8Array(0), flags: FRAME_FLAG_SHARED_HDR, caption: cap });
          running += 12;
        } else if (isKf) {
          const jb = await canvasToJpegBytes(canvas, chosenQ);
          const parsed = splitJpegTablesAndEntropy(jb);
          let payload = jb;
          let fFlags = FRAME_FLAG_KEYFRAME;

          if (parsed && parsed.is420) {
            if (!sharedTables) sharedTables = parsed.tables;
            if (bytesEqual(sharedTables, parsed.tables)) {
              payload = parsed.entropy;
              fFlags = FRAME_FLAG_KEYFRAME | FRAME_FLAG_SHARED_HDR;
            }
          }

          const need = 12 + ((payload.length + 3) & ~3);
          if (running + need > rawBudget && entries.length > 0) {
            truncated = true;
            break;
          }
          entries.push({ data: payload, flags: fFlags, caption: cap });
          running += need;
          kfCount++;
          changedTilesSum += nTiles;
          staleAge.fill(0);
          refRgba = new Uint8ClampedArray(curRgba);
        } else {
          const nChg = changedIndices.length;
          changedTilesSum += nChg;

          if (nChg === 0) {
            entries.push({ data: new Uint8Array(0), flags: FRAME_FLAG_SHARED_HDR, caption: cap });
            running += 12;
          } else {
            const pCols = Math.min(nChg, cols);
            const pRows = Math.ceil(nChg / pCols);
            const atlasW = pCols * 16;
            const atlasH = pRows * 16;
            atlasCanvas.width = atlasW;
            atlasCanvas.height = atlasH;
            atlasCtx.fillStyle = "#000000";
            atlasCtx.fillRect(0, 0, atlasW, atlasH);

            const mask = new Uint8Array(maskBytes);
            for (let t = 0; t < nChg; t++) {
              const tidx = changedIndices[t];
              mask[tidx >> 3] |= 1 << (tidx & 7);
              staleAge[tidx] = 0;
              const tr = Math.floor(tidx / cols);
              const tc = tidx % cols;
              const ar = Math.floor(t / pCols);
              const ac = t % pCols;
              const th = Math.min(16, encH - tr * 16);
              atlasCtx.drawImage(canvas, tc * 16, tr * 16, 16, th, ac * 16, ar * 16, 16, th);

              for (let y = tr * 16; y < tr * 16 + th; y++) {
                const startP = (y * encW + tc * 16) * 4;
                refRgba.set(curRgba.subarray(startP, startP + 64), startP);
              }
            }

            const jb = await canvasToJpegBytes(atlasCanvas, chosenQ);
            const parsed = splitJpegTablesAndEntropy(jb);

            if (parsed && parsed.is420 && bytesEqual(sharedTables, parsed.tables)) {
              const payload = new Uint8Array(4 + maskBytes + parsed.entropy.length);
              payload[0] = atlasW & 0xff;
              payload[1] = (atlasW >> 8) & 0xff;
              payload[2] = atlasH & 0xff;
              payload[3] = (atlasH >> 8) & 0xff;
              payload.set(mask, 4);
              payload.set(parsed.entropy, 4 + maskBytes);

              const need = 12 + ((payload.length + 3) & ~3);
              if (running + need > rawBudget && entries.length > 0) {
                truncated = true;
                break;
              }
              entries.push({ data: payload, flags: FRAME_FLAG_SHARED_HDR, caption: cap });
              running += need;
            } else {
              const fullJb = await canvasToJpegBytes(canvas, chosenQ);
              const need = 12 + ((fullJb.length + 3) & ~3);
              if (running + need > rawBudget && entries.length > 0) {
                truncated = true;
                break;
              }
              entries.push({ data: fullJb, flags: FRAME_FLAG_KEYFRAME, caption: cap });
              running += need;
              kfCount++;
              staleAge.fill(0);
              refRgba = new Uint8ClampedArray(curRgba);
            }
          }
        }

        prevCap = cap;
        if (i % 4 === 0 || i === frameCountTarget - 1) {
          const pct = 10 + Math.round(((i + 1) / frameCountTarget) * 80);
          onProgress(pct, `Compression image ${i + 1}/${frameCountTarget} (${encW}×${encH}, Q${chosenQ})…`);
        }
      }

      // Lossless video-wide optimal shared Huffman optimization in browser!
      let huffSavedBytes = 0;
      if (global.JpegHuffOpt && sharedTables && entries.length > 0) {
        onProgress(92, "Optimisation Huffman sans perte…");
        const meta = [];
        const huffItems = [];
        for (let idx = 0; idx < entries.length; idx++) {
          const ent = entries[idx];
          if (!(ent.flags & FRAME_FLAG_SHARED_HDR) || !ent.data || ent.data.length === 0) continue;
          if (ent.flags & FRAME_FLAG_KEYFRAME) {
            meta.push({ idx, kind: "kf", prefix: null });
            huffItems.push({ w: encW, h: encH, entropy: ent.data });
          } else if (ent.data.length > 4 + maskBytes) {
            const aw = ent.data[0] | (ent.data[1] << 8);
            const ah = ent.data[2] | (ent.data[3] << 8);
            meta.push({ idx, kind: "pf", prefix: ent.data.subarray(0, 4 + maskBytes) });
            huffItems.push({ w: aw, h: ah, entropy: ent.data.subarray(4 + maskBytes) });
          }
        }
        if (huffItems.length > 0) {
          const opt = global.JpegHuffOpt.optimizeSharedHuffman(sharedTables, huffItems);
          if (opt) {
            sharedTables = opt.sharedTables;
            huffSavedBytes = opt.savedBytes;
            for (let m = 0; m < meta.length; m++) {
              const info = meta[m];
              const newEnt = opt.entropies[m];
              if (info.kind === "kf") {
                entries[info.idx].data = newEnt;
              } else {
                const combined = new Uint8Array(info.prefix.length + newEnt.length);
                combined.set(info.prefix, 0);
                combined.set(newEnt, info.prefix.length);
                entries[info.idx].data = combined;
              }
            }
          }
        }
      }

      onProgress(95, "Assemblage du fichier .nwa…");
      const resFlag = encW === 160 ? MEDIA_FLAG_SCALE_2X : (encW === 240 ? MEDIA_FLAG_SCALE_4_3 : 0);
      const flags = (opts.loop !== false ? MEDIA_FLAG_LOOP : 0) | resFlag;
      const frameMs = Math.max(33, Math.round(1000 / fps));
      let mediaBlob = packNwm2Blob(MEDIA_MODE_VIDEO, frameMs, flags, sharedTables, entries);
      if (mediaBlob.length > maxPayloadBytes && entries.length > 1) {
        truncated = true;
        while (entries.length > 1 && mediaBlob.length > maxPayloadBytes) {
          entries.pop();
          mediaBlob = packNwm2Blob(MEDIA_MODE_VIDEO, frameMs, flags, sharedTables, entries);
        }
      }
      const iconNwi = opts.iconRgba ? rgbaToNwi(opts.iconRgba) : null;
      const templateBytes = await loadTemplateNwa(opts.templateUrl);
      const nwaBytes = patchNwaTemplate(templateBytes, {
        appName: opts.appName || "Ma Video",
        iconNwi,
        mediaBlob,
      });

      const approxBin = mediaBlob.length + (iconNwi ? iconNwi.length : 5120) + 10240;
      const flashSectorsKb = Math.ceil(approxBin / 65536) * 64;
      if (flashSectorsKb > FLASH_LIMIT_KB) {
        throw new Error(`Mémoire flash dépassée (${flashSectorsKb} Ko > ${FLASH_LIMIT_KB} Ko).`);
      }

      const resSuffix = encW === 160 ? " (×2 lissé)" : (encW === 240 ? " (×4/3 lissé)" : "");
      onProgress(100, "Terminé !");
      return {
        nwaBytes,
        filename: slugifyFilename(opts.appName || "Ma Video"),
        stats: {
          mode: "video",
          appName: sanitizeAscii(opts.appName || "Ma Video", 28, "Ma Video"),
          frames: entries.length,
          fps,
          durationSec: Math.round((entries.length / fps) * 100) / 100,
          quality: chosenQ,
          resolution: `${encW}x${encH}${resSuffix}`,
          codec: effectivePframes ? "NWM2 Delta propre + DHT" : "NWM2 Images complètes + DHT",
          keyframes: kfCount,
          pframes: entries.length - kfCount,
          avgChangedPct: Math.round((1000 * changedTilesSum) / Math.max(1, entries.length * nTiles)) / 10,
          avgBytesPerFrame: Math.round(mediaBlob.length / Math.max(1, entries.length)),
          huffSavedKb: Math.round(huffSavedBytes / 102.4) / 10,
          truncated,
          nwaBytes: nwaBytes.length,
          binBytes: approxBin,
          flashSectorsKb,
          flashLimitKb: FLASH_LIMIT_KB,
        },
      };
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }

  /**
   * Build a Photo Gallery .nwa completely client-side in the browser (NWM2).
   */
  async function buildGalleryNwaStatic(opts) {
    const onProgress = opts.onProgress || function () {};
    const items = opts.photoItems || [];
    if (!items.length) throw new Error("Aucune photo sélectionnée.");

    const maxKb = Math.min(FLASH_LIMIT_KB, Math.max(256, opts.maxKb || 2496));
    const maxPayloadBytes = maxKb * 1024 - 28672;

    onProgress(10, "Préparation des photos 320×240…");
    const canvases = [];
    for (let i = 0; i < items.length; i++) {
      const bitmap = await createImageBitmap(items[i].file);
      const c = document.createElement("canvas");
      c.width = 320;
      c.height = 240;
      drawFitted(c.getContext("2d"), bitmap, bitmap.width, bitmap.height, 320, 240, opts.fitMode || "contain", false);
      bitmap.close();
      canvases.push(c);
      onProgress(10 + Math.round(((i + 1) / items.length) * 35), `Redimensionnement ${i + 1}/${items.length}…`);
    }

    async function encodeAll(q) {
      const jpegs = [];
      let total = 32 + 2048;
      for (const c of canvases) {
        const jb = await canvasToJpegBytes(c, q);
        jpegs.push(jb);
        total += 12 + ((jb.length + 3) & ~3);
      }
      return { jpegs, total };
    }

    let chosenQ = opts.quality === "auto" || !opts.quality ? 82 : Math.max(25, Math.min(94, Number(opts.quality)));
    let encoded;

    if (opts.quality === "auto" || !opts.quality) {
      onProgress(55, "Optimisation automatique de la qualité…");
      let lo = 28, hi = 92;
      chosenQ = lo;
      let best = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const attempt = await encodeAll(mid);
        if (attempt.total <= maxPayloadBytes) {
          chosenQ = mid;
          best = attempt;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      encoded = best || (await encodeAll(chosenQ));
    } else {
      encoded = await encodeAll(chosenQ);
    }

    const entries = [];
    let running = 32 + 2048;
    let truncated = false;
    for (let i = 0; i < encoded.jpegs.length; i++) {
      const jb = encoded.jpegs[i];
      const need = 12 + ((jb.length + 3) & ~3);
      if (running + need > maxPayloadBytes && entries.length > 0) {
        truncated = true;
        break;
      }
      entries.push({
        data: jb,
        flags: FRAME_FLAG_KEYFRAME,
        caption: items[i].caption || "",
      });
      running += need;
    }

    onProgress(90, "Assemblage du fichier .nwa…");
    const flags = opts.showHud !== false ? MEDIA_FLAG_SHOW_HUD : 0;
    const slideMs = Math.max(1000, Math.round((opts.slideshowSec || 3) * 1000));
    const mediaBlob = packNwm2Blob(MEDIA_MODE_GALLERY, slideMs, flags, null, entries);
    const iconNwi = opts.iconRgba ? rgbaToNwi(opts.iconRgba) : null;
    const templateBytes = await loadTemplateNwa(opts.templateUrl);
    const nwaBytes = patchNwaTemplate(templateBytes, {
      appName: opts.appName || "Galerie",
      iconNwi,
      mediaBlob,
    });

    const approxBin = mediaBlob.length + (iconNwi ? iconNwi.length : 5120) + 10240;
    const flashSectorsKb = Math.ceil(approxBin / 65536) * 64;
    if (flashSectorsKb > FLASH_LIMIT_KB) {
      throw new Error(`Mémoire flash dépassée (${flashSectorsKb} Ko > ${FLASH_LIMIT_KB} Ko).`);
    }

    onProgress(100, "Terminé !");
    return {
      nwaBytes,
      filename: slugifyFilename(opts.appName || "Galerie"),
      stats: {
        mode: "gallery",
        appName: sanitizeAscii(opts.appName || "Galerie", 28, "Galerie"),
        frames: entries.length,
        totalUploaded: items.length,
        quality: chosenQ,
        truncated,
        nwaBytes: nwaBytes.length,
        binBytes: approxBin,
        flashSectorsKb,
        flashLimitKb: FLASH_LIMIT_KB,
      },
    };
  }

  const api = {
    sanitizeAscii,
    slugifyFilename,
    splitJpegTablesAndEntropy,
    lz4CompressBlock,
    rgbaToNwi,
    packNwm2Blob,
    patchNwaTemplate,
    buildVideoNwaStatic,
    buildGalleryNwaStatic,
    MEDIA_MODE_VIDEO,
    MEDIA_MODE_GALLERY,
    MEDIA_FLAG_LOOP,
    MEDIA_FLAG_SHOW_HUD,
    MEDIA_FLAG_SCALE_2X,
    FRAME_FLAG_KEYFRAME,
    FRAME_FLAG_SHARED_HDR,
    FLASH_LIMIT_KB,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    global.NumWorksNwaBuilder = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
