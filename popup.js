/**
 * TMT Subtitle Translator - Popup Script
 */

import { getStats, searchCaptions, groupByVideo } from "./db.js";

const enableToggle = document.getElementById("enableToggle");
const srcLangEl = document.getElementById("srcLang");
const tgtLangEl = document.getElementById("tgtLang");
const saveBtn = document.getElementById("saveBtn");
const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const errorMsg = document.getElementById("errorMsg");
const captionCountEl = document.getElementById("captionCount");
const videoCountEl = document.getElementById("videoCount");
const searchInput = document.getElementById("searchInput");
const searchBtn = document.getElementById("searchBtn");
const searchResults = document.getElementById("searchResults");

// ── Load saved settings ────────────────────────────────────────────────────────
chrome.storage.sync.get(["isEnabled", "srcLang", "tgtLang"], (data) => {
  enableToggle.checked = data.isEnabled !== false;
  if (data.srcLang) srcLangEl.value = data.srcLang;
  if (data.tgtLang) tgtLangEl.value = data.tgtLang;
  updateStatus();
  loadStats();
});

function escapeHtml(text = "") {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function truncate(text = "", maxLen = 130) {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + "…";
}

// async function loadStats() {
//   try {
//     // const stats = await getStats();
//     const count = Number(stats?.captionCount || 0);
//     const videos = Number(stats?.videoCount || 0);
//     captionCountEl.textContent = String(count);
//     videoCountEl.textContent = String(videos);
//   } catch (_err) {
//     captionCountEl.textContent = "0";
//     videoCountEl.textContent = "0";
//   }
// }

function renderResults(grouped = []) {
  if (!grouped.length) {
    searchResults.innerHTML = '<div class="empty-state">No matching captions found.</div>';
    return;
  }

  const html = grouped
    .map((group) => {
      const best = group.bestMatch || {};
      const videoUrl = escapeHtml(group.videoUrl || "");
      const timeLabel = escapeHtml(best.timeLabel || "unknown");
      const original = escapeHtml(truncate(best.originalText || ""));
      const translated = escapeHtml(truncate(best.translatedText || ""));
      const deepLink = `${group.videoUrl || ""}&t=${Math.max(0, Math.floor(Number(best.seconds || 0)))}s`;

      return `
        <div class="result-item">
          <div class="result-video">${videoUrl}</div>
          <div class="result-line"><strong>${timeLabel}</strong> • ${translated || original}</div>
          <div class="result-meta">Best match score: ${Number(group.totalScore || 0)} • <a href="${escapeHtml(deepLink)}" target="_blank" rel="noopener noreferrer">Open at timestamp</a></div>
        </div>
      `;
    })
    .join("");

  searchResults.innerHTML = html;
}

async function runSearch() {
  const query = (searchInput.value || "").trim();
  if (!query) {
    searchResults.innerHTML = '<div class="empty-state">Type a query to retrieve captions from IndexedDB.</div>';
    return;
  }

  searchResults.innerHTML = '<div class="empty-state">Searching…</div>';
  try {
    const scored = await searchCaptions(query, 120);
    const grouped = groupByVideo(scored, 8);
    renderResults(grouped || []);
  } catch (_err) {
    searchResults.innerHTML = '<div class="empty-state">Search failed. Try again.</div>';
  }
}

// ── Update UI status indicators ────────────────────────────────────────────────
function updateStatus() {
  const on = enableToggle.checked;
  statusDot.className = "status-dot" + (on ? "" : " off");
  statusText.textContent = on
    ? "Active — overlay will appear on captions"
    : "Disabled — no overlay shown";
}

enableToggle.addEventListener("change", updateStatus);
searchBtn?.addEventListener("click", runSearch);
searchInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") runSearch();
});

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

    // Refresh stats in case settings changes affect capture behavior.
    // loadStats();
  });
});
