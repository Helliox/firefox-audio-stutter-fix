"use strict";

const MAX_PROBE_BYTES = 32 * 1024 * 1024; // 32 MiB cap for scanning/buffering moov
const MAX_CACHED_URLS = 64;
const MAX_KNOWN_AFFECTED = 200;

let enabled = true;
let allSites = true;
let extraAllowedHosts = []; // e.g. mirror hosts when allSites is false

// tabId -> { url, isTarget }
const tabStates = new Map();
// frameKey (`tabId:frameId`) -> { url, isTarget }
const frameStates = new Map();
// redirect originalUrl -> finalUrl
const redirectTargets = new Map();
// canonical media URL -> state object (LRU)
const urlStates = new Map();
// persisted LRU list/set of URLs previously confirmed as affected (survives restarts for cache revalidation)
const knownAffectedUrls = new Set();
// tabId -> latest diagnostics for popup
const tabDiagnostics = new Map();
// Forced bytes must never enter the shared URL cache or persistent affected list.
const overrides = new Map();
// This CDN signs each redirect separately, including subsequent Range requests.
// Only compare identities. Never change the network URL or the shared cache key.
function signedVideoIdentity(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !/^video[0-9]+\.xmegadrive\.com$/.test(u.hostname) ||
        u.pathname !== "/remote_control.php" || !u.searchParams.get("acctoken")) return null;
    const files = u.searchParams.getAll("file");
    if (files.length !== 1 || !/\.mp4$/i.test(files[0])) return null;
    u.searchParams.delete("acctoken");
    return u.href;
  } catch {
    return null;
  }
}

// One measurement per selected URL within its tab. The entry object is
// also its cache key, so edits cannot reuse an earlier patched moov.
const measurements = new Map();
let settingsEpoch = 0;
function resolvedUrl(source) {
  let url = source;
  for (let i = 0; i < redirectTargets.size && redirectTargets.has(url); i++) {
    url = redirectTargets.get(url);
  }
  return url;
}
function identityOf(url) {
  return signedVideoIdentity(url) || url;
}
function measurement(tabId, url) {
  const entries = measurements.get(tabId);
  if (!entries || !url) return null;
  return entries.get(identityOf(resolvedUrl(url))) || entries.get(identityOf(url)) || null;
}
function dropMeasurements(tabId) {
  for (const entry of measurements.get(tabId)?.values() || []) urlStates.delete(entry);
  measurements.delete(tabId);
}

function mediaRequestKey(details) {
  const request = overrides.get(details.tabId);
  if (request?.identity && request.url !== details.url && details.type === "media" &&
      signedVideoIdentity(details.url) === request.identity) {
    request.url = details.url;
    trace(request, "signed_url_refreshed");
  }
  const key = cacheKey(details.tabId, details.url);
  if (key?.drift) key.url = details.url;
  return key;
}

function cacheKey(tabId, url) {
  const request = overrides.get(tabId);
  if (request && request.url === url) return request;
  return measurements.get(tabId)?.get(identityOf(url)) || url;
}
function clearOverride(tabId) {
  clearTimeout(overrides.get(tabId)?.timer);
  urlStates.delete(overrides.get(tabId));
  overrides.delete(tabId);
}
function canForce(d) {
  if (!d || d.forced) return false;
  return /^excessive_sync_deviation_\d+ms$|^rate_out_of_bounds_/.test(d.reason) ||
    d.reason === "irregular_audio_stts_distribution" ||
    (d.details?.longPackets > 0 && ["no_significant_stts_gaps", "too_few_audio_packets"].includes(d.reason));
}

let attemptId = 0;
// Keep URL tokens out of logs. Each request owns its evidence until navigation.
function trace(request, event, data = {}) {
  if (overrides.get(request.tabId) !== request) return;
  console.info("[Force Fix]", request.id, event, data);
  if (!request.events.includes(event)) request.events.push(event);
}

function reportForce(request, status, extra = {}) {
  if (overrides.get(request.tabId) !== request) return;
  recordDiagnostic(request.tabId, {
    url: request.url, forced: true, status, events: request.events.slice(),
    delivered: !!request.delivered, ...request.timing, ...extra
  });
}

function checkEvidence(request) {
  if (!request.delivered || !request.observed) return;
  const observed = request.observed;
  const expected = observed.userRate * request.timing.rate;
  const reason = !Number.isFinite(observed.duration) ||
    Math.abs(observed.duration - request.timing.patchedDuration) > 0.05 ? "native_duration_mismatch" :
    !Number.isFinite(observed.rate) || !Number.isFinite(expected) ||
    Math.abs(observed.rate - expected) > 0.0001 || !observed.pitch ? "native_compensation_mismatch" : null;
  if (reason) {
    trace(request, "compensation_unconfirmed", { reason, expected, ...observed });
    reportForce(request, "unconfirmed", { reason, observed });
  } else {
    trace(request, "compensation_applied", { expected, ...observed });
    reportForce(request, "affected", { observed });
  }
}

