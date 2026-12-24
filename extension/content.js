"use strict";

/**
 * Per-element compensation script running in content script isolated world.
 * Uses Firefox's Xray/wrappedJSObject + Object.defineProperty on ONLY affected <video>
 * instances (zero global HTMLMediaElement.prototype modifications, zero CSP issues).
 */
(function () {
  // url -> { rate, origDuration, patchedDuration }
  const patchedUrls = new Map();
  const hookedElements = new WeakSet();
  const elementMeta = new WeakMap();

  const proto = HTMLMediaElement.prototype;
  const nativePlaybackRateDesc = Object.getOwnPropertyDescriptor(proto, "playbackRate");
  const nativeDefaultPlaybackRateDesc = Object.getOwnPropertyDescriptor(proto, "defaultPlaybackRate");
  const nativePreservesPitchDesc = Object.getOwnPropertyDescriptor(proto, "preservesPitch");
  const nativeDurationDesc = Object.getOwnPropertyDescriptor(proto, "duration");
  const nativeCurrentTimeDesc = Object.getOwnPropertyDescriptor(proto, "currentTime");

  function registerCompensation(payload) {
    if (!payload || !payload.rate) return;
    const info = {
      attempt: payload.attempt,
      rate: payload.rate,
      origDuration: payload.origDuration,
      patchedDuration: payload.patchedDuration
    };
    const urls = new Set([payload.url, ...(payload.aliases || [])].filter(Boolean));
    for (const u of urls) patchedUrls.set(u, info);
    scanExistingVideos();
  }

  function findInfoForVideo(el) {
    return patchedUrls.get(mediaUrl(el));
  }

  function mediaUrl(el) {
    return (el.currentSrc || el.src || "").split("#")[0];
  }

  function applyNativeRate(el, state, emitRateChange = false) {
    state.suppressRateChange = !emitRateChange;
    try {
      nativePreservesPitchDesc.set.call(el, true);
      nativeDefaultPlaybackRateDesc.set.call(el, state.userDefaultRate * state.compRate);
      nativePlaybackRateDesc.set.call(el, state.userRate * state.compRate);
    } finally {
      if (!emitRateChange) {
        // Keep suppressed only across synchronous dispatch of ratechange
        Promise.resolve().then(() => { state.suppressRateChange = false; });
      }
    }
  }

  function hookVideoInstance(el, info) {
    const target = el.wrappedJSObject || el;
    const existingState = elementMeta.get(el);
    if (existingState) {
      existingState.url = mediaUrl(el);
      existingState.compRate = info.rate;
      existingState.origDuration = info.origDuration;
      applyNativeRate(el, existingState);
      return;
    }

    const currentNativeRate = nativePlaybackRateDesc.get.call(el) || 1;
    const currentNativeDefault = nativeDefaultPlaybackRateDesc.get.call(el) || 1;
    const state = {
      url: mediaUrl(el),
      compRate: info.rate,
      origDuration: info.origDuration,
      userRate: currentNativeRate,
      userDefaultRate: currentNativeDefault,
      suppressRateChange: false
    };
    elementMeta.set(el, state);
    hookedElements.add(el);

    // Apply immediately before metadata/playback proceeds
    applyNativeRate(el, state, false);

    // Per-instance property descriptors on the page-world element (NOT on prototype!)
    // Allows website players & Tampermonkey scripts to read/write logical speed (1.0x, 1.5x, etc.)
    // and logical timeline while native C++ engine runs at userRate * compRate.
    try {
      Object.defineProperty(target, "playbackRate", {
        configurable: true,
        enumerable: true,
        get: exportFunction(() => {
          const nativeVal = nativePlaybackRateDesc.get.call(el);
          return nativeVal / state.compRate;
        }, target),
        set: exportFunction((val) => {
          const num = Number(val);
          if (!Number.isFinite(num) || num <= 0) return;
          state.userRate = num;
          applyNativeRate(el, state, true);
        }, target)
      });

      Object.defineProperty(target, "defaultPlaybackRate", {
        configurable: true,
        enumerable: true,
        get: exportFunction(() => {
          const nativeVal = nativeDefaultPlaybackRateDesc.get.call(el);
          return nativeVal / state.compRate;
        }, target),
        set: exportFunction((val) => {
          const num = Number(val);
          if (!Number.isFinite(num) || num <= 0) return;
          state.userDefaultRate = num;
          applyNativeRate(el, state, true);
        }, target)
      });

      Object.defineProperty(target, "preservesPitch", {
        configurable: true,
        enumerable: true,
        get: exportFunction(() => nativePreservesPitchDesc.get.call(el), target),
        set: exportFunction((val) => {
          // Keep pitch preservation enabled for audio timing compensation unless explicitly false?
          // Maintaining pitch preservation prevents chipmunk/slowdown artifacts.
          nativePreservesPitchDesc.set.call(el, Boolean(val));
        }, target)
      });

      Object.defineProperty(target, "duration", {
        configurable: true,
        enumerable: true,
        get: exportFunction(() => {
          const d = nativeDurationDesc.get.call(el);
          if (!Number.isFinite(d)) return d;
          return state.origDuration || d / state.compRate;
        }, target)
      });

      Object.defineProperty(target, "currentTime", {
        configurable: true,
        enumerable: true,
        get: exportFunction(() => {
          return Math.min(state.origDuration || Infinity, nativeCurrentTimeDesc.get.call(el) / state.compRate);
        }, target),
        set: exportFunction((val) => {
          const num = Number(val);
          if (!Number.isFinite(num)) return;
          const nativeDur = nativeDurationDesc.get.call(el);
          let targetSec = Math.max(0, num * state.compRate);
          if (Number.isFinite(nativeDur)) targetSec = Math.min(targetSec, nativeDur);
          nativeCurrentTimeDesc.set.call(el, targetSec);
        }, target)
      });
    } catch {
      // Fallback: even if defineProperty is blocked, native rate is still applied via listeners
    }

    // Re-enforce compensation if browser resets playbackRate on loadedmetadata or play
    const ensureRate = () => {
      const cur = nativePlaybackRateDesc.get.call(el);
      const expected = state.userRate * state.compRate;
      if (Math.abs(cur - expected) > 1e-4) {
        applyNativeRate(el, state);
      }
    };

    el.addEventListener("loadedmetadata", ensureRate, true);
    el.addEventListener("play", ensureRate, true);
    el.addEventListener("playing", ensureRate, true);
    el.addEventListener("ratechange", (ev) => {
      if (state.suppressRateChange) {
        state.suppressRateChange = false;
        ev.stopImmediatePropagation();
        return;
      }
      const cur = nativePlaybackRateDesc.get.call(el);
      const expected = state.userRate * state.compRate;
      // If something bypassed our setter and forced native playbackRate=1, re-apply compensation
      if (Math.abs(cur - state.userRate) < 1e-4 && Math.abs(cur - expected) > 1e-4) {
        applyNativeRate(el, state, false);
      }
    }, true);
  }

  // Only native getters can verify the physical clock. The page sees logical values.
  const reported = new WeakMap();
  function confirmForce(el, info) {
    if (!info.attempt || el.readyState < 1 || reported.get(el) === info.attempt) return;
    const state = elementMeta.get(el);
    if (!state || !el.currentSrc) return;
    reported.set(el, info.attempt);
    browser.runtime.sendMessage({
      type: "XMD_FORCE_OBSERVED", attempt: info.attempt,
      observed: { duration: nativeDurationDesc.get.call(el), rate: nativePlaybackRateDesc.get.call(el),
        pitch: nativePreservesPitchDesc.get.call(el), userRate: state.userRate }
    }).catch(() => {});
  }

  function checkAndHookVideo(el) {
    if (!el || el.tagName !== "VIDEO") return;
    const info = findInfoForVideo(el);
    if (info) {
      hookVideoInstance(el, info);
      confirmForce(el, info);
      return;
    }
    // Fallback query in case message arrived slightly out-of-order (e.g. recycled src)
    const src = mediaUrl(el);
    const state = elementMeta.get(el);
    if (state && state.url !== src) {
      state.compRate = 1;
      state.origDuration = null;
      state.url = src;
      applyNativeRate(el, state);
    }
    if (src && (src.startsWith("http://") || src.startsWith("https://"))) {
      browser.runtime.sendMessage({ type: "XMD_QUERY_URL_STATE", url: src }).then((res) => {
        if (res && res.matched) {
          registerCompensation({ url: src, ...res });
        }
      }).catch(() => {});
    }
  }

  function scanExistingVideos() {
    const videos = document.querySelectorAll("video");
    for (const v of videos) checkAndHookVideo(v);
  }

  function releaseVideo(aliases) {
      // Prevent Firefox from cloning the skipped stream on the forced reload.
      for (const video of document.querySelectorAll("video")) {
        if (!aliases.includes((video.currentSrc || video.src).split("#")[0])) continue;
        video.pause();
        video.setAttribute("src", "");
        video.load();
      }
  }

  // One optional companion per selected player. Both streams use the
  // same rewritten media clock. Do not route audio through Web Audio.
  const companions = new WeakMap();
  function liveOffset(msg) {
    const video = Array.from(document.querySelectorAll("video"))
      .filter(v => mediaUrl(v) === msg.url).sort((a,b) => Number(a.paused)-Number(b.paused))[0];
    if (!video) return { error: "Video changed. Reopen the popup." };
    const prior = companions.get(video);
    if (msg.seconds === undefined) return { seconds: prior?.seconds || 0, error: prior?.error };
    const seconds = msg.seconds;
    if (!Number.isFinite(seconds) || Math.abs(seconds)>10) return {error:"Use ±10 seconds or less."};
    if (!seconds) {
      prior?.stop?.();
      companions.delete(video);
      return {seconds:0};
    }
    const duration = nativeDurationDesc.get.call(video);
    if (!Number.isFinite(duration) || video.mediaKeys || video.srcObject || video.sinkId ||
        !/^https?:/.test(msg.url) || Math.abs(seconds) >= duration / (elementMeta.get(video)?.compRate || 1))
      return {error:"Requires a direct, seekable video on the default output."};
    if (prior?.stop) {
      prior.seconds = seconds;
      prior.sync(true);
      return {seconds};
    }
    if (video.muted) return {error:"Video is muted. Enable sound first."};
    const audio = document.createElement("audio");
    const controller = new AbortController();
    const state = {seconds, stop, sync};
    companions.set(video,state);
    let waiting = false, starting = false, lastSeek = 0;
    const listen = (target,event,fn) => target.addEventListener(event,fn,{signal:controller.signal});
    const timer = setInterval(()=>sync(false),250);
    function stop(error) {
      if (controller.signal.aborted) return;
      controller.abort();
      clearInterval(timer);
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      if (error) companions.set(video,{error});
      else companions.delete(video);
      if (video.muted) video.muted=false;
    }
    function sync(force) {
      if (controller.signal.aborted) return;
      if (!video.isConnected || mediaUrl(video)!==msg.url || !video.muted || video.sinkId)
        return stop();
      audio.volume=video.volume;
      if (video.paused || video.ended || waiting || video.seeking || video.readyState<3) {
        audio.pause();
        return;
      }
      if (!audio.readyState) return;
      const rate = nativePlaybackRateDesc.get.call(video);
      if (rate<=0 || !Number.isFinite(audio.duration)) return stop("Unsupported playback clock.");
      const t = nativeCurrentTimeDesc.get.call(video) + state.seconds*(elementMeta.get(video)?.compRate || 1);
      if (t<0 || t>=audio.duration) { audio.pause(); return; }
      try {
        if (audio.playbackRate!==rate) audio.playbackRate=rate;
        const now = performance.now();
        if (force || audio.paused || (!audio.seeking && now-lastSeek>1200 && Math.abs(audio.currentTime-t)>0.12)) {
          audio.currentTime=t;
          lastSeek=now;
        }
        if (audio.paused && !starting) {
          starting=true;
          audio.play().catch(e=>{
            if (e.name!=="AbortError") stop("Separate audio blocked. Original restored.");
          }).finally(()=>{starting=false;});
        }
      } catch { stop("Offset unavailable. Original restored."); }
    }
    for (const event of ["pause","seeking","ended","volumechange","ratechange"])
      listen(video,event,()=>sync(false));
    listen(video,"waiting",()=>{waiting=true;audio.pause();});
    listen(video,"playing",()=>{waiting=false;sync(true);});
    listen(video,"seeked",()=>{waiting=false;sync(true);});
    listen(video,"emptied",()=>stop());
    listen(window,"pagehide",()=>stop());
    listen(audio,"loadedmetadata",()=>sync(true));
    listen(audio,"error",()=>stop("Audio load failed. Original restored."));
    video.muted=true;
    audio.preservesPitch=true;
    audio.preload="auto";
    audio.src=msg.url;
    return {seconds};
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "XMD_LIVE_OFFSET") return Promise.resolve(liveOffset(msg));
    if (msg?.type === "XMD_RELEASE_VIDEO") {
      releaseVideo(msg.aliases);
      return Promise.resolve(true);
    }
    if (msg?.type === "XMD_LIST_VIDEOS") {
      const videos = Array.from(document.querySelectorAll("video"));
      videos.sort((a, b) => Number(a.paused) - Number(b.paused));
      return Promise.resolve(videos.map(mediaUrl).filter(url => /^https?:/.test(url)));
    }
    if (msg && msg.type === "XMD_COMPENSATION_READY") {
      if (msg.forced) {
        window.addEventListener("pagehide", () => releaseVideo(msg.aliases), { once: true });
      }
      registerCompensation(msg);
      return Promise.resolve(true);
    }
  });

  // Capture-phase listeners catch newly loaded/playing video elements immediately
  for (const evt of ["loadstart", "loadedmetadata", "play"]) {
    document.addEventListener(evt, (ev) => {
      if (ev.target && ev.target.tagName === "VIDEO") {
        if (evt === "loadstart") reported.delete(ev.target);
        checkAndHookVideo(ev.target);
      }
    }, true);
  }

  // Preload already-known patched URLs (handles MediaCache hits on reload)
  browser.runtime.sendMessage({ type: "XMD_GET_PATCHED_URLS" }).then((res) => {
    if (res && Array.isArray(res.items)) {
      for (const item of res.items) registerCompensation(item);
    }
  }).catch(() => {});
})();
