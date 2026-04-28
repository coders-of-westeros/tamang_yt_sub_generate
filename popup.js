/**
 * TMT Subtitle Translator - Popup Script
 */

const enableToggle = document.getElementById("enableToggle");
const srcLangEl    = document.getElementById("srcLang");
const tgtLangEl    = document.getElementById("tgtLang");
const saveBtn      = document.getElementById("saveBtn");
const statusDot    = document.getElementById("statusDot");
const statusText   = document.getElementById("statusText");
const errorMsg     = document.getElementById("errorMsg");

// ── Load saved settings ────────────────────────────────────────────────────────
chrome.storage.sync.get(["isEnabled", "srcLang", "tgtLang"], (data) => {
  enableToggle.checked = data.isEnabled !== false;
  if (data.srcLang) srcLangEl.value = data.srcLang;
  if (data.tgtLang) tgtLangEl.value = data.tgtLang;
  updateStatus();
});

// ── Update UI status indicators ────────────────────────────────────────────────
function updateStatus() {
  const on = enableToggle.checked;
  statusDot.className = "status-dot" + (on ? "" : " off");
  statusText.textContent = on
    ? "Active — overlay will appear on captions"
    : "Disabled — no overlay shown";
}

enableToggle.addEventListener("change", updateStatus);

// ── Save & broadcast ───────────────────────────────────────────────────────────
saveBtn.addEventListener("click", () => {
  const src = srcLangEl.value;
  const tgt = tgtLangEl.value;

  if (src === tgt) {
    errorMsg.style.display = "block";
    return;
  }

  errorMsg.style.display = "none";

  const settings = {
    isEnabled: enableToggle.checked,
    srcLang: src,
    tgtLang: tgt,
  };

  chrome.storage.sync.set(settings, () => {
    // Send message to the active YouTube tab
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0] && tabs[0].url.includes("youtube.com")) {
        chrome.tabs.sendMessage(tabs[0].id, {
          type: "SETTINGS_UPDATED",
          ...settings,
        });
      }
    });

    // Confirm save with button flash
    saveBtn.textContent = "✓ Saved!";
    setTimeout(() => (saveBtn.textContent = "Apply Settings"), 1500);
  });
});