function isExplicitTargetHost(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    for (const extra of extraAllowedHosts) {
      const clean = String(extra || "").trim().toLowerCase();
      if (!clean) continue;
      if (host === clean || host.endsWith("." + clean)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isHttpUrl(rawUrl) {
  if (!rawUrl) return false;
  return rawUrl.startsWith("http://") || rawUrl.startsWith("https://");
}

function updateTabUrl(tabId, url) {
  if (tabId < 0 || !url) return;
  const isTarget = isExplicitTargetHost(url);
  tabStates.set(tabId, { url, isTarget });
}

function isExplicitTargetRequest(details) {
  if (details.tabId < 0) return false;
  const tabInfo = tabStates.get(details.tabId);
  if (tabInfo && tabInfo.isTarget) return true;
  if (isExplicitTargetHost(details.documentUrl) || isExplicitTargetHost(details.originUrl)) {
    return true;
  }
  const frameInfo = frameStates.get(`${details.tabId}:${details.frameId}`);
  return !!(frameInfo && frameInfo.isTarget);
}

function isRequestTargetRelated(details) {
  // Passive clock inspection follows the same site scope as repair.
  if (details.tabId < 0) return false;
  if (allSites) return isHttpUrl(details.url);
  return isExplicitTargetRequest(details);
}

function isCandidateMediaRequest(details) {
  if (details.type === "media") return true;
  // On explicit target hosts, also inspect XHR/other .mp4 requests;
  // in all-sites mode, stick to native <video>/<audio> media requests to avoid MSE XHR segment churn.
  if ((!allSites || isExplicitTargetRequest(details)) &&
      (details.type === "xmlhttprequest" || details.type === "other")) {
    try {
      const p = new URL(details.url).pathname.toLowerCase();
      if (p.endsWith(".mp4") || p.endsWith(".m4v")) return true;
    } catch {}
  }
  return false;
}

function rememberAffectedUrl(url) {
  if (knownAffectedUrls.has(url)) knownAffectedUrls.delete(url);
  knownAffectedUrls.add(url);
  while (knownAffectedUrls.size > MAX_KNOWN_AFFECTED) {
    const oldest = knownAffectedUrls.values().next().value;
    knownAffectedUrls.delete(oldest);
  }
  browser.storage.local.set({ knownAffectedUrls: Array.from(knownAffectedUrls) }).catch(() => {});
}

function getHeader(headers, lowerName) {
  if (!headers) return null;
  for (let i = 0; i < headers.length; i++) {
    if (headers[i].name.toLowerCase() === lowerName) return headers[i].value;
  }
  return null;
}

function setOrReplaceHeader(headers, name, value) {
  const lower = name.toLowerCase();
  const out = headers.filter(h => h.name.toLowerCase() !== lower);
  out.push({ name, value });
  return out;
}

function removeHeaders(headers, lowerNamesSet) {
  return headers.filter(h => !lowerNamesSet.has(h.name.toLowerCase()));
}

function parseByteRangeHeader(rangeHeader) {
  if (!rangeHeader) return { start: 0, end: Infinity };
  const m = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : Infinity;
  return { start, end };
}

function parseContentRange(cr) {
  if (!cr) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim());
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === "*" ? null : Number(m[3])
  };
}

function getOrSetLru(url, value) {
  if (urlStates.has(url)) urlStates.delete(url);
  urlStates.set(url, value);
  while (urlStates.size > MAX_CACHED_URLS) {
    const oldest = urlStates.keys().next().value;
    urlStates.delete(oldest);
  }
  return value;
}

function concatChunks(chunks, totalLen) {
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].byteLength;
  }
  return out;
}

function recordDiagnostic(tabId, info) {
  if (tabId < 0) return;
  const request = overrides.get(tabId);
  // A separate pre-roll player can report clean metadata after the selected video.
  if (request && info.url !== request.url) {
    const current = tabDiagnostics.get(tabId);
    if (["applying", "waiting", "confirming"].includes(current?.status) ||
        (current?.forced && request.identity && info.status === "unaffected")) return;
  }
  if (request && info.url === request.url && info.status !== "applying") clearTimeout(request.timer);
  const previous = tabDiagnostics.get(tabId);
  tabDiagnostics.set(tabId, { timestamp: Date.now(), ...info });
  if (previous?.url !== info.url || previous?.reason !== info.reason ||
      previous?.status !== info.status) {
    browser.runtime.sendMessage?.({type:"XMD_CLOCK_RESULT",tabId}).catch(()=>{});
  }
  updateBadge(tabId, info.status);
}

function updateBadge(tabId, status) {
  let text = "";
  let color = "#475569";
  if (["applying", "waiting", "confirming"].includes(status)) {
    text = status === "waiting" ? "WAIT" : "…";
    color = "#2563eb";
  } else if (status === "affected") {
    text = "FIX";
    color = "#16a34a";
  } else if (status === "unaffected" && tabDiagnostics.get(tabId)?.reason === "clock_drift_detected") {
    text = "A/V";
    color = "#d97706";
  } else if (status === "unaffected") {
    text = "OK";
    color = "#2563eb";
  } else if (status === "unsupported" || status === "unconfirmed") {
    text = "SKIP";
    color = "#d97706";
  }
  try {
    browser.browserAction.setBadgeText({ tabId, text });
    browser.browserAction.setBadgeBackgroundColor({ tabId, color });
  } catch {}
}

