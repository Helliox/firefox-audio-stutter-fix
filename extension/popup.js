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

async function init() {
  const manifest = browser.runtime.getManifest();
  document.getElementById("version").textContent = "v" + manifest.version;

  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const res = await browser.runtime.sendMessage({ type: "XMD_GET_STATUS", tabId: tab?.id });

  const enabledBox = document.getElementById("enabled");
  const allSitesBox = document.getElementById("allSites");
  const extraBox = document.getElementById("extra");
  const diagBox = document.getElementById("diag");

  enabledBox.checked = !!res.enabled;
  allSitesBox.checked = res.allSites !== false;
  extraBox.value = (res.extraAllowedHosts || []).join("\n");
  updateScopeNote(allSitesBox.checked);

  diagBox.textContent = "";
  const d = res.diagnostic;
  if (!d) {
    const msg = document.createElement("span");
    msg.className = "label";
    msg.textContent = "No MP4 timing activity on this tab yet.";
    diagBox.appendChild(msg);
  } else if (d.status === "affected") {
    addDiagRow(diagBox, "Status:", "Patched (stutter fixed)", "ok");
    addDiagRow(diagBox, "Rate:", `${d.rate.toFixed(6)}x`);
    addDiagRow(diagBox, "Max sync dev:", `${d.maxDeviationMs.toFixed(1)} ms`);
  } else if (d.status === "unaffected") {
    addDiagRow(diagBox, "Status:", "Unaffected (untouched)", "neutral");
    addDiagRow(diagBox, "Reason:", d.reason || "clean");
  } else {
    addDiagRow(diagBox, "Status:", "Skipped safely", "skip");
    addDiagRow(diagBox, "Reason:", d.reason || "unsupported");
  }

  enabledBox.addEventListener("change", async () => {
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
}

init();
