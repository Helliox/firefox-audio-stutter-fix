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
  if (!enabled) return false;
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
  tabDiagnostics.set(tabId, { timestamp: Date.now(), ...info });
  updateBadge(tabId, info.status);
}

function updateBadge(tabId, status) {
  let text = "";
  let color = "#475569";
  if (status === "affected") {
    text = "FIX";
    color = "#16a34a";
  } else if (status === "unaffected") {
    text = "OK";
    color = "#2563eb";
  } else if (status === "unsupported") {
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
  for (const [orig, dest] of redirectTargets.entries()) {
    if (dest === payload.url && !aliases.includes(orig)) aliases.push(orig);
  }
  const msg = { type: "XMD_COMPENSATION_READY", ...payload, aliases };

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
  tabStates.delete(tabId);
  tabDiagnostics.delete(tabId);
  for (const key of frameStates.keys()) {
    if (key.startsWith(`${tabId}:`)) frameStates.delete(key);
  }
});
browser.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) {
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
      redirectTargets.set(details.url, details.redirectUrl);
      if (redirectTargets.size > 64) {
        redirectTargets.delete(redirectTargets.keys().next().value);
      }
    }
  },
  { urls: ["<all_urls>"] }
);

// Only force cache revalidation for URLs known to be affected (or on explicit target hosts),
// so unaffected MP4s across the wider web keep normal HTTP disk caching.
browser.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (!isRequestTargetRelated(details) || !isCandidateMediaRequest(details)) return {};
    const state = urlStates.get(details.url);
    const reqRange = parseByteRangeHeader(getHeader(details.requestHeaders, "range"));
    const isKnownAffected = knownAffectedUrls.has(details.url) || (state && state.status === "affected");
    const explicitTarget = isExplicitTargetRequest(details);

    let needsFreshMoov = false;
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
  { urls: ["<all_urls>"] },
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

    const existing = urlStates.get(details.url);

    // Fast path: unaffected or unsupported -> do not touch stream
    if (existing && (existing.status === "unaffected" || existing.status === "unsupported")) {
      return {};
    }

    // Fast path: affected file, seek/stream outside moov -> zero JS overhead
    if (existing && existing.status === "affected") {
      if (reqEnd < existing.moovStart || reqStart >= existing.moovEnd) {
        return {};
      }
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

    const handlePatchedMoov = async (buf, res, moovStartGlobal, moovEndGlobal, moovCopy) => {
      rememberAffectedUrl(details.url);
      getOrSetLru(details.url, {
        status: "affected",
        moovStart: moovStartGlobal,
        moovEnd: moovEndGlobal,
        patchedMoovBytes: moovCopy,
        rate: res.rate,
        origDuration: res.origDuration,
        patchedDuration: res.patchedDuration,
        maxDeviationMs: res.maxDeviationMs
      });
      recordDiagnostic(details.tabId, {
        url: details.url,
        status: "affected",
        rate: res.rate,
        maxDeviationMs: res.maxDeviationMs,
        details: res.details
      });
      phase = "notifying";
      chunks = [];
      await notifyTabCompensation(details.tabId, details.frameId, {
        url: details.url,
        rate: res.rate,
        origDuration: res.origDuration,
        patchedDuration: res.patchedDuration,
        maxDeviationMs: res.maxDeviationMs
      });
      finishWithBytes(buf);
    };

    filter.ondata = async (event) => {
      if (phase === "done") return;
      const chunk = new Uint8Array(event.data);
      if (phase === "notifying") {
        // Queue any trailing mdat chunks that arrive while tab notification is in flight
        tailDuringNotify.push(chunk);
        return;
      }

      chunks.push(chunk);
      bufferedBytes += chunk.byteLength;

      if (bufferedBytes > MAX_PROBE_BYTES) {
        getOrSetLru(details.url, { status: "unsupported", reason: "moov_exceeds_32mb_cap" });
        recordDiagnostic(details.tabId, { url: details.url, status: "unsupported", reason: "moov_exceeds_32mb_cap" });
        finishWithBytes(null);
        return;
      }

      const buf = concatChunks(chunks, bufferedBytes);

      if (shouldInspectAtStart) {
        if (buf.length < 16) return;
        const scan = Mp4Timing.scanTopLevel(buf);
        if (scan.boxes.length === 0) {
          getOrSetLru(details.url, { status: "unsupported", reason: "not_isobmff" });
          finishWithBytes(buf);
          return;
        }
        if (scan.mdatBeforeMoov) {
          if (scan.moovOffsetHint) {
            getOrSetLru(details.url, { status: "moov_at_end", moovOffsetHint: scan.moovOffsetHint });
          } else {
            getOrSetLru(details.url, { status: "unsupported", reason: "mdat_size_unknown" });
          }
          finishWithBytes(buf);
          return;
        }
        if (!scan.moovBox || scan.needMoreBytes) {
          return; // Keep buffering until full moov arrives
        }

        const moovStart = scan.moovBox.start;
        const moovEnd = scan.moovBox.end;
        const moovCopy = new Uint8Array(buf.subarray(moovStart, moovEnd));
        const res = Mp4Timing.analyzeAndPatchMoov(moovCopy);

        if (res.status === "affected") {
          buf.set(moovCopy, moovStart);
          await handlePatchedMoov(buf, res, moovStart, moovEnd, moovCopy);
        } else {
          getOrSetLru(details.url, { status: res.status, reason: res.reason });
          recordDiagnostic(details.tabId, { url: details.url, status: res.status, reason: res.reason });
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
        if (found.needMore) return;
        if (found.notFound) {
          getOrSetLru(details.url, { status: "unsupported", reason: "moov_not_found_at_tail" });
          recordDiagnostic(details.tabId, { url: details.url, status: "unsupported", reason: "moov_not_found_at_tail" });
          finishWithBytes(buf);
          return;
        }
        if (found.found) {
          const localStart = tailScanStart + found.localStart;
          const localEnd = tailScanStart + found.localEnd;
          const moovCopy = new Uint8Array(buf.subarray(localStart, localEnd));
          const res = Mp4Timing.analyzeAndPatchMoov(moovCopy);

          if (res.status === "affected") {
            buf.set(moovCopy, localStart);
            await handlePatchedMoov(buf, res, found.globalStart, found.globalEnd, moovCopy);
          } else {
            getOrSetLru(details.url, { status: res.status, reason: res.reason });
            recordDiagnostic(details.tabId, { url: details.url, status: res.status, reason: res.reason });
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
    if (knownAffectedUrls.has(details.url) || isExplicitTargetRequest(details)) {
      const respHeaders = setOrReplaceHeader(details.responseHeaders, "Cache-Control", "no-store");
      return { responseHeaders: respHeaders };
    }
    return {};
  },
  { urls: ["<all_urls>"] },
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

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "XMD_GET_STATUS") {
    const tabId = msg.tabId ?? sender.tab?.id;
    return Promise.resolve({
      enabled,
      allSites,
      extraAllowedHosts,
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
    const u = msg.url;
    const s = urlStates.get(u) || urlStates.get(redirectTargets.get(u));
    if (s && s.status === "affected") {
      return Promise.resolve({
        matched: true,
        rate: s.rate,
        origDuration: s.origDuration,
        patchedDuration: s.patchedDuration
      });
    }
    return Promise.resolve({ matched: false });
  }
  if (msg.type === "XMD_GET_PATCHED_URLS") {
    const items = [];
    for (const [u, s] of urlStates.entries()) {
      if (s && s.status === "affected") {
        const aliases = [u];
        for (const [orig, dest] of redirectTargets.entries()) {
          if (dest === u && !aliases.includes(orig)) aliases.push(orig);
        }
        items.push({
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