async function notifyTabCompensation(tabId, frameId, payload) {
  if (tabId < 0) return;
  const aliases = [payload.url];
  for (const orig of redirectTargets.keys()) {
    if (resolvedUrl(orig) === payload.url && !aliases.includes(orig)) aliases.push(orig);
  }
  const request = overrides.get(tabId);
  const attempt = request?.url === payload.url ? request.id : null;
  const msg = { type: "XMD_COMPENSATION_READY", ...payload, aliases, forced: !!attempt, attempt };

  // Await delivery to the page content script BEFORE releasing moov bytes so playbackRate
  // compensation is armed synchronously before Firefox fires loadedmetadata/play.
  const sendPromise = (async () => {
    try {
      if (typeof frameId === "number" && frameId >= 0) {
        await browser.tabs.sendMessage(tabId, msg, { frameId });
      } else {
        await browser.tabs.sendMessage(tabId, msg);
      }
    } catch {
      // Fallback to all frames in tab
      try { await browser.tabs.sendMessage(tabId, msg); } catch {}
    }
  })();

  await Promise.race([
    sendPromise,
    new Promise(resolve => setTimeout(resolve, 120))
  ]);
}

function findMoovInsideRangeBuffer(buf, reqStart) {
  // Scan top-level boxes starting at reqStart (or locate a moov box header inside buf)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 0;
  while (off + 8 <= buf.length) {
    const size32 = view.getUint32(off);
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    let hdrSize = 8;
    let size = size32;
    if (size32 === 1) {
      if (off + 16 > buf.length) return { needMore: true };
      size = view.getUint32(off + 8) * 4294967296 + view.getUint32(off + 12);
      hdrSize = 16;
    }
    if (size < hdrSize) break;
    if (type === "moov") {
      if (off + size <= buf.length) {
        return {
          found: true,
          localStart: off,
          localEnd: off + size,
          globalStart: reqStart + off,
          globalEnd: reqStart + off + size
        };
      }
      return { needMore: true, expectedEnd: off + size };
    }
    if (type === "free" || type === "wide" || type === "skip" || type === "ftyp" || type === "uuid") {
      if (off + size > buf.length) return { needMore: true };
      off += size;
      continue;
    }
    break;
  }
  return { notFound: true };
}

function splicePatchedMoovIntoChunk(chunkBytes, chunkGlobalStart, state) {
  const chunkGlobalEnd = chunkGlobalStart + chunkBytes.byteLength;
  const overlapStart = Math.max(chunkGlobalStart, state.moovStart);
  const overlapEnd = Math.min(chunkGlobalEnd, state.moovEnd);
  if (overlapStart >= overlapEnd) return chunkBytes;
  const out = new Uint8Array(chunkBytes);
  const moovSlice = state.patchedMoovBytes.subarray(
    overlapStart - state.moovStart,
    overlapEnd - state.moovStart
  );
  out.set(moovSlice, overlapStart - chunkGlobalStart);
  return out;
}

// Track tab/frame navigation for host-based interception
browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) updateTabUrl(tabId, changeInfo.url);
  else if (tab && tab.url && !tabStates.has(tabId)) updateTabUrl(tabId, tab.url);
});
browser.tabs.onRemoved.addListener((tabId) => {
  clearOverride(tabId);
  dropMeasurements(tabId);
  tabStates.delete(tabId);
  tabDiagnostics.delete(tabId);
  for (const key of frameStates.keys()) {
    if (key.startsWith(`${tabId}:`)) frameStates.delete(key);
  }
});
browser.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) {
    const request = overrides.get(details.tabId);
    if (request?.pending && request.page === details.url) {
      request.pending = false;
      // Firefox resets per-tab badges when the navigation commits.
      updateBadge(details.tabId, tabDiagnostics.get(details.tabId)?.status);
    } else {
      clearOverride(details.tabId);
      tabDiagnostics.delete(details.tabId);
      updateBadge(details.tabId, "");
    }
    updateTabUrl(details.tabId, details.url);
  }
  const tabInfo = tabStates.get(details.tabId);
  const isTarget = isExplicitTargetHost(details.url) || (tabInfo && tabInfo.isTarget);
  frameStates.set(`${details.tabId}:${details.frameId}`, { url: details.url, isTarget });
});

