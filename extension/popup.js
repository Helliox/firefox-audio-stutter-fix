"use strict";

function addDiagRow(parent, labelText, valueText, valueClass) {
  const row = document.createElement("div");
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = labelText + " ";
  const val = document.createElement("span");
  val.className = valueClass ? `val ${valueClass}` : "val";
  val.textContent = valueText;
  row.append(label, val);
  parent.appendChild(row);
}

function updateScopeNote(allSites) {
  const note = document.getElementById("scopeNote");
  const section = document.getElementById("hostsSection");
  note.textContent = allSites
    ? "Active across all sites (unaffected MP4s pass through untouched and keep normal HTTP caching)."
    : "Restricted to hosts listed above.";
  section.style.opacity = allSites ? "0.65" : "1";
}

const byId = id => document.getElementById(id);
const sidebar = new URLSearchParams(location.search).has("sidebar");
document.body.classList.toggle("sidebar", sidebar);
function switchView(view) {
  if (sidebar) history.replaceState(null,"","#"+view);
  for (const name of ["stutter","av","settings"]) {
    byId(name+"Panel").hidden = name !== view;
    byId(name).setAttribute("aria-pressed", String(name === view));
  }
}
for (const name of ["stutter","av","settings"]) byId(name).onclick=()=>switchView(name);
if (sidebar && ["#av","#settings","#stutter"].includes(location.hash)) switchView(location.hash.slice(1));
const keep = byId("keepVisible");
keep.disabled=true;
browser.sidebarAction.isOpen({}).then(open => {
  keep.checked=open;
  keep.disabled=false;
});
keep.onchange=async () => {
  keep.disabled=true;
  try {
    if (keep.checked) {
      await browser.sidebarAction.open();
      if (!sidebar) window.close();
    } else await browser.sidebarAction.close();
  } catch (error) {
    keep.checked=!keep.checked;
    byId("keepNote").textContent=error.message;
  } finally { keep.disabled=false; }
};
function icon(name,kind,title) {
  const box=byId(name+"Icon");
  box.textContent={off:"○",ok:"✓",skip:"⚠",clean:"=",wait:"…"}[kind];
  box.className=kind==="clean"?"neutral":kind==="off"?"label":kind;
  box.parentNode.title=title;
  box.parentNode.setAttribute("aria-label",(name==="av"?"A/V":"Stutter")+" — "+title);
}
async function init() {
  const manifest = browser.runtime.getManifest();
  document.getElementById("version").textContent = "v" + manifest.version;

  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (sidebar && tab) {
    browser.tabs.onActivated.addListener(info => {
      if (info.windowId === tab.windowId && info.tabId !== tab.id) location.reload();
    });
    browser.tabs.onUpdated.addListener((id,change) => {
      if (id === tab.id && change.status === "complete") location.reload();
    });
  }
  const res = await browser.runtime.sendMessage({ type: "XMD_GET_STATUS", tabId: tab?.id });

  const enabledBox = document.getElementById("enabled");
  const allSitesBox = document.getElementById("allSites");
  const extraBox = document.getElementById("extra");
  const diagBox = document.getElementById("diag");

  enabledBox.checked = !!res.enabled;
  allSitesBox.checked = res.allSites !== false;
  extraBox.value = (res.extraAllowedHosts || []).join("\n");
  updateScopeNote(allSitesBox.checked);

  diagBox.setAttribute("role", "status");
  let timer;
  const pending = status => ["applying", "waiting", "confirming"].includes(status);
  let displayed;
  async function updateStatus() {
    const latest = await browser.runtime.sendMessage({ type: "XMD_GET_STATUS", tabId: tab.id });
    if (latest.diagnostic?.status === displayed && pending(displayed)) {
      timer = setTimeout(updateStatus, displayed === "waiting" ? 1500 : 300);
      return;
    }
    showStatus(latest);
  }

  function showStatus(res) {
    clearTimeout(timer);
    enabledBox.onchange = null;
    diagBox.textContent = "";
    const d = res.diagnostic;
    displayed = d?.status;
    const repaired = d?.status==="affected" && (d.forced || d.details?.compact);
    const skipped = ["unsupported","unconfirmed"].includes(d?.status);
    if (!enabledBox.checked) icon("stutter","off","Disabled");
    else if (!d || pending(d.status)) icon("stutter","wait","Waiting for video");
    else if (skipped) icon("stutter","skip",d.reason || "Skipped");
    else if (repaired) icon("stutter","ok","Stutter fixed");
    else icon("stutter","clean","No stutter repair needed");
    if (!d) {
      const msg = document.createElement("span");
      msg.className = "label";
      msg.textContent = "No MP4 timing activity on this tab yet.";
      diagBox.appendChild(msg);
    } else if (pending(d.status)) {
      const waiting = d.status === "waiting";
      addDiagRow(diagBox, "Status:", waiting ? "Waiting for video" : "Applying Force Fix…", "neutral");
      const note = document.createElement("small");
      note.textContent = d.status === "confirming" ? "Metadata sent. Checking Firefox playback speed…" : waiting ? "Start the video at the same quality. Reload to cancel." :
        "Reloading this tab and checking the video timing.";
      diagBox.appendChild(note);
      timer = setTimeout(updateStatus, waiting ? 1500 : 300);
    } else if (d.status === "unconfirmed") {
      addDiagRow(diagBox, "Status:", "Force Fix unconfirmed", "skip");
      addDiagRow(diagBox, "Reason:", d.reason === "matching_video_not_loaded"
        ? "No matching video loaded. Reload, select the same quality and retry." : d.reason);
    } else if (d.status === "affected") {
      const drift = d.details?.factor && d.details.factor !== 1;
      const label = d.forced ? "Force Fix active" : d.details?.compact ? "Stutter fixed" : "";
      addDiagRow(diagBox, "Status:", [label, d.details?.autoClock ? "AAC clock corrected (Auto)" : drift && "Drift corrected"].filter(Boolean).join(" + "), "ok");
      if (d.forced) addDiagRow(diagBox, "Native rate:", d.observed.rate.toFixed(6) + "x");
      addDiagRow(diagBox, "Rate:", `${d.rate.toFixed(6)}x`);
      if (d.details?.compact) addDiagRow(diagBox, "Gap model error:", `${d.maxDeviationMs.toFixed(1)} ms`);
    } else if (d.reason === "clock_drift_detected") {
      addDiagRow(diagBox,"A/V:", "AAC clock drift detected. Open A/V to correct it.", "skip");
    } else if (d.status === "unaffected" && !res.canForce) {
      addDiagRow(diagBox, "Status:", "Unaffected (untouched)", "neutral");
      addDiagRow(diagBox, "Reason:", d.reason || "clean");
    } else {
      addDiagRow(diagBox, "Status:", d.forced ? "Force Fix rejected" : "Skipped safely", "skip");
      addDiagRow(diagBox, "Reason:", d.reason || "unsupported");
      const button = document.createElement("button");
      button.id = "forceFix";
      button.textContent = "Force Fix";
      const note = document.createElement("small");
      note.setAttribute("role", "status");
      function refresh() {
        button.disabled = !res.canForce || !enabledBox.checked;
        note.textContent = !res.canForce ? "This file cannot be repaired by overriding timing checks." :
          !enabledBox.checked ? "Enable MP4 timing repair first." :
          "Reloads this tab once. Audio may go out of sync. Reload again to undo.";
      }
      refresh();
      enabledBox.onchange = refresh;
      button.addEventListener("click", async () => {
        showStatus({ diagnostic: { status: "applying" } });
        clearTimeout(timer);
        try {
          const result = await browser.runtime.sendMessage({ type: "XMD_FORCE_FIX", tabId: tab.id, url: d.url });
          if (result.error) throw new Error(result.error);
          await updateStatus();
        } catch (error) {
          showStatus(res);
          diagBox.querySelector("small").textContent = error.message;
        }
      });
      diagBox.append(button, note);
    }
  }
  showStatus(res);
  const driftReady = setupDrift(tab.id).catch(e => { document.getElementById("driftNote").textContent = e.message; });

  enabledBox.addEventListener("change", async () => {
    icon("stutter",enabledBox.checked?"wait":"off",enabledBox.checked?"Waiting for video":"Disabled");
    await browser.runtime.sendMessage({ type: "XMD_SET_SETTINGS", enabled: enabledBox.checked });
  });

  allSitesBox.addEventListener("change", async () => {
    updateScopeNote(allSitesBox.checked);
    await browser.runtime.sendMessage({ type: "XMD_SET_SETTINGS", allSites: allSitesBox.checked });
  });

  document.getElementById("save").addEventListener("click", async () => {
    const hosts = extraBox.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    await browser.runtime.sendMessage({ type: "XMD_SET_SETTINGS", extraAllowedHosts: hosts });
  });
  await driftReady;
  browser.runtime.onMessage.addListener(msg => {
    if (msg.type !== "XMD_CLOCK_RESULT" || msg.tabId !== tab.id) return;
    if (!byId("video").value) setupDrift(tab.id).catch(()=>{});
  });
}

