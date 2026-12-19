(function () {
  "use strict";

  const state = {
    mode: "video", // "video" | "gallery"
    hasLocalServer: false,
    useStaticEngine: false,
    building: false,

    // Video state
    videoFile: null,
    videoObjUrl: null,
    videoDuration: 0,
    subtitles: [],

    // Gallery state
    photos: [], // [{ id, file, url, imgEl, caption }]

    // Icon state
    customIconFile: null,
    customIconSource: null,
    iconFromVideoTime: null,
    iconFromPhotoIndex: null,

    // Preview pacing state
    lastDrawMs: 0,
    frameTimestamps: [],
    jpegBusy: false,
    lastJpegImg: null,

    // Result state
    lastBlobUrl: null,
    lastInstallUrl: null,
    buildAbortController: null,
  };

  const $ = (id) => document.getElementById(id);

  const els = {
    modeBadge: $("modeBadge"),
    backHomeBtn: $("backHomeBtn"),
    toggleEngineBtn: $("toggleEngineBtn"),
    themeToggleBtn: $("themeToggleBtn"),
    globalDropOverlay: $("globalDropOverlay"),
    emptyHero: $("emptyHero"),
    workspaceArea: $("workspaceArea"),
    smartDropzone: $("smartDropzone"),
    smartInput: $("smartInput"),
    clearVideoBtn: $("clearVideoBtn"),
    settingsDrawer: $("settingsDrawer"),
    settingsStateBadge: $("settingsStateBadge"),
    videoSettingsBody: $("videoSettingsBody"),
    gallerySettingsBody: $("gallerySettingsBody"),
    iconQuickBtn: $("iconQuickBtn"),
    panelVideo: $("panelVideo"),
    panelGallery: $("panelGallery"),

    videoInput: $("videoInput"),
    videoLoadedArea: $("videoLoadedArea"),
    videoFileName: $("videoFileName"),
    videoFileMeta: $("videoFileMeta"),
    changeVideoBtn: $("changeVideoBtn"),
    videoPreview: $("videoPreview"),

    videoStageCanvas: $("videoStageCanvas"),
    stagePlayBtn: $("stagePlayBtn"),
    stagePlayIcon: $("stagePlayIcon"),
    stagePauseIcon: $("stagePauseIcon"),
    barPlayBtn: $("barPlayBtn"),
    stageTimeText: $("stageTimeText"),
    stageFpsBadge: $("stageFpsBadge"),
    simJpegPreview: $("simJpegPreview"),
    captureFrameIconBtn: $("captureFrameIconBtn"),

    trimStart: $("trimStart"),
    trimEnd: $("trimEnd"),
    trimStartRange: $("trimStartRange"),
    trimEndRange: $("trimEndRange"),
    rangeSelection: $("rangeSelection"),
    rangePlayhead: $("rangePlayhead"),
    setStartNowBtn: $("setStartNowBtn"),
    setEndNowBtn: $("setEndNowBtn"),
    trimDurationBadge: $("trimDurationBadge"),
    videoEstimateHint: $("videoEstimateHint"),
    maxDurPill: $("maxDurPill"),
    videoCompression: $("videoCompression"),
    videoFitMode: $("videoFitMode"),
    videoFps: $("videoFps"),
    videoQuality: $("videoQuality"),
    videoLoop: $("videoLoop"),
    videoGrayscale: $("videoGrayscale"),
    subtitlesList: $("subtitlesList"),
    addSubtitleBtn: $("addSubtitleBtn"),
    importSrtBtn: $("importSrtBtn"),
    srtInput: $("srtInput"),

    galleryInput: $("galleryInput"),
    galleryCountChip: $("galleryCountChip"),
    galleryToolbar: $("galleryToolbar"),
    galleryEstimateHint: $("galleryEstimateHint"),
    addMorePhotosBtn: $("addMorePhotosBtn"),
    clearPhotosBtn: $("clearPhotosBtn"),
    photoGrid: $("photoGrid"),
    galleryFitMode: $("galleryFitMode"),
    galleryQuality: $("galleryQuality"),
    gallerySlideshow: $("gallerySlideshow"),
    galleryShowHud: $("galleryShowHud"),
    galleryBurstMode: $("galleryBurstMode"),

    appNameInput: $("appNameInput"),
    iconCanvas: $("iconCanvas"),
    iconInput: $("iconInput"),
    uploadIconBtn: $("uploadIconBtn"),
    resetIconBtn: $("resetIconBtn"),
    iconRounded: $("iconRounded"),

    buildBtn: $("buildBtn"),
    cancelBuildBtn: $("cancelBuildBtn"),
    progressWrap: $("progressWrap"),
    progressFill: $("progressFill"),
    progressText: $("progressText"),
    errorBox: $("errorBox"),
    resultBox: $("resultBox"),
    resultFilename: $("resultFilename"),
    flashUsageText: $("flashUsageText"),
    flashFill: $("flashFill"),
    resultStatsGrid: $("resultStatsGrid"),
    resultWarn: $("resultWarn"),
    downloadBtn: $("downloadBtn"),
    installUsbBtn: $("installUsbBtn"),
    installStatus: $("installStatus"),
    shortcutsHint: $("shortcutsHint"),
  };

  const stageBox = els.videoStageCanvas.parentElement;
  const jpegScratch = document.createElement("canvas");
  jpegScratch.width = 320;
  jpegScratch.height = 240;
  const jpegScratchCtx = jpegScratch.getContext("2d");

  // --- Engine detection (Local vs GitHub Pages) ---
  async function detectEngine() {
    const forceStatic = new URLSearchParams(window.location.search).get("static") === "1";
    try {
      const resp = await fetch("/api/health", { cache: "no-store" });
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.ok && data.mode === "local") {
          state.hasLocalServer = true;
          state.useStaticEngine = forceStatic;
          els.toggleEngineBtn.classList.remove("hidden");
          updateEngineBadge();
          return;
        }
      }
    } catch (_) {
      // Static GitHub Pages hosting
    }
    state.hasLocalServer = false;
    state.useStaticEngine = true;
    updateEngineBadge();
  }

  function updateEngineBadge() {
    if (!state.hasLocalServer) {
      els.modeBadge.classList.add("hidden");
      els.toggleEngineBtn.classList.add("hidden");
      return;
    }
    els.modeBadge.classList.remove("hidden");
    els.toggleEngineBtn.classList.remove("hidden");
    if (!state.useStaticEngine) {
      els.modeBadge.textContent = "Serveur local";
      els.modeBadge.className = "status-pill is-local";
      els.toggleEngineBtn.textContent = "Mode navigateur";
    } else {
      els.modeBadge.textContent = "Mode navigateur";
      els.modeBadge.className = "status-pill is-static";
      els.toggleEngineBtn.textContent = "Serveur local";
    }
  }

  els.toggleEngineBtn.addEventListener("click", () => {
    state.useStaticEngine = !state.useStaticEngine;
    updateEngineBadge();
  });

  // --- Trim / FPS / Quality helpers ---
  function getTrimBounds() {
    const total = state.videoDuration || Math.max(20, Number(els.trimEnd.value) || 20);
    let start = Math.max(0, Number(els.trimStart.value) || 0);
    let end = Math.max(start + 0.5, Number(els.trimEnd.value) || total);
    if (state.videoDuration > 0) {
      start = Math.min(start, Math.max(0, state.videoDuration - 0.5));
      end = Math.min(end, state.videoDuration);
      if (end <= start) end = Math.min(state.videoDuration, start + 0.5);
    }
    return { start, end, dur: Math.max(0.5, end - start), total };
  }

  function resolvePreviewProfile() {
    const mode = els.videoCompression.value || "auto";
    const { dur } = getTrimBounds();
    const fpsRaw = els.videoFps.value;
    const fpsAuto = fpsRaw === "auto";

    if (mode === "mjpeg") {
      const fps = fpsAuto ? (dur <= 22 ? 15 : dur <= 34 ? 14 : dur <= 52 ? 12 : 10) : Number(fpsRaw);
      return { resTag: "320×240", pframes: false, fps, estBytesPerFrame: 2900 };
    }
    if (mode === "hd") {
      const fps = fpsAuto ? (dur <= 26 ? 15 : dur <= 42 ? 14 : dur <= 62 ? 12 : 10) : Number(fpsRaw);
      return { resTag: "320×240", pframes: true, fps, estBytesPerFrame: 2600 };
    }
    if (mode === "cinema") {
      const fps = fpsAuto ? (dur <= 42 ? 16 : dur <= 68 ? 14 : dur <= 105 ? 12 : 10) : Number(fpsRaw);
      return { resTag: "240×180×4/3", pframes: false, fps, estBytesPerFrame: 1950 };
    }
    if (mode === "balanced") {
      const fps = fpsAuto ? (dur <= 60 ? 18 : dur <= 110 ? 15 : dur <= 170 ? 12 : 10) : Number(fpsRaw);
      return { resTag: "160×120×2", pframes: true, fps, estBytesPerFrame: 1100 };
    }
    if (mode === "max") {
      const fps = fpsAuto ? (dur <= 140 ? 14 : dur <= 220 ? 12 : dur <= 340 ? 10 : 8) : Number(fpsRaw);
      return { resTag: "160×120×2", pframes: true, fps, estBytesPerFrame: 850 };
    }
    // auto
    if (fpsAuto) {
      if (dur <= 35) return { resTag: "320×240", pframes: true, fps: 15, estBytesPerFrame: 2600 };
      if (dur <= 85) return { resTag: "240×180×4/3", pframes: false, fps: 14, estBytesPerFrame: 1950 };
      if (dur <= 170) return { resTag: "160×120×2", pframes: true, fps: 15, estBytesPerFrame: 1100 };
      return { resTag: "160×120×2", pframes: true, fps: 10, estBytesPerFrame: 900 };
    }
    const fps = Math.max(5, Math.min(24, Number(fpsRaw)));
    if (dur * fps <= 650 && fps <= 16) {
      return { resTag: "320×240", pframes: true, fps, estBytesPerFrame: 2600 };
    }
    if (dur * fps <= 1200 && fps <= 18) {
      return { resTag: "240×180×4/3", pframes: false, fps, estBytesPerFrame: 1950 };
    }
    return { resTag: "160×120×2", pframes: true, fps, estBytesPerFrame: 1100 };
  }

  function getEffectiveFps() {
    return resolvePreviewProfile().fps;
  }

  function formatDurationShort(sec) {
    if (sec >= 60) {
      const m = Math.floor(sec / 60);
      const s = Math.round(sec % 60);
      return s > 0 ? `${m}m ${s}s` : `${m} min`;
    }
    return `${Math.round(sec)} s`;
  }

  function getEstimatedQuality() {
    if (state.mode === "video") {
      if (els.videoQuality.value !== "auto") return Number(els.videoQuality.value);
      const { dur } = getTrimBounds();
      const prof = resolvePreviewProfile();
      const frames = Math.max(1, dur * prof.fps);
      const grayBoost = els.videoGrayscale.checked ? 1.14 : 1.0;
      const budgetPerFrame = (2410 * 1024 * grayBoost) / frames;
      const ratio = budgetPerFrame / prof.estBytesPerFrame;
      if (ratio >= 1.45) return 75;
      if (ratio >= 1.1) return 62;
      if (ratio >= 0.85) return 50;
      if (ratio >= 0.65) return 38;
      return 26;
    }
    if (els.galleryQuality.value !== "auto") return Number(els.galleryQuality.value);
    const kbPerPhoto = 2400 / Math.max(1, state.photos.length);
    if (kbPerPhoto >= 24) return 90;
    if (kbPerPhoto >= 14) return 80;
    if (kbPerPhoto >= 9) return 68;
    return 50;
  }

  // --- Mode switching ---
  function setMode(mode) {
    state.mode = mode;
    const isVideo = mode === "video";
    if (!isVideo && !els.videoPreview.paused) {
      els.videoPreview.pause();
    }

    els.panelVideo.classList.toggle("hidden", !isVideo);
    els.panelGallery.classList.toggle("hidden", isVideo);

    const curName = els.appNameInput.value.trim();
    if (isVideo && (curName === "Galerie" || curName === "")) {
      els.appNameInput.value = "Ma Video";
    } else if (!isVideo && (curName === "Ma Video" || curName === "")) {
      els.appNameInput.value = "Galerie";
    }

    if (isVideo) {
      els.shortcutsHint.innerHTML =
        "<kbd>OK</kbd> Lecture · <kbd>◀</kbd><kbd>▶</kbd> ±2 s · <kbd>▲</kbd><kbd>▼</kbd> Vitesse · <kbd>Back</kbd> Quitter";
    } else {
      els.shortcutsHint.innerHTML =
        "<kbd>◀</kbd><kbd>▶</kbd> Naviguer · <kbd>+</kbd><kbd>-</kbd> Zoom ×2 · <kbd>EXE</kbd> Diaporama · <kbd>Back</kbd> Quitter";
    }

    if (els.videoSettingsBody) els.videoSettingsBody.classList.toggle("hidden", !isVideo);
    if (els.gallerySettingsBody) els.gallerySettingsBody.classList.toggle("hidden", isVideo);

    if (!state.customIconSource) renderIconPreview();
    syncWorkspaceVisibility();
    updateSettingsBadge();
    updateBuildButton();
  }

  function updateSettingsBadge() {
    if (!els.settingsStateBadge) return;
    const isCustom =
      state.mode === "video"
        ? els.videoCompression.value !== "auto" ||
          els.videoFitMode.value !== "cover" ||
          els.videoFps.value !== "auto" ||
          els.videoQuality.value !== "auto" ||
          !els.videoLoop.checked ||
          els.videoGrayscale.checked ||
          state.subtitles.length > 0
        : els.galleryFitMode.value !== "contain" ||
          els.galleryQuality.value !== "auto" ||
          els.gallerySlideshow.value !== "3" ||
          !els.galleryShowHud.checked ||
          Boolean(els.galleryBurstMode && els.galleryBurstMode.checked);
    els.settingsStateBadge.textContent = isCustom ? "Personnalisé" : "Auto";
    els.settingsStateBadge.classList.toggle("is-custom", isCustom);
  }

  function syncWorkspaceVisibility() {
    const hasMedia = state.mode === "video" ? Boolean(state.videoFile) : state.photos.length > 0;
    if (els.emptyHero) els.emptyHero.classList.toggle("hidden", hasMedia);
    if (els.workspaceArea) els.workspaceArea.classList.toggle("hidden", !hasMedia);
    if (els.backHomeBtn) els.backHomeBtn.classList.toggle("hidden", !hasMedia);
    if (!hasMedia && els.settingsDrawer) {
      els.settingsDrawer.open = false;
    }
  }

  // --- Icon 55x56 Renderer ---
  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function renderIconPreview() {
    const S = 4;
    const hi = document.createElement("canvas");
    hi.width = 55 * S;
    hi.height = 56 * S;
    const hctx = hi.getContext("2d");

    hctx.fillStyle = "#ffffff";
    hctx.fillRect(0, 0, hi.width, hi.height);

    const pad = 2 * S;
    const iw = hi.width - 2 * pad;
    const ih = hi.height - 2 * pad;

    if (state.customIconSource) {
      hctx.save();
      if (els.iconRounded.checked) {
        drawRoundedRectPath(hctx, pad, pad, iw, ih, 11 * S);
        hctx.clip();
      }
      const sw = state.customIconSource.videoWidth || state.customIconSource.naturalWidth || state.customIconSource.width;
      const sh = state.customIconSource.videoHeight || state.customIconSource.naturalHeight || state.customIconSource.height;
      const scale = Math.max(iw / sw, ih / sh);
      const dw = sw * scale;
      const dh = sh * scale;
      hctx.drawImage(state.customIconSource, pad + (iw - dw) / 2, pad + (ih - dh) / 2, dw, dh);
      hctx.restore();
    } else if (state.mode === "gallery") {
      drawRoundedRectPath(hctx, pad, pad, iw, ih, 12 * S);
      hctx.fillStyle = "#2f81f7";
      hctx.fill();
      hctx.beginPath();
      hctx.arc(18 * S, 18 * S, 5 * S, 0, Math.PI * 2);
      hctx.fillStyle = "#ffd646";
      hctx.fill();
      hctx.beginPath();
      hctx.moveTo(10 * S, 42 * S);
      hctx.lineTo(24 * S, 24 * S);
      hctx.lineTo(35 * S, 36 * S);
      hctx.lineTo(40 * S, 30 * S);
      hctx.lineTo(46 * S, 42 * S);
      hctx.closePath();
      hctx.fillStyle = "#ffffff";
      hctx.fill();
    } else {
      drawRoundedRectPath(hctx, pad, pad, iw, ih, 12 * S);
      hctx.fillStyle = "#f5a623";
      hctx.fill();
      hctx.beginPath();
      hctx.moveTo(20 * S, 15 * S);
      hctx.lineTo(20 * S, 41 * S);
      hctx.lineTo(41 * S, 28 * S);
      hctx.closePath();
      hctx.fillStyle = "#ffffff";
      hctx.fill();
    }

    const ctx = els.iconCanvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, 55, 56);
    ctx.drawImage(hi, 0, 0, 55, 56);
    if (els.resetIconBtn) {
      els.resetIconBtn.classList.toggle("hidden", !state.customIconSource);
    }
  }

  function getIconRgba55x56() {
    return els.iconCanvas.getContext("2d").getImageData(0, 0, 55, 56).data;
  }

  els.iconRounded.addEventListener("change", renderIconPreview);
  els.uploadIconBtn.addEventListener("click", () => els.iconInput.click());
  els.iconInput.addEventListener("change", () => {
    const file = els.iconInput.files && els.iconInput.files[0];
    if (!file) return;
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      state.customIconFile = file;
      state.customIconSource = img;
      state.iconFromVideoTime = null;
      state.iconFromPhotoIndex = null;
      renderIconPreview();
      URL.revokeObjectURL(url);
    };
    img.src = url;
  });

  els.resetIconBtn.addEventListener("click", () => {
    state.customIconFile = null;
    state.customIconSource = null;
    state.iconFromVideoTime = null;
    state.iconFromPhotoIndex = null;
    els.iconInput.value = "";
    renderIconPreview();
  });

  // --- Video 320x240 Stage Preview (Exact Target FPS) ---
  function drawFit320x240(ctx, source, sw, sh, fitMode) {
    ctx.filter = els.videoGrayscale && els.videoGrayscale.checked ? "grayscale(100%)" : "none";
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, 320, 240);
    if (!sw || !sh) {
      ctx.filter = "none";
      return;
    }
    const targetR = 320 / 240;
    const srcR = sw / sh;
    let dx = 0, dy = 0, dw = 320, dh = 240;
    if (fitMode === "contain") {
      if (srcR > targetR) {
        dw = 320; dh = Math.round(320 / srcR); dy = Math.floor((240 - dh) / 2);
      } else {
        dh = 240; dw = Math.round(240 * srcR); dx = Math.floor((320 - dw) / 2);
      }
    } else {
      if (srcR > targetR) {
        dh = 240; dw = Math.round(240 * srcR); dx = Math.floor((320 - dw) / 2);
      } else {
        dw = 320; dh = Math.round(320 / srcR); dy = Math.floor((240 - dh) / 2);
      }
    }
    ctx.drawImage(source, dx, dy, dw, dh);
    ctx.filter = "none";
  }

  function drawSubtitleOverlay(ctx) {
    const { start } = getTrimBounds();
    const relT = (els.videoPreview.currentTime || 0) - start;
    for (const sub of state.subtitles) {
      if (sub.text && sub.text.trim() && relT >= Number(sub.start) && relT < Number(sub.end)) {
        const clean = window.NumWorksNwaBuilder.sanitizeAscii(sub.text, 42, "");
        if (!clean) break;
        const bgW = Math.min(320, clean.length * 7 + 12);
        const bgX = Math.floor((320 - bgW) / 2);
        ctx.fillStyle = "#000000";
        ctx.fillRect(bgX, 217, bgW, 20);
        ctx.fillStyle = "#ffffff";
        ctx.font = "12px ui-monospace, SFMono-Regular, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(clean, 160, 227);
        break;
      }
    }
  }

  function renderVideoStage(forceImmediate) {
    if (!state.videoFile || els.videoPreview.videoWidth === 0) return;
    const ctx = els.videoStageCanvas.getContext("2d");
    const fit = els.videoFitMode.value;

    if (els.simJpegPreview.checked) {
      drawFit320x240(jpegScratchCtx, els.videoPreview, els.videoPreview.videoWidth, els.videoPreview.videoHeight, fit);
      if (!state.jpegBusy || forceImmediate) {
        state.jpegBusy = true;
        const q = Math.max(0.2, Math.min(0.95, getEstimatedQuality() / 100));
        const img = new Image();
        img.onload = () => {
          state.lastJpegImg = img;
          state.jpegBusy = false;
          ctx.drawImage(img, 0, 0, 320, 240);
          drawSubtitleOverlay(ctx);
        };
        img.onerror = () => { state.jpegBusy = false; };
        img.src = jpegScratch.toDataURL("image/jpeg", q);
      } else if (state.lastJpegImg) {
        ctx.drawImage(state.lastJpegImg, 0, 0, 320, 240);
        drawSubtitleOverlay(ctx);
      }
    } else {
      drawFit320x240(ctx, els.videoPreview, els.videoPreview.videoWidth, els.videoPreview.videoHeight, fit);
      drawSubtitleOverlay(ctx);
    }

    const { start, dur } = getTrimBounds();
    const rel = Math.max(0, Math.min(dur, (els.videoPreview.currentTime || 0) - start));
    els.stageTimeText.textContent = `${rel.toFixed(1)}s / ${dur.toFixed(1)}s`;
  }

  function updatePlayIcons() {
    const playing = state.videoFile && !els.videoPreview.paused && !els.videoPreview.ended;
    stageBox.classList.toggle("is-playing", Boolean(playing));
    els.stagePlayIcon.classList.toggle("hidden", Boolean(playing));
    els.stagePauseIcon.classList.toggle("hidden", !playing);
    els.barPlayBtn.textContent = playing ? "❚❚" : "▶";
  }

  function toggleVideoPlay() {
    if (!state.videoFile) return;
    const { start, end } = getTrimBounds();
    if (els.videoPreview.paused) {
      if (els.videoPreview.currentTime < start || els.videoPreview.currentTime >= end - 0.05) {
        els.videoPreview.currentTime = start;
      }
      state.lastDrawMs = 0;
      state.frameTimestamps = [];
      els.videoPreview.play().catch(() => {});
    } else {
      els.videoPreview.pause();
    }
    updatePlayIcons();
  }

  stageBox.addEventListener("click", toggleVideoPlay);
  els.barPlayBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleVideoPlay();
  });

  // Exact target-FPS rendering loop via requestAnimationFrame
  function tickPreview(now) {
    requestAnimationFrame(tickPreview);
    if (state.mode !== "video" || !state.videoFile || els.videoPreview.videoWidth === 0) return;

    const { start, end, total } = getTrimBounds();
    const cur = els.videoPreview.currentTime || 0;

    if (total > 0) {
      els.rangePlayhead.style.left = `${Math.max(0, Math.min(100, (cur / total) * 100))}%`;
    }

    if (!els.videoPreview.paused && !els.videoPreview.ended) {
      if (cur >= end - 0.03) {
        if (els.videoLoop.checked) {
          els.videoPreview.currentTime = start;
        } else {
          els.videoPreview.pause();
          els.videoPreview.currentTime = end;
          updatePlayIcons();
          renderVideoStage(true);
          return;
        }
      } else if (cur < start - 0.15) {
        els.videoPreview.currentTime = start;
      }

      const targetFps = getEffectiveFps();
      const intervalMs = 1000 / targetFps;
      if (now - state.lastDrawMs >= intervalMs - 1) {
        state.lastDrawMs = now;
        renderVideoStage(false);

        state.frameTimestamps.push(now);
        while (state.frameTimestamps.length && now - state.frameTimestamps[0] > 1000) {
          state.frameTimestamps.shift();
        }
        els.stageFpsBadge.textContent = `${state.frameTimestamps.length} / ${targetFps} IPS`;
      }
    }
  }
  requestAnimationFrame(tickPreview);

  // --- Dropzones ---
  let dragDepth = 0;

  function setupDropzone(zone, input, onFiles) {
    if (zone) {
      zone.addEventListener("click", () => input.click());
      zone.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          input.click();
        }
      });
      zone.addEventListener("dragover", (e) => {
        e.preventDefault();
        zone.classList.add("dragover");
      });
      zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
      zone.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        zone.classList.remove("dragover");
        dragDepth = 0;
        if (els.globalDropOverlay) els.globalDropOverlay.classList.add("hidden");
        if (e.dataTransfer && e.dataTransfer.files.length) onFiles(e.dataTransfer.files);
      });
    }
    if (input) {
      input.addEventListener("change", () => {
        if (input.files && input.files.length) {
          const picked = Array.from(input.files);
          input.value = "";
          onFiles(picked);
        }
      });
    }
  }

  // --- Video File & Trim Sync ---
  function handleVideoFile(fileList) {
    const file = fileList[0];
    if (!file) return;
    if (state.mode !== "video") setMode("video");
    if (state.videoObjUrl) URL.revokeObjectURL(state.videoObjUrl);

    state.videoFile = file;
    state.videoObjUrl = URL.createObjectURL(file);
    els.videoFileName.textContent = file.name;
    els.videoFileMeta.textContent = `${(file.size / (1024 * 1024)).toFixed(2)} Mo`;

    els.videoLoadedArea.classList.remove("hidden");
    els.videoPreview.src = state.videoObjUrl;

    if (els.appNameInput.value === "Ma Video") {
      const base = file.name.replace(/\.[^.]+$/, "");
      els.appNameInput.value = window.NumWorksNwaBuilder.sanitizeAscii(base, 22, "Ma Video");
    }

    hideResultAndError();
    updatePlayIcons();
    syncWorkspaceVisibility();
    updateBuildButton();
  }

  function clearVideo() {
    if (!els.videoPreview.paused) els.videoPreview.pause();
    if (state.videoObjUrl) URL.revokeObjectURL(state.videoObjUrl);
    state.videoFile = null;
    state.videoObjUrl = null;
    state.videoDuration = 0;
    els.videoPreview.removeAttribute("src");
    els.videoPreview.load();
    els.videoInput.value = "";
    els.videoLoadedArea.classList.add("hidden");
    if (state.iconFromVideoTime !== null) {
      state.iconFromVideoTime = null;
      state.customIconSource = null;
      renderIconPreview();
    }
    hideResultAndError();
    syncWorkspaceVisibility();
    updateBuildButton();
  }

  setupDropzone(null, els.videoInput, handleVideoFile);
  els.changeVideoBtn.addEventListener("click", () => {
    els.videoInput.value = "";
    els.videoInput.click();
  });
  if (els.clearVideoBtn) {
    els.clearVideoBtn.addEventListener("click", clearVideo);
  }

  function syncTrimVisuals() {
    const { start, end, dur, total } = getTrimBounds();
    els.trimDurationBadge.textContent = `${dur.toFixed(1)} s`;

    if (total > 0) {
      const leftPct = (start / total) * 100;
      const rightPct = (end / total) * 100;
      els.rangeSelection.style.left = `${leftPct}%`;
      els.rangeSelection.style.width = `${Math.max(1, rightPct - leftPct)}%`;
    }

    const prof = resolvePreviewProfile();
    const estFrames = Math.round(dur * prof.fps);
    const estQ = getEstimatedQuality();
    const resTag = prof.resTag || "320×240";
    els.videoEstimateHint.textContent = `${estFrames} img · ${prof.fps} IPS · ${resTag} · ~Q${estQ}`;

    const grayFactor = els.videoGrayscale.checked ? 1.14 : 1.0;
    const estMaxSec = ((2410 * 1024 * grayFactor) / prof.estBytesPerFrame) / prof.fps;
    els.maxDurPill.textContent = `Max estimé (${resTag} @ ${prof.fps} IPS) : ~${formatDurationShort(estMaxSec)}`;

    if (els.videoPreview.paused) {
      els.stageFpsBadge.textContent = `${prof.fps} IPS`;
    }
    renderVideoStage(true);
  }

  els.videoPreview.addEventListener("loadedmetadata", () => {
    const d = els.videoPreview.duration || 0;
    state.videoDuration = d;
    els.videoFileMeta.textContent =
      `${(state.videoFile.size / (1024 * 1024)).toFixed(2)} Mo · ${els.videoPreview.videoWidth}×${els.videoPreview.videoHeight} · ${d.toFixed(1)} s`;

    const initEnd = Math.min(d, 60);
    els.trimStart.value = "0";
    els.trimStart.max = String(Math.max(0, d - 0.5).toFixed(1));
    els.trimEnd.value = initEnd.toFixed(1);
    els.trimEnd.max = d.toFixed(1);

    els.trimStartRange.max = d.toFixed(1);
    els.trimEndRange.max = d.toFixed(1);
    els.trimStartRange.value = "0";
    els.trimEndRange.value = initEnd.toFixed(1);

    syncTrimVisuals();
  });

  els.videoPreview.addEventListener("loadeddata", () => renderVideoStage(true));
  els.videoPreview.addEventListener("seeked", () => renderVideoStage(true));
  els.videoPreview.addEventListener("play", updatePlayIcons);
  els.videoPreview.addEventListener("pause", () => {
    updatePlayIcons();
    els.stageFpsBadge.textContent = `${getEffectiveFps()} IPS`;
    renderVideoStage(true);
  });

  els.trimStartRange.addEventListener("input", () => {
    let s = Number(els.trimStartRange.value);
    const e = Number(els.trimEndRange.value);
    if (s > e - 0.5) {
      s = Math.max(0, e - 0.5);
      els.trimStartRange.value = s.toFixed(1);
    }
    els.trimStart.value = s.toFixed(1);
    els.videoPreview.currentTime = s;
    syncTrimVisuals();
  });

  els.trimEndRange.addEventListener("input", () => {
    let e = Number(els.trimEndRange.value);
    const s = Number(els.trimStartRange.value);
    if (e < s + 0.5) {
      e = Math.min(state.videoDuration || s + 0.5, s + 0.5);
      els.trimEndRange.value = e.toFixed(1);
    }
    els.trimEnd.value = e.toFixed(1);
    els.videoPreview.currentTime = e;
    syncTrimVisuals();
  });

  els.trimStart.addEventListener("input", () => {
    els.trimStartRange.value = els.trimStart.value;
    syncTrimVisuals();
  });
  els.trimEnd.addEventListener("input", () => {
    els.trimEndRange.value = els.trimEnd.value;
    syncTrimVisuals();
  });

  els.videoCompression.addEventListener("change", () => {
    state.frameTimestamps = [];
    syncTrimVisuals();
    updateSettingsBadge();
  });
  els.videoGrayscale.addEventListener("change", () => {
    syncTrimVisuals();
    updateSettingsBadge();
  });
  els.videoFps.addEventListener("change", () => {
    state.frameTimestamps = [];
    syncTrimVisuals();
    updateSettingsBadge();
  });
  els.videoQuality.addEventListener("change", () => {
    syncTrimVisuals();
    updateSettingsBadge();
  });
  els.videoFitMode.addEventListener("change", () => {
    renderVideoStage(true);
    updateSettingsBadge();
  });
  els.videoLoop.addEventListener("change", updateSettingsBadge);
  els.simJpegPreview.addEventListener("change", () => renderVideoStage(true));

  els.setStartNowBtn.addEventListener("click", () => {
    const cur = els.videoPreview.currentTime || 0;
    els.trimStart.value = cur.toFixed(1);
    els.trimStartRange.value = cur.toFixed(1);
    if (Number(els.trimEnd.value) <= cur + 0.4) {
      const nextEnd = Math.min(state.videoDuration || cur + 15, cur + 15);
      els.trimEnd.value = nextEnd.toFixed(1);
      els.trimEndRange.value = nextEnd.toFixed(1);
    }
    syncTrimVisuals();
  });

  els.setEndNowBtn.addEventListener("click", () => {
    const cur = els.videoPreview.currentTime || 0;
    const val = Math.max(cur, (Number(els.trimStart.value) || 0) + 0.5);
    els.trimEnd.value = val.toFixed(1);
    els.trimEndRange.value = val.toFixed(1);
    syncTrimVisuals();
  });

  function flashIconPreview() {
    if (!els.iconQuickBtn) return;
    els.iconQuickBtn.classList.add("is-flash");
    setTimeout(() => els.iconQuickBtn.classList.remove("is-flash"), 900);
  }

  els.captureFrameIconBtn.addEventListener("click", () => {
    if (!els.videoPreview.videoWidth) return;
    const snap = document.createElement("canvas");
    snap.width = els.videoPreview.videoWidth;
    snap.height = els.videoPreview.videoHeight;
    snap.getContext("2d").drawImage(els.videoPreview, 0, 0);
    state.customIconFile = null;
    state.customIconSource = snap;
    state.iconFromVideoTime = els.videoPreview.currentTime || 0;
    state.iconFromPhotoIndex = null;
    renderIconPreview();
    flashIconPreview();
    const prev = els.captureFrameIconBtn.textContent;
    els.captureFrameIconBtn.textContent = "Icône capturée ✓";
    setTimeout(() => {
      els.captureFrameIconBtn.textContent = prev;
    }, 1200);
  });

  // --- Subtitles UI ---
  function renderSubtitles() {
    els.subtitlesList.innerHTML = "";
    state.subtitles.forEach((sub, idx) => {
      const row = document.createElement("div");
      row.className = "subtitle-row";
      row.innerHTML = `
        <input type="number" step="0.1" min="0" value="${sub.start}" placeholder="Début" aria-label="Début (s)" />
        <input type="number" step="0.1" min="0" value="${sub.end}" placeholder="Fin" aria-label="Fin (s)" />
        <input type="text" maxlength="42" value="${sub.text.replace(/"/g, "&quot;")}" placeholder="Texte du sous-titre" />
        <button type="button" class="btn-mini danger" title="Supprimer">✕</button>
      `;
      const inputs = row.querySelectorAll("input");
      inputs[0].addEventListener("input", () => { sub.start = Number(inputs[0].value) || 0; renderVideoStage(true); });
      inputs[1].addEventListener("input", () => { sub.end = Number(inputs[1].value) || 0; renderVideoStage(true); });
      inputs[2].addEventListener("input", () => { sub.text = inputs[2].value; renderVideoStage(true); });
      row.querySelector("button").addEventListener("click", () => {
        state.subtitles.splice(idx, 1);
        renderSubtitles();
        renderVideoStage(true);
        updateSettingsBadge();
      });
      els.subtitlesList.appendChild(row);
    });
  }

  els.addSubtitleBtn.addEventListener("click", () => {
    const lastEnd = state.subtitles.length ? state.subtitles[state.subtitles.length - 1].end : 0;
    state.subtitles.push({ start: Number(lastEnd.toFixed(1)), end: Number((lastEnd + 3).toFixed(1)), text: "" });
    renderSubtitles();
    updateSettingsBadge();
  });

  function parseTimestampSec(raw) {
    const clean = raw.trim().replace(",", ".");
    const parts = clean.split(":").map(Number);
    if (parts.some((n) => Number.isNaN(n))) return null;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return null;
  }

  function parseSrtOrVtt(text, trimStartSec, clipDurSec) {
    const blocks = text.replace(/\r\n/g, "\n").split(/\n\s*\n/);
    const out = [];
    for (const block of blocks) {
      const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
      const timeIdx = lines.findIndex((l) => l.includes("-->"));
      if (timeIdx === -1) continue;
      const [rawStart, rawEnd] = lines[timeIdx].split("-->").map((s) => s.trim().split(/\s+/)[0]);
      const absStart = parseTimestampSec(rawStart);
      const absEnd = parseTimestampSec(rawEnd);
      if (absStart === null || absEnd === null || absEnd <= absStart) continue;
      const relStart = absStart - trimStartSec;
      const relEnd = absEnd - trimStartSec;
      if (relEnd <= 0 || relStart >= clipDurSec) continue;
      const body = lines
        .slice(timeIdx + 1)
        .join(" ")
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!body) continue;
      out.push({
        start: Number(Math.max(0, relStart).toFixed(1)),
        end: Number(Math.min(clipDurSec, relEnd).toFixed(1)),
        text: body.slice(0, 42),
      });
    }
    return out;
  }

  if (els.importSrtBtn && els.srtInput) {
    els.importSrtBtn.addEventListener("click", () => {
      els.srtInput.value = "";
      els.srtInput.click();
    });
    els.srtInput.addEventListener("change", async () => {
      const file = els.srtInput.files && els.srtInput.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const { start, dur } = getTrimBounds();
        const parsed = parseSrtOrVtt(text, start, dur);
        if (!parsed.length) {
          showError("Aucun sous-titre trouvé dans cet extrait (vérifiez le découpage).");
          return;
        }
        hideResultAndError();
        state.subtitles = parsed;
        renderSubtitles();
        renderVideoStage(true);
        updateSettingsBadge();
      } catch (_) {
        showError("Impossible de lire ce fichier de sous-titres.");
      }
    });
  }

  // --- Gallery Handling ---
  function handlePhotoFiles(fileList) {
    const added = Array.from(fileList).filter((f) => f.type.startsWith("image/"));
    if (!added.length) return;
    if (state.mode !== "gallery") setMode("gallery");

    for (const file of added) {
      const url = URL.createObjectURL(file);
      const imgEl = new Image();
      imgEl.src = url;
      state.photos.push({
        id: Math.random().toString(36).slice(2),
        file,
        url,
        imgEl,
        caption: "",
        rotation: 0,
      });
    }

    hideResultAndError();
    renderPhotoGrid();
    syncWorkspaceVisibility();
    updateBuildButton();
  }

  setupDropzone(null, els.galleryInput, handlePhotoFiles);
  els.addMorePhotosBtn.addEventListener("click", () => {
    els.galleryInput.value = "";
    els.galleryInput.click();
  });

  els.clearPhotosBtn.addEventListener("click", () => {
    state.photos.forEach((p) => URL.revokeObjectURL(p.url));
    state.photos = [];
    if (state.iconFromPhotoIndex !== null) {
      state.iconFromPhotoIndex = null;
      state.customIconSource = null;
      renderIconPreview();
    }
    renderPhotoGrid();
    updateBuildButton();
  });

  els.galleryQuality.addEventListener("change", () => {
    updateGalleryHint();
    updateSettingsBadge();
  });
  els.galleryFitMode.addEventListener("change", () => {
    els.photoGrid.classList.toggle("is-cover", els.galleryFitMode.value === "cover");
    updateSettingsBadge();
  });
  els.gallerySlideshow.addEventListener("change", updateSettingsBadge);
  els.galleryShowHud.addEventListener("change", updateSettingsBadge);
  if (els.galleryBurstMode) {
    els.galleryBurstMode.addEventListener("change", updateSettingsBadge);
  }

  function updateGalleryHint() {
    els.galleryEstimateHint.textContent = state.photos.length
      ? `Qualité estimée ≈ Q${getEstimatedQuality()} (sous 2432 Ko)`
      : "";
  }

  function renderPhotoGrid() {
    const count = state.photos.length;
    els.galleryCountChip.textContent = count <= 1 ? `${count} photo` : `${count} photos`;
    els.galleryToolbar.classList.toggle("hidden", count === 0);
    syncWorkspaceVisibility();
    updateGalleryHint();

    els.photoGrid.classList.toggle("is-cover", els.galleryFitMode.value === "cover");
    let draggedPhotoIdx = null;
    els.photoGrid.innerHTML = "";
    state.photos.forEach((photo, idx) => {
      const card = document.createElement("div");
      card.className = "photo-card";
      card.draggable = true;
      const rot = photo.rotation || 0;
      card.innerHTML = `
        <div class="photo-thumb-wrap">
          <img src="${photo.url}" alt="Photo ${idx + 1}" style="transform:rotate(${rot}deg)" />
          <span class="photo-idx">#${idx + 1}</span>
          <button type="button" class="photo-del-overlay del-photo" title="Supprimer" aria-label="Supprimer la photo ${idx + 1}">✕</button>
        </div>
        <div class="photo-card-body">
          <input class="photo-caption-input" type="text" maxlength="34" placeholder="Légende (optionnel)" value="${photo.caption.replace(/"/g, "&quot;")}" />
          <div class="photo-actions">
            <div class="photo-actions-group">
              <button type="button" class="btn-mini move-left" title="Reculer" ${idx === 0 ? "disabled" : ""}>←</button>
              <button type="button" class="btn-mini move-right" title="Avancer" ${idx === count - 1 ? "disabled" : ""}>→</button>
              <button type="button" class="btn-mini rot-photo" title="Pivoter 90°">↻</button>
            </div>
            <button type="button" class="btn-mini set-icon" title="Définir comme icône">Icône</button>
          </div>
        </div>
      `;

      card.addEventListener("dragstart", (e) => {
        if (e.target && e.target.tagName === "INPUT") {
          e.preventDefault();
          return;
        }
        draggedPhotoIdx = idx;
        card.classList.add("is-dragging");
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", String(idx));
        }
      });
      card.addEventListener("dragend", () => {
        draggedPhotoIdx = null;
        card.classList.remove("is-dragging");
      });
      card.addEventListener("dragover", (e) => {
        if (draggedPhotoIdx === null || draggedPhotoIdx === idx) return;
        e.preventDefault();
        card.classList.add("is-drag-target");
      });
      card.addEventListener("dragleave", () => card.classList.remove("is-drag-target"));
      card.addEventListener("drop", (e) => {
        if (draggedPhotoIdx === null || draggedPhotoIdx === idx) return;
        e.preventDefault();
        e.stopPropagation();
        card.classList.remove("is-drag-target");
        const moved = state.photos.splice(draggedPhotoIdx, 1)[0];
        state.photos.splice(idx, 0, moved);
        draggedPhotoIdx = null;
        renderPhotoGrid();
      });

      const capInput = card.querySelector(".photo-caption-input");
      capInput.addEventListener("input", () => { photo.caption = capInput.value; });

      card.querySelector(".move-left").addEventListener("click", () => {
        if (idx === 0) return;
        [state.photos[idx - 1], state.photos[idx]] = [state.photos[idx], state.photos[idx - 1]];
        renderPhotoGrid();
      });

      card.querySelector(".move-right").addEventListener("click", () => {
        if (idx >= state.photos.length - 1) return;
        [state.photos[idx + 1], state.photos[idx]] = [state.photos[idx], state.photos[idx + 1]];
        renderPhotoGrid();
      });

      card.querySelector(".rot-photo").addEventListener("click", () => {
        photo.rotation = ((photo.rotation || 0) + 90) % 360;
        renderPhotoGrid();
      });

      card.querySelector(".set-icon").addEventListener("click", () => {
        state.customIconFile = null;
        state.customIconSource = photo.imgEl;
        state.iconFromVideoTime = null;
        state.iconFromPhotoIndex = idx;
        renderIconPreview();
        flashIconPreview();
      });

      card.querySelector(".del-photo").addEventListener("click", () => {
        URL.revokeObjectURL(photo.url);
        state.photos.splice(idx, 1);
        renderPhotoGrid();
        updateBuildButton();
      });

      els.photoGrid.appendChild(card);
    });
  }

  // --- Build & Result UI ---
  function updateBuildButton() {
    const ready = state.mode === "video" ? Boolean(state.videoFile) : state.photos.length > 0;
    const hasResult = !els.resultBox.classList.contains("hidden");
    els.buildBtn.disabled = !ready || state.building;
    els.buildBtn.classList.toggle("is-secondary", hasResult && !state.building);
    els.buildBtn.textContent = state.building
      ? "Génération…"
      : hasResult
        ? "Regénérer le .nwa"
        : "Créer le .nwa";
  }

  function hideResultAndError() {
    els.errorBox.classList.add("hidden");
    els.resultBox.classList.add("hidden");
    els.installStatus.classList.add("hidden");
    updateBuildButton();
  }

  function setProgress(pct, text) {
    els.progressWrap.classList.remove("hidden");
    els.progressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    els.progressText.textContent = text;
  }

  function showError(msg) {
    els.errorBox.textContent = msg;
    els.errorBox.classList.remove("hidden");
  }

  function showResult({ filename, downloadHref, installUrl, stats }) {
    els.resultBox.classList.remove("hidden");
    els.resultFilename.textContent = filename;
    els.downloadBtn.href = downloadHref;
    els.downloadBtn.download = filename;

    const pct = Math.min(100, Math.round((stats.flashSectorsKb / stats.flashLimitKb) * 100));
    els.flashUsageText.textContent = `${stats.flashSectorsKb} / ${stats.flashLimitKb} Ko (${pct}%)`;
    els.flashFill.style.width = `${pct}%`;
    els.flashFill.classList.toggle("warn", pct > 90);

    const compVal = stats.avgBytesPerFrame
      ? `${(stats.avgBytesPerFrame / 1024).toFixed(2)} Ko/img` + (stats.huffSavedKb > 0 ? ` (-${stats.huffSavedKb} Ko)` : "")
      : `${(stats.nwaBytes / 1024).toFixed(0)} Ko`;

    const cards = stats.mode === "video"
      ? [
          ["Durée", `${stats.durationSec} s`],
          ["Fluidité", `${stats.fps} IPS (${stats.frames} img)`],
          ["Résolution", `${stats.resolution || "320×240"} · Q${stats.quality}`],
          ["Compression", compVal],
        ]
      : [
          ["Photos", `${stats.frames}`],
          ["Qualité", `Q${stats.quality}`],
          ["Format", "320 × 240"],
          ["Poids .nwa", `${(stats.nwaBytes / 1024).toFixed(0)} Ko`],
        ];

    els.resultStatsGrid.innerHTML = cards
      .map(([k, v]) => `<div class="stat-item"><span>${k}</span><strong>${v}</strong></div>`)
      .join("");

    if (stats.truncated) {
      els.resultWarn.textContent =
        stats.mode === "video"
          ? `Extrait limité automatiquement à ${stats.durationSec} s pour respecter la flash de 2496 Ko.`
          : `${stats.frames} photos sur ${stats.totalUploaded} incluses pour respecter la flash de 2496 Ko.`;
      els.resultWarn.classList.remove("hidden");
    } else {
      els.resultWarn.classList.add("hidden");
    }

    state.lastInstallUrl = installUrl || null;
    els.installUsbBtn.classList.toggle("hidden", !installUrl);
    els.installStatus.classList.add("hidden");

    if (els.shortcutsHint) {
      els.shortcutsHint.innerHTML =
        stats.mode === "video"
          ? "<kbd>OK</kbd> Lecture/Pause · <kbd>◀</kbd><kbd>▶</kbd> ±2 s · <kbd>▲</kbd><kbd>▼</kbd> Vitesse · <kbd>Back</kbd> Quitter"
          : "<kbd>◀</kbd><kbd>▶</kbd> Naviguer · <kbd>+</kbd><kbd>-</kbd> Zoom ×2 · <kbd>OK</kbd> Légende · <kbd>EXE</kbd> Diaporama · <kbd>Back</kbd> Quitter";
    }
    updateBuildButton();
  }

  async function runBuild() {
    if (state.building) return;
    state.building = true;
    state.buildAbortController = typeof AbortController !== "undefined" ? new AbortController() : null;
    hideResultAndError();
    updateBuildButton();

    try {
      const appName = els.appNameInput.value.trim() || (state.mode === "gallery" ? "Galerie" : "Ma Video");
      const signal = state.buildAbortController ? state.buildAbortController.signal : null;
      if (state.hasLocalServer && !state.useStaticEngine) {
        await runLocalBuild(appName, signal);
      } else {
        await runStaticBuild(appName, signal);
      }
    } catch (err) {
      if (!err || err.name !== "AbortError") {
        showError(err && err.message ? err.message : "Erreur pendant la génération.");
      }
    } finally {
      state.building = false;
      state.buildAbortController = null;
      els.progressWrap.classList.add("hidden");
      updateBuildButton();
    }
  }

  if (els.cancelBuildBtn) {
    els.cancelBuildBtn.addEventListener("click", () => {
      if (state.buildAbortController) {
        state.buildAbortController.abort();
      }
    });
  }

  async function runLocalBuild(appName, signal) {
    const fd = new FormData();
    fd.append("appName", appName);
    fd.append("iconRounded", els.iconRounded.checked ? "1" : "0");

    if (state.customIconFile) {
      fd.append("icon", state.customIconFile, state.customIconFile.name || "icon.png");
    } else if (state.iconFromVideoTime !== null) {
      fd.append("iconFrameTime", String(state.iconFromVideoTime));
    } else if (state.iconFromPhotoIndex !== null) {
      fd.append("iconPhotoIndex", String(state.iconFromPhotoIndex));
    }

    let endpoint;
    if (state.mode === "video") {
      endpoint = "/api/build-video";
      const { start, dur } = getTrimBounds();
      fd.append("video", state.videoFile, state.videoFile.name || "video.mp4");
      fd.append("start", String(start));
      fd.append("duration", String(dur));
      fd.append("fps", els.videoFps.value);
      fd.append("quality", els.videoQuality.value);
      fd.append("compressionMode", els.videoCompression.value);
      fd.append("grayscale", els.videoGrayscale.checked ? "1" : "0");
      fd.append("fitMode", els.videoFitMode.value);
      fd.append("loop", els.videoLoop.checked ? "1" : "0");
      const validSubs = state.subtitles.filter((s) => s.text && s.text.trim());
      if (validSubs.length) fd.append("subtitles", JSON.stringify(validSubs));
      setProgress(30, "Encodage FFmpeg & compilation ARM (.nwa)…");
    } else {
      endpoint = "/api/build-gallery";
      const captions = [];
      state.photos.forEach((p, idx) => {
        fd.append("photos", p.file, p.file.name || `photo_${idx}.jpg`);
        captions.push(p.caption || "");
      });
      fd.append("captions", JSON.stringify(captions));
      fd.append("fitMode", els.galleryFitMode.value);
      fd.append("quality", els.galleryQuality.value);
      fd.append("slideshowSec", els.gallerySlideshow.value);
      fd.append("showHud", els.galleryShowHud.checked ? "1" : "0");
      setProgress(35, `Optimisation de ${state.photos.length} photo(s) & compilation ARM…`);
    }

    const resp = await fetch(endpoint, { method: "POST", body: fd, signal: signal || undefined });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "Échec de compilation côté serveur.");
    }
    setProgress(100, "Terminé !");
    showResult({
      filename: data.filename,
      downloadHref: data.downloadUrl,
      installUrl: data.installUrl,
      stats: data.stats,
    });
  }

  async function runStaticBuild(appName, signal) {
    const iconRgba = getIconRgba55x56();
    let res;
    if (state.mode === "video") {
      const { start, dur } = getTrimBounds();
      res = await window.NumWorksNwaBuilder.buildVideoNwaStatic({
        videoFile: state.videoFile,
        appName,
        iconRgba,
        start,
        duration: dur,
        fps: els.videoFps.value,
        quality: els.videoQuality.value,
        compressionMode: els.videoCompression.value,
        grayscale: els.videoGrayscale.checked,
        fitMode: els.videoFitMode.value,
        loop: els.videoLoop.checked,
        subtitles: state.subtitles.filter((s) => s.text && s.text.trim()),
        signal,
        onProgress: setProgress,
      });
    } else {
      res = await window.NumWorksNwaBuilder.buildGalleryNwaStatic({
        photoItems: state.photos,
        appName,
        iconRgba,
        fitMode: els.galleryFitMode.value,
        quality: els.galleryQuality.value,
        slideshowSec: Number(els.gallerySlideshow.value) || 3,
        showHud: els.galleryShowHud.checked,
        burstMode: Boolean(els.galleryBurstMode && els.galleryBurstMode.checked),
        signal,
        onProgress: setProgress,
      });
    }

    if (state.lastBlobUrl) URL.revokeObjectURL(state.lastBlobUrl);
    const blob = new Blob([res.nwaBytes], { type: "application/octet-stream" });
    state.lastBlobUrl = URL.createObjectURL(blob);

    showResult({
      filename: res.filename,
      downloadHref: state.lastBlobUrl,
      installUrl: null,
      stats: res.stats,
    });
  }

  els.buildBtn.addEventListener("click", runBuild);

  els.installUsbBtn.addEventListener("click", async () => {
    if (!state.lastInstallUrl) return;
    els.installUsbBtn.disabled = true;
    els.installStatus.classList.remove("hidden");
    els.installStatus.textContent = "Envoi vers la NumWorks via USB…";
    try {
      const resp = await fetch(state.lastInstallUrl, { method: "POST" });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || "Calculatrice non détectée.");
      els.installStatus.textContent = data.message || "Installé sur la NumWorks !";
    } catch (err) {
      els.installStatus.textContent =
        (err.message || "Erreur USB") + " — Vérifiez le câble ou utilisez my.numworks.com/apps.";
    } finally {
      els.installUsbBtn.disabled = false;
    }
  });

  // --- Unified Smart Drop + Full-window Drag & Drop ---
  function handleSmartFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const isVideoLike = (f) =>
      (f.type && (f.type.startsWith("video/") || f.type === "image/gif")) ||
      /\.(mp4|webm|mov|mkv|avi|m4v|gif)$/i.test(f.name || "");
    const videoFile = files.find(isVideoLike);
    if (videoFile) {
      handleVideoFile([videoFile]);
      return;
    }
    const imageFiles = files.filter(
      (f) => (f.type && f.type.startsWith("image/")) || /\.(jpe?g|png|webp|bmp)$/i.test(f.name || "")
    );
    if (imageFiles.length) {
      handlePhotoFiles(imageFiles);
    }
  }

  if (els.smartDropzone && els.smartInput) {
    setupDropzone(els.smartDropzone, els.smartInput, handleSmartFiles);
  }

  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes("Files")) return;
    e.preventDefault();
    dragDepth += 1;
    if (els.globalDropOverlay) els.globalDropOverlay.classList.remove("hidden");
  });
  window.addEventListener("dragover", (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes("Files")) return;
    e.preventDefault();
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && els.globalDropOverlay) {
      els.globalDropOverlay.classList.add("hidden");
    }
  });
  window.addEventListener("drop", (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    e.preventDefault();
    dragDepth = 0;
    if (els.globalDropOverlay) els.globalDropOverlay.classList.add("hidden");
    handleSmartFiles(e.dataTransfer.files);
  });

  window.addEventListener("dragend", () => {
    dragDepth = 0;
    if (els.globalDropOverlay) els.globalDropOverlay.classList.add("hidden");
  });

  // Spacebar toggles video preview playback when not typing
  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || state.mode !== "video" || !state.videoFile) return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "BUTTON") return;
    e.preventDefault();
    toggleVideoPlay();
  });

  if (els.iconQuickBtn) {
    els.iconQuickBtn.addEventListener("click", () => els.iconInput.click());
  }

  // --- Theme Toggle (Dark default like ChatGPT / Light) ---
  function applyTheme(light) {
    document.documentElement.setAttribute("data-theme", light ? "light" : "dark");
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", light ? "#ffffff" : "#212121");
    if (els.themeToggleBtn) {
      els.themeToggleBtn.setAttribute("aria-label", light ? "Passer en mode sombre" : "Passer en mode clair");
      const sun = els.themeToggleBtn.querySelector(".icon-sun");
      const moon = els.themeToggleBtn.querySelector(".icon-moon");
      if (sun) sun.classList.toggle("hidden", light);
      if (moon) moon.classList.toggle("hidden", !light);
    }
  }

  function initTheme() {
    const isLight = document.documentElement.getAttribute("data-theme") === "light";
    applyTheme(isLight);
    if (!els.themeToggleBtn) return;
    els.themeToggleBtn.addEventListener("click", () => {
      const nextLight = document.documentElement.getAttribute("data-theme") !== "light";
      applyTheme(nextLight);
      try {
        window.localStorage.setItem("nws-theme", nextLight ? "light" : "dark");
      } catch (_) {
        // Ignore storage errors
      }
    });
  }

  // --- Back to Home / Reset current workspace ---
  if (els.backHomeBtn) {
    els.backHomeBtn.addEventListener("click", () => {
      if (state.mode === "video") {
        clearVideo();
      } else {
        els.clearPhotosBtn.click();
      }
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  // --- Offline PWA Service Worker ---
  function initServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    if (window.location.protocol !== "https:" && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1") {
      return;
    }
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  // Invalidate stale result when settings or identity change
  [
    els.appNameInput,
    els.trimStart,
    els.trimEnd,
    els.trimStartRange,
    els.trimEndRange,
    els.videoCompression,
    els.videoFitMode,
    els.videoFps,
    els.videoQuality,
    els.videoLoop,
    els.videoGrayscale,
    els.galleryFitMode,
    els.galleryQuality,
    els.gallerySlideshow,
    els.galleryShowHud,
    els.galleryBurstMode,
    els.iconRounded,
  ].forEach((el) => {
    if (!el) return;
    el.addEventListener("change", hideResultAndError);
    if (el.tagName === "INPUT" && (el.type === "text" || el.type === "number" || el.type === "range")) {
      el.addEventListener("input", hideResultAndError);
    }
  });

  // Init
  initTheme();
  initServiceWorker();
  setMode("video");
  renderIconPreview();
  syncTrimVisuals();
  updateBuildButton();
  detectEngine();
})();