// Track redirects for media URLs
browser.webRequest.onBeforeRedirect.addListener(
  (details) => {
    if (!isRequestTargetRelated(details)) return;
    if (isCandidateMediaRequest(details)) {
      // Resolve an initial selection made before the first redirect. Once
      // bound to a CDN file, never transfer it to a different file or quality.
      const entries = measurements.get(details.tabId);
      const entry = entries?.get(details.url);
      if (entry && entry.url === details.url && !entry.bound) {
        entries.delete(details.url);
        entry.url = details.redirectUrl;
        entry.bound = true;
        entries.set(identityOf(entry.url), entry);
        urlStates.delete(entry);
      }
      redirectTargets.set(details.url, details.redirectUrl);
      if (redirectTargets.size > 64) {
        redirectTargets.delete(redirectTargets.keys().next().value);
      }
    }
  },
  { urls: ["http://*/*", "https://*/*"] }
);

// Only force cache revalidation for URLs known to be affected (or on explicit target hosts),
// so unaffected MP4s across the wider web keep normal HTTP disk caching.
browser.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (!isRequestTargetRelated(details) || !isCandidateMediaRequest(details)) return {};
    const key = mediaRequestKey(details);
    if (!enabled && typeof key === "string") return {};
    const state = urlStates.get(key);
    const reqRange = parseByteRangeHeader(getHeader(details.requestHeaders, "range"));
    const isKnownAffected = knownAffectedUrls.has(details.url) || (state && state.status === "affected");
    const explicitTarget = isExplicitTargetRequest(details);

    let needsFreshMoov = key !== details.url && (!state || state.status === "moov_at_end");
    if (isKnownAffected) {
      if (!state) {
        needsFreshMoov = true;
      } else if (state.status === "affected" && reqRange) {
        if (reqRange.start < state.moovEnd && reqRange.end >= state.moovStart) {
          needsFreshMoov = true;
        }
      }
    } else if (explicitTarget) {
      if (!state) {
        needsFreshMoov = true;
      } else if (state.status === "moov_at_end") {
        if (reqRange && reqRange.end >= state.moovOffsetHint) needsFreshMoov = true;
      }
    }

    if (!needsFreshMoov) return {};

    let headers = removeHeaders(details.requestHeaders, new Set([
      "if-none-match",
      "if-modified-since",
      "if-range"
    ]));
    headers = setOrReplaceHeader(headers, "Cache-Control", "no-cache");
    return { requestHeaders: headers };
  },
  { urls: ["http://*/*", "https://*/*"] },
  ["blocking", "requestHeaders"]
);

browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (!isRequestTargetRelated(details) || !isCandidateMediaRequest(details)) return {};
    if (details.statusCode !== 200 && details.statusCode !== 206) return {};

    const contentType = (getHeader(details.responseHeaders, "content-type") || "").toLowerCase();
    const urlPath = (() => { try { return new URL(details.url).pathname.toLowerCase(); } catch { return ""; } })();
    const looksMp4 = contentType.includes("video/mp4") ||
      contentType.includes("application/mp4") ||
      ((contentType === "" || contentType.includes("octet-stream")) && (urlPath.endsWith(".mp4") || urlPath.endsWith(".m4v")));
    if (!looksMp4) return {};

    let reqStart = 0;
    let reqEnd = Infinity;
    if (details.statusCode === 206) {
      const cr = parseContentRange(getHeader(details.responseHeaders, "content-range"));
      if (!cr) return {};
      reqStart = cr.start;
      reqEnd = cr.end;
    }

    const key = mediaRequestKey(details);
    const force = key === overrides.get(details.tabId);
    const drift = force ? measurement(details.tabId, details.url)?.drift : key.drift;
    const epoch = settingsEpoch;
    const existing = urlStates.get(key);

    // Fast path: unaffected or unsupported -> do not touch stream
    if (existing && (existing.status === "unaffected" || existing.status === "unsupported")) {
      recordDiagnostic(details.tabId, { url: details.url, status: existing.status, reason: existing.reason, details: existing.details, forced: force });
      return {};
    }

    // Fast path: affected file, seek/stream outside moov -> zero JS overhead
    if (existing && existing.status === "affected") {
      if (reqEnd < existing.moovStart || reqStart >= existing.moovEnd) {
        return {};
      }
      if (!force) recordDiagnostic(details.tabId, { url: details.url, status: "affected",
        rate: existing.rate, maxDeviationMs: existing.maxDeviationMs, details: existing.details });
      // Request overlaps cached patched moov: ensure tab is notified before releasing moov bytes
      const filter = browser.webRequest.filterResponseData(details.requestId);
      let cursor = reqStart;
      let phase = "init"; // "init" | "notifying" | "passthrough" | "done"
      let onstopSeen = false;
      const pending = [];

      const flushChunk = (rawChunk) => {
        const patched = splicePatchedMoovIntoChunk(rawChunk, cursor, existing);
        cursor += rawChunk.byteLength;
        filter.write(patched);
      };

      filter.ondata = async (event) => {
        if (phase === "done") return;
        const chunk = new Uint8Array(event.data);
        if (phase === "init") {
          phase = "notifying";
          pending.push(chunk);
          await notifyTabCompensation(details.tabId, details.frameId, {
            url: details.url,
            rate: existing.rate,
            origDuration: existing.origDuration,
            patchedDuration: existing.patchedDuration,
            maxDeviationMs: existing.maxDeviationMs
          });
          while (pending.length > 0) {
            flushChunk(pending.shift());
          }
          if (onstopSeen) {
            phase = "done";
            filter.close();
          } else if (cursor >= existing.moovEnd) {
            phase = "done";
            filter.disconnect();
          } else {
            phase = "passthrough";
          }
          return;
        }
        if (phase === "notifying") {
          pending.push(chunk);
          return;
        }
        flushChunk(chunk);
        if (cursor >= existing.moovEnd) {
          phase = "done";
          filter.disconnect();
        }
      };

      filter.onstop = () => {
        if (phase === "notifying") {
          onstopSeen = true;
          return;
        }
        if (phase !== "done") {
          phase = "done";
          while (pending.length > 0) flushChunk(pending.shift());
          filter.close();
        }
      };

      filter.onerror = () => {
        phase = "done";
        pending.length = 0;
        try { filter.disconnect(); } catch {}
      };

      // Do not allow Firefox HTTP cache to persist the patched moov response
      const respHeaders = setOrReplaceHeader(details.responseHeaders, "Cache-Control", "no-store");
      return { responseHeaders: respHeaders };
    }

    // Fast path: moov-at-end known, request is strictly inside mdat before moovOffsetHint
    if (existing && existing.status === "moov_at_end" && reqEnd < existing.moovOffsetHint) {
      return {};
    }

    // Need to inspect stream to discover and optionally patch moov
    const shouldInspectAtStart = reqStart === 0;
    const shouldInspectMoovTail = existing && existing.status === "moov_at_end" &&
      reqStart >= Math.max(0, existing.moovOffsetHint - 65536) && reqEnd >= existing.moovOffsetHint;

    if (!shouldInspectAtStart && !shouldInspectMoovTail) {
      return {};
    }

    const filter = browser.webRequest.filterResponseData(details.requestId);
    let chunks = [];
    let bufferedBytes = 0;
    let waitUntil = 0;
    let phase = "buffering"; // "buffering" | "notifying" | "done"
    let onstopSeen = false;
    const tailDuringNotify = [];

    const finishWithBytes = (bytesToWrite) => {
      phase = "done";
      if (bytesToWrite) {
        filter.write(bytesToWrite);
      } else {
        for (let i = 0; i < chunks.length; i++) {
          filter.write(chunks[i]);
        }
      }
      chunks = [];
      for (let i = 0; i < tailDuringNotify.length; i++) {
        filter.write(tailDuringNotify[i]);
      }
      tailDuringNotify.length = 0;
      if (onstopSeen) filter.close();
      else filter.disconnect();
    };

    function analyze(bytes) {
      const result = Mp4Timing.analyzeAndPatchMoov(bytes, { force, drift, stutter: enabled });
      if (force) {
        for (const reason of result.details?.bypassed || []) {
          trace(key, reason.startsWith("excessive_sync") ? "sync_threshold_bypassed" :
            "detection_heuristic_bypassed", { reason });
        }
        if (result.status === "affected") trace(key, "metadata_rewritten", result.details);
      }
      return result;
    }

    function skip(result) {
      const { status, reason, details: stats } = result;
      getOrSetLru(key, { status, reason, details: stats });
      if (force) {
        trace(key, status === "unsupported" ? "hard_rejection" : "no_repair_needed", { reason, stats });
        reportForce(key, status, { reason, details: stats });
      } else {
        recordDiagnostic(details.tabId, { url: details.url, status, reason, details: stats });
      }
    }

    const handlePatchedMoov = async (buf, res, moovStartGlobal, moovEndGlobal, moovCopy) => {
      if (!force && !drift) rememberAffectedUrl(details.url);
      getOrSetLru(key, {
        status: "affected",
        moovStart: moovStartGlobal,
        moovEnd: moovEndGlobal,
        patchedMoovBytes: moovCopy,
        details: res.details,
        rate: res.rate,
        origDuration: res.origDuration,
        patchedDuration: res.patchedDuration,
        maxDeviationMs: res.maxDeviationMs
      });
      const timing = { rate: res.rate, maxDeviationMs: res.maxDeviationMs,
        patchedDuration: res.patchedDuration, origDuration: res.origDuration, details: res.details };
      if (force) {
        key.timing = timing;
        key.observed = null;
        key.delivered = false;
      } else recordDiagnostic(details.tabId, { url: details.url, status: "affected", ...timing });
      phase = "notifying";
      chunks = [];
      await notifyTabCompensation(details.tabId, details.frameId, {
        url: details.url,
        rate: res.rate,
        origDuration: res.origDuration,
        patchedDuration: res.patchedDuration,
        maxDeviationMs: res.maxDeviationMs
      });
      if (phase === "done") return;
      try {
        finishWithBytes(buf);
      } catch (error) {
        urlStates.delete(key);
        if (force) {
          trace(key, "delivery_failed", { message: error.message });
          reportForce(key, "unconfirmed", { reason: "metadata_write_failed" });
        }
        try { filter.disconnect(); } catch {}
        return;
      }
      if (force) {
        key.delivered = true;
        trace(key, "metadata_delivered", { moovStartGlobal, moovEndGlobal, reqStart, reqEnd });
        reportForce(key, "confirming");
        clearTimeout(key.timer);
        key.timer = setTimeout(() => {
          if (!key.observed) reportForce(key, "unconfirmed", { reason: "no_media_element_confirmation" });
        }, 10000);
        checkEvidence(key);
      }
    };

    filter.ondata = async (event) => {
      if (phase === "done") return;
      const chunk = new Uint8Array(event.data);
      if (phase === "notifying") {
        // Queue any trailing mdat chunks that arrive while tab notification is in flight
        tailDuringNotify.push(chunk);
        return;
      }

      if (epoch !== settingsEpoch || key !== cacheKey(details.tabId, details.url)) {
        chunks.push(chunk);
        finishWithBytes(null);
        return;
      }
      chunks.push(chunk);
      bufferedBytes += chunk.byteLength;

      if (bufferedBytes > MAX_PROBE_BYTES) {
        skip({ status: "unsupported", reason: "moov_exceeds_32mb_cap" });
        finishWithBytes(null);
        return;
      }

      if (bufferedBytes < waitUntil) return;
      const buf = concatChunks(chunks, bufferedBytes);

      if (shouldInspectAtStart) {
        if (buf.length < 16) return;
        const scan = Mp4Timing.scanTopLevel(buf);
        if (scan.boxes.length === 0) {
          skip({ status: "unsupported", reason: "not_isobmff" });
          finishWithBytes(buf);
          return;
        }
        if (scan.mdatBeforeMoov) {
          if (scan.moovOffsetHint) {
            getOrSetLru(key, { status: "moov_at_end", moovOffsetHint: scan.moovOffsetHint });
          } else {
            skip({ status: "unsupported", reason: "mdat_size_unknown" });
          }
          finishWithBytes(buf);
          return;
        }
        if (!scan.moovBox || scan.needMoreBytes) {
          waitUntil = scan.moovBox?.end || 0;
          return;
        }

        const moovStart = scan.moovBox.start;
        const moovEnd = scan.moovBox.end;
        const moovCopy = new Uint8Array(buf.subarray(moovStart, moovEnd));
        const res = analyze(moovCopy);

        if (res.status === "affected") {
          buf.set(moovCopy, moovStart);
          await handlePatchedMoov(buf, res, moovStart, moovEnd, moovCopy);
        } else {
          skip(res);
          finishWithBytes(buf);
        }
        return;
      }

      if (shouldInspectMoovTail) {
        const tailScanStart = existing.moovOffsetHint >= reqStart
          ? existing.moovOffsetHint - reqStart
          : 0;
        if (buf.length < tailScanStart + 16) return;
        const found = findMoovInsideRangeBuffer(buf.subarray(tailScanStart), reqStart + tailScanStart);
        if (found.needMore) {
          waitUntil = tailScanStart + (found.expectedEnd || 0);
          return;
        }
        if (found.notFound) {
          skip({ status: "unsupported", reason: "moov_not_found_at_tail" });
          finishWithBytes(buf);
          return;
        }
        if (found.found) {
          const localStart = tailScanStart + found.localStart;
          const localEnd = tailScanStart + found.localEnd;
          const moovCopy = new Uint8Array(buf.subarray(localStart, localEnd));
          const res = analyze(moovCopy);

          if (res.status === "affected") {
            buf.set(moovCopy, localStart);
            await handlePatchedMoov(buf, res, found.globalStart, found.globalEnd, moovCopy);
          } else {
            skip(res);
            finishWithBytes(buf);
          }
        }
      }
    };

    filter.onstop = () => {
      if (phase === "notifying") {
        onstopSeen = true;
        return;
      }
      if (phase !== "done") {
        phase = "done";
        for (let i = 0; i < chunks.length; i++) {
          filter.write(chunks[i]);
        }
        chunks = [];
        filter.close();
      }
    };

    filter.onerror = () => {
      if (phase !== "done") {
        if (force && phase === "notifying") {
          urlStates.delete(key);
          trace(key, "delivery_failed", { message: filter.error });
          reportForce(key, "unconfirmed", { reason: "metadata_stream_interrupted" });
        }
        phase = "done";
        try {
          for (let i = 0; i < chunks.length; i++) filter.write(chunks[i]);
          for (let i = 0; i < tailDuringNotify.length; i++) filter.write(tailDuringNotify[i]);
        } catch {}
        chunks = [];
        tailDuringNotify.length = 0;
        try { filter.disconnect(); } catch {}
      }
    };

    // Keep inspected moov responses out of HTTP disk cache only on known-affected or explicit targets;
    // unaffected MP4s across other sites cache normally.
    if (force || drift || (enabled && (knownAffectedUrls.has(details.url) || isExplicitTargetRequest(details)))) {
      const respHeaders = setOrReplaceHeader(details.responseHeaders, "Cache-Control", "no-store");
      return { responseHeaders: respHeaders };
    }
    return {};
  },
  { urls: ["http://*/*", "https://*/*"] },
  ["blocking", "responseHeaders"]
);