function showClockDetails(result) {
  const box = byId("clockDetails");
  box.replaceChildren();
  box.hidden = !result?.skipped;
  if (box.hidden) return;
  const reasons = {
    unsupported_drift_clock: "Requires AAC-LC with 1024 samples and matching clocks",
    unsupported_track_layout: "Fragmented MP4 or unexpected track count",
    unsupported_edit_list: "Unsupported track edits",
    missing_sample_table: "Missing sample counts",
    audio_sample_count_mismatch: "Audio sample counts disagree",
    video_sample_count_mismatch: "Video sample counts disagree",
    missing_timing_boxes: "Missing or invalid timing tables",
    invalid_audio_stts: "Invalid audio packet timestamps",
    invalid_video_stts: "Invalid video frame timestamps",
    not_aac_mp4a: "No readable AAC configuration",
    unsupported_aac_config: "Unsupported AAC configuration",
    non_integer_nominal_frame_delta: "AAC frames span fractional clock ticks",
    moov_exceeds_32mb_cap: "Metadata exceeds the 32 MiB inspection limit",
    moov_not_found_at_tail: "Metadata missing from the requested range",
    not_isobmff: "Unrecognized MP4 container",
    malformed_box_bounds: "Invalid MP4 metadata boundaries"
  };
  const code = result.reason || "missing_timing_data";
  addDiagRow(box,"Reason:",reasons[code] || code.replaceAll("_"," "), "neutral");
  box.title = code;
  if (result.sampleRate) addDiagRow(box,"AAC sample rate:",result.sampleRate+" Hz");
  if (result.nominalDelta) addDiagRow(box,"Expected packet duration:",result.nominalDelta+" ticks");
  if (result.timescale) addDiagRow(box,"Audio clock:",result.timescale+" ticks/s");
  addDiagRow(box,"Confidence:","Insufficient","skip");
}

