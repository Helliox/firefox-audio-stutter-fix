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
      rate: payload.rate,
      origDuration: payload.origDuration,
      patchedDuration: payload.patchedDuration
    };
    const urls = new Set([payload.url, ...(payload.aliases || [])].filter(Boolean));
    for (const u of urls) patchedUrls.set(u, info);
    scanExistingVideos();
  }

  function findInfoForVideo(el) {
    const candidates = [];
    try {
      const raw = el.wrappedJSObject || el;
      if (raw.currentSrc) candidates.push(raw.currentSrc);
      if (raw.src) candidates.push(raw.src);
      const attrSrc = el.getAttribute("src");
      if (attrSrc) {
        try { candidates.push(new URL(attrSrc, location.href).href); } catch {}
      }
      const sources = el.querySelectorAll("source[src]");
      for (const s of sources) {
        const sAttr = s.getAttribute("src");
        if (sAttr) {
          try { candidates.push(new URL(sAttr, location.href).href); } catch {}
        }
      }
    } catch {}
    for (const c of candidates) {
      if (patchedUrls.has(c)) return patchedUrls.get(c);
    }
    return null;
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
      existingState.compRate = info.rate;
      existingState.origDuration = info.origDuration;
      applyNativeRate(el, existingState);
      return;
    }

    const currentNativeRate = nativePlaybackRateDesc.get.call(el) || 1;
    const currentNativeDefault = nativeDefaultPlaybackRateDesc.get.call(el) || 1;
    const state = {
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
          return d / state.compRate;
        }, target)
      });

      Object.defineProperty(target, "currentTime", {
        configurable: true,
        enumerable: true,
        get: exportFunction(() => {
          return nativeCurrentTimeDesc.get.call(el) / state.compRate;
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

  function checkAndHookVideo(el) {
    if (!el || el.tagName !== "VIDEO") return;
    const info = findInfoForVideo(el);
    if (info) {
      hookVideoInstance(el, info);
      return;
    }
    // Fallback query in case message arrived slightly out-of-order (e.g. recycled src)
    const src = el.currentSrc || el.src;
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

  browser.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "XMD_COMPENSATION_READY") {
      registerCompensation(msg);
      return Promise.resolve(true);
    }
  });

  // Capture-phase listeners catch newly loaded/playing video elements immediately
  for (const evt of ["loadstart", "loadedmetadata", "play"]) {
    document.addEventListener(evt, (ev) => {
      if (ev.target && ev.target.tagName === "VIDEO") {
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