// Settings & popup/test RPC
async function loadSettings() {
  const data = await browser.storage.local.get({
    enabled: true,
    allSites: true,
    extraAllowedHosts: [],
    knownAffectedUrls: []
  });
  enabled = data.enabled !== false;
  allSites = data.allSites !== false;
  extraAllowedHosts = Array.isArray(data.extraAllowedHosts) ? data.extraAllowedHosts : [];
  if (Array.isArray(data.knownAffectedUrls)) {
    for (const u of data.knownAffectedUrls) knownAffectedUrls.add(u);
  }
  const tabs = await browser.tabs.query({});
  for (const t of tabs) updateTabUrl(t.id, t.url);
}
loadSettings();

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.enabled || changes.allSites || changes.extraAllowedHosts) {
    settingsEpoch++;
    urlStates.clear();
    tabDiagnostics.clear();
    for (const tabId of overrides.keys()) clearOverride(tabId);
  }
  if (changes.enabled) enabled = changes.enabled.newValue !== false;
  if (changes.allSites) allSites = changes.allSites.newValue !== false;
  if (changes.extraAllowedHosts) {
    extraAllowedHosts = Array.isArray(changes.extraAllowedHosts.newValue)
      ? changes.extraAllowedHosts.newValue
      : [];
  }
  browser.tabs.query({}).then(tabs => {
    for (const t of tabs) updateTabUrl(t.id, t.url);
  });
});