async function setupDrift(tabId) {
  const el = id => document.getElementById(id);
  const select = el("video");
  const items = await browser.runtime.sendMessage({ type: "XMD_GET_VIDEOS", tabId });
  browser.runtime.onMessage.addListener(msg => {
    if (msg.type !== "XMD_CLOCK_RESULT" || msg.tabId !== tabId || !select.value) return;
    browser.runtime.sendMessage({type:"XMD_GET_VIDEOS",tabId}).then(latest => {
      const current = items[select.selectedIndex];
      const found = latest.find(entry => entry.url === select.value);
      if (!current || !found) return;
      Object.assign(current,found);
      preview();
      live();
    }).catch(()=>{});
  });
  select.replaceChildren();
  for (const { url } of items) {
    const u = new URL(url);
    const filename = u.pathname.split("/").filter(Boolean).pop() || u.host;
    const option = new Option((select.length + 1) + ". " + filename + " · " + u.host, url);
    option.title = option.text;
    select.add(option);
  }
  function preview() {
    const auto = el("mode").value === "auto";
    const item = items[select.selectedIndex];
    const result = item?.autoResult;
    const finding = el("finding");
    showClockDetails(item?.allowed ? result : null);
    finding.className = result?.repaired ? "ok" : result?.factor || result?.skipped ? "skip" : "neutral";
    finding.textContent = !item ? "" : !item.allowed ? "Site outside detection scope." :
      !result ? "Waiting for MP4 timing data…" :
      result.factor ? (result.repaired ? "AAC clock corrected" : "AAC clock drift detected") +
        " · " + (result.offset > 0 ? "+" : "") + result.offset.toFixed(3) + " s over the track" :
      result.skipped ? "Timing analysis inconclusive." : "No confirmed AAC clock drift.";
    el("manualFields").hidden = auto;
    el("mode").disabled = !el("drift").checked;
    const factor = auto ? result?.factor : Mp4Timing.driftFactor(el("offset").valueAsNumber, el("timestamp").valueAsNumber);
    el("percent").textContent = factor ? (factor > 1 ? "+" : "") + ((factor - 1) * 100).toFixed(4) + "%" : "—";
    el("apply").disabled = !select.value || (el("drift").checked && !auto && (!factor || factor === 1));
    el("reset").disabled = !select.value;
    el("driftNote").textContent = !select.value ? "Load an HTTP(S) video first." :
      !el("drift").checked ? (item?.drift ? "Click Apply to turn off drift correction." :
        result?.factor ? "Detection only. Enable Auto and click Apply to repair." : "Detection only. Drift correction is off.") :
      auto ? result?.repaired ? "Auto correction active." :
        "Apply reloads the tab. Auto repairs confirmed clock errors only." :
      !factor ? "Use a positive timestamp and a correction within ±10%." :
      "Apply or Reset reloads this tab. Settings last until this tab closes.";
  }
  let serial=0;
  async function live(seconds) {
    const id=++serial;
    const item=items[select.selectedIndex];
    const note=el("liveNote");
    for (const b of document.querySelectorAll("#steps button,#live,#clearLive")) b.disabled=!item;
    if (!item) { icon("av","off","No video"); return; }
    if (seconds && !item.allowed) {
      note.textContent="Allow this site in Settings first.";
      icon("av","skip",note.textContent);
      return;
    }
    let reply;
    try {
      reply=await browser.tabs.sendMessage(tabId,{type:"XMD_LIVE_OFFSET",url:item.url,seconds},{frameId:item.frameId});
    } catch { reply={error:"Video unavailable. Reopen this popup."}; }
    if (id!==serial) return;
    if (reply?.error || !reply) {
      note.textContent=reply?.error || "Reload the video page first.";
      icon("av","skip",note.textContent);
      return;
    }
    el("constant").value=reply.seconds;
    note.textContent=reply.seconds ? "Live offset set to "+reply.seconds.toFixed(3)+" s." : "No constant offset.";
    if (!item.allowed) icon("av","off","Site outside detection scope");
    else if (item.autoResult?.factor && !item.autoResult.repaired && !(item.drift && item.timingStatus==="affected"))
      icon("av","skip","AAC clock drift detected. Correction inactive.");
    else if (item.autoResult?.skipped) icon("av","skip","Timing analysis inconclusive");
    else if (reply.seconds || item.autoResult?.factor || (item.drift && !item.drift.mode && item.timingStatus==="affected"))
      icon("av","ok","Correction enabled");
    else if (item.autoResult) icon("av","clean","No confirmed clock drift");
    else icon("av","wait","Waiting for metadata");
  }
  el("live").onclick=()=>live(el("constant").valueAsNumber);
  el("clearLive").onclick=()=>live(0);
  for (const b of document.querySelectorAll("#steps button")) b.onclick=()=>{
    const value=Math.round((el("constant").valueAsNumber || 0)*1000+Number(b.dataset.ms))/1000;
    el("constant").value=value;
    live(value);
  };
  function populate() {
    live();
    const drift = items[select.selectedIndex]?.drift;
    el("drift").checked = !!drift;
    el("mode").value = drift && drift.mode !== "auto" ? "manual" : "auto";
    el("offset").value = drift?.offset ?? 0;
    el("timestamp").value = drift?.timestamp ?? 600;
    select.title = select.selectedOptions[0]?.text || "";
    preview();
  }
  select.onchange = populate;
  for (const id of ["drift", "mode", "offset", "timestamp"]) el(id).oninput = preview;
  populate();
  async function save(reset) {
    const drift = !reset && el("drift").checked ?
      el("mode").value === "auto" ? { mode: "auto" } : { offset: el("offset").valueAsNumber, timestamp: el("timestamp").valueAsNumber } : null;
    try {
      const result = await browser.runtime.sendMessage({ type: "XMD_SET_DRIFT", tabId, url: select.value, drift });
      if (result.error) throw new Error(result.error);
      if (!sidebar) window.close();
    } catch (e) { el("driftNote").textContent = e.message; }
  }
  el("apply").onclick = () => save(false);
  el("reset").onclick = () => save(true);
}

init();