async function reloadMedia(tabId, url) {
  const aliases = [url];
  for (const source of redirectTargets.keys()) if (resolvedUrl(source) === url) aliases.push(source);
  const frames = await browser.webNavigation.getAllFrames({ tabId });
  await Promise.all((frames || []).map(({ frameId }) => browser.tabs.sendMessage(tabId,
    { type: "XMD_RELEASE_VIDEO", aliases }, { frameId }).catch(() => {})));
  await browser.tabs.reload(tabId, { bypassCache: true });
}

async function startForce(tabId, url, d) {
  const page = tabStates.get(tabId)?.url;
  clearOverride(tabId);
  const request = { url, page, tabId, identity: signedVideoIdentity(url),
    pending: true, events: [], id: ++attemptId };
  overrides.set(tabId, request);
  trace(request, "requested", { reason: d.reason });
  reportForce(request, "applying");
  request.timer = setTimeout(() => {
    if (overrides.get(tabId) === request && tabDiagnostics.get(tabId)?.status === "applying") {
      reportForce(request, "waiting");
      request.timer = setTimeout(() => {
        if (overrides.get(tabId) === request && tabDiagnostics.get(tabId)?.status === "waiting") {
          reportForce(request, "unconfirmed", { reason: "matching_video_not_loaded" });
        }
      }, 45000);
    }
  }, 15000);
  try {
    await reloadMedia(tabId, url);
    return { ok: true };
  } catch (error) {
    if (overrides.get(tabId) === request) {
      clearOverride(tabId);
      recordDiagnostic(tabId, d);
    }
    return { error: error.message };
  }
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "XMD_FORCE_OBSERVED") {
    const request = overrides.get(sender.tab?.id);
    if (!request || request.id !== msg.attempt || !request.timing) return;
    request.observed = msg.observed;
    checkEvidence(request);
    return;
  }
  if (msg.type === "XMD_FORCE_FIX") {
    const { tabId, url } = msg;
    const d = tabDiagnostics.get(tabId);
    if (!enabled || !canForce(d) || d.url !== url) {
      return Promise.resolve({ error: "The video or repair settings changed. Reopen the popup." });
    }
    return startForce(tabId, url, d);
  }
  if (msg.type === "XMD_GET_VIDEOS") {
    return (async () => {
      const frames = await browser.webNavigation.getAllFrames({ tabId: msg.tabId });
      const lists = await Promise.all((frames || []).map(async ({ frameId }) => {
        try {
          return await browser.tabs.sendMessage(msg.tabId, { type: "XMD_LIST_VIDEOS" }, { frameId });
        } catch { return []; }
      }));
      const urls = new Map();
      lists.forEach((list,i) => {
        for (const url of list || []) if (isHttpUrl(url) && !urls.has(url)) urls.set(url, frames[i].frameId);
      });
      const selected = tabDiagnostics.get(msg.tabId)?.url;
      return Array.from(urls, ([url,frameId]) => ({
        url, frameId, allowed: allSites || !!tabStates.get(msg.tabId)?.isTarget ||
          !!frameStates.get(msg.tabId + ":" + frameId)?.isTarget,
        timingStatus: urlStates.get(cacheKey(msg.tabId,resolvedUrl(url)))?.status, drift: measurement(msg.tabId, url)?.drift,
        autoResult: (() => {
          const target = resolvedUrl(url);

          const state = urlStates.get(cacheKey(msg.tabId, target));
          if (!state || state.status === "moov_at_end") return null;
          const data = state.details || {};
          // No completed analysis means parsing stopped before the clock check.
          const check = data.driftAnalysis || {status:"inconclusive", reason:state.reason};
          return { ...check, skipped: check.status === "inconclusive",
            repaired: !!data.autoClock, sampleRate: data.coreSampleRate,
            nominalDelta: data.nominalDelta, timescale: data.audioTimescale };
        })(),
        selected: resolvedUrl(url) === selected
      })).sort((a, b) => Number(b.selected) - Number(a.selected));
    })();
  }
  if (msg.type === "XMD_SET_DRIFT") {
    const { url, drift, tabId } = msg;
    if (!isHttpUrl(url) || (drift && drift.mode !== "auto" && !Mp4Timing.driftFactor(drift.offset, drift.timestamp))) {
      return Promise.resolve({ error: "Invalid drift measurement." });
    }
    if (drift && !allSites && !tabStates.get(tabId)?.isTarget &&
        !Array.from(frameStates).some(([key, info]) => key.startsWith(tabId + ":") && info.isTarget)) {
      return Promise.resolve({ error: "Allow this page host before applying drift correction." });
    }
    const target = resolvedUrl(url);
    const identity = identityOf(target);
    const entries = measurements.get(tabId) || new Map();
    urlStates.delete(entries.get(identity));
    entries.delete(identity);
    if (drift) {
      entries.set(identity, { tabId, url: target, drift, bound: target !== url });
      if (entries.size > MAX_CACHED_URLS) {
        const first = entries.keys().next().value;
        urlStates.delete(entries.get(first));
        entries.delete(first);
      }
    }
    if (entries.size) measurements.set(tabId, entries);
    else measurements.delete(tabId);
    const request = overrides.get(tabId);
    const d = tabDiagnostics.get(tabId);
    if (enabled && request && identityOf(request.url) === identity && d?.forced && d.status === "affected") {
      // Only carry an explicitly confirmed override through this settings reload.
      return startForce(tabId, target, d);
    }
    tabDiagnostics.delete(tabId);
    updateBadge(tabId, "");
    return reloadMedia(tabId, target).then(() => ({ ok: true }));
  }
  if (msg.type === "XMD_GET_STATUS") {
    const tabId = msg.tabId ?? sender.tab?.id;
    return Promise.resolve({
      enabled,
      allSites,
      extraAllowedHosts,
      canForce: canForce(tabDiagnostics.get(tabId)),
      diagnostic: tabId != null ? (tabDiagnostics.get(tabId) || null) : null
    });
  }
  if (msg.type === "XMD_SET_SETTINGS") {
    const patch = {};
    if (typeof msg.enabled === "boolean") patch.enabled = msg.enabled;
    if (typeof msg.allSites === "boolean") patch.allSites = msg.allSites;
    if (Array.isArray(msg.extraAllowedHosts)) patch.extraAllowedHosts = msg.extraAllowedHosts;
    return browser.storage.local.set(patch).then(() => ({ ok: true }));
  }
  if (msg.type === "XMD_QUERY_URL_STATE") {
    if (!allSites && !isExplicitTargetRequest({ tabId: sender.tab?.id, frameId: sender.frameId, documentUrl: sender.url })) {
      return Promise.resolve({ matched: false });
    }
    const u = msg.url;
    const lookup = url => urlStates.get(cacheKey(sender.tab?.id, url));
    const resolved = resolvedUrl(u);
    const s = lookup(resolved);
    const request = overrides.get(sender.tab?.id);
    const attempt = request && request.url === resolved ? request.id : null;
    if (!attempt && (s?.status === "unsupported" || s?.status === "unaffected") && sender.tab && isRequestTargetRelated({
      tabId: sender.tab.id, frameId: sender.frameId, documentUrl: sender.url
    })) {
      recordDiagnostic(sender.tab.id, { url: resolved,
        status: s.status, reason: s.reason, details: s.details, forced: !!attempt });
    }
    if (s && s.status === "affected") {
      return Promise.resolve({
        matched: true, attempt,
        rate: s.rate,
        origDuration: s.origDuration,
        patchedDuration: s.patchedDuration
      });
    }
    return Promise.resolve({ matched: false });
  }
  if (msg.type === "XMD_GET_PATCHED_URLS") {
    const items = [];
    const tabId = sender.tab?.id;
    if (!allSites && !isExplicitTargetRequest({ tabId, frameId: sender.frameId, documentUrl: sender.url })) {
      return Promise.resolve({ items });
    }
    for (const [key, s] of urlStates.entries()) {
      const u = typeof key === "string" ? key : key.url;
      if (key !== cacheKey(tabId, u)) continue;
      if (s && s.status === "affected") {
        const aliases = [u];
        for (const [orig, dest] of redirectTargets.entries()) {
          if (dest === u && !aliases.includes(orig)) aliases.push(orig);
        }
        items.push({
          attempt: typeof key === "string" ? null : key.id,
          url: u,
          aliases,
          rate: s.rate,
          origDuration: s.origDuration,
          patchedDuration: s.patchedDuration
        });
      }
    }
    return Promise.resolve({ items });
  }
});
