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
const askAiBtn = document.getElementById("askAiBtn");
const aiResultsEl = document.getElementById("aiResults");
const groqApiKeyInput = document.getElementById("groqApiKey");
const tmtApiKeyInput = document.getElementById("tmtApiKey");

// ── Load saved settings ────────────────────────────────────────────────────────
chrome.storage.sync.get(["isEnabled", "srcLang", "tgtLang", "groqApiKey", "tmtApiKey"], (data) => {
  enableToggle.checked = data.isEnabled !== false;
  if (data.srcLang) srcLangEl.value = data.srcLang;
  if (data.tgtLang) tgtLangEl.value = data.tgtLang;
  if (data.groqApiKey) groqApiKeyInput.value = data.groqApiKey;
  if (data.tmtApiKey) tmtApiKeyInput.value = data.tmtApiKey;
  updateStatus();
  loadStats();
});

// Auto-save the API key on blur
groqApiKeyInput?.addEventListener("change", () => {
  chrome.storage.sync.set({ groqApiKey: groqApiKeyInput.value.trim() });
});
tmtApiKeyInput?.addEventListener("change", () => {
  chrome.storage.sync.set({ tmtApiKey: tmtApiKeyInput.value.trim() });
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
      const videoTitle = escapeHtml(group.videoTitle || group.videoUrl);
      const videoScore = Number(group.totalScore || 0).toFixed(2);
      const videoLink = escapeHtml(group.videoUrl || "");

      const captionsHtml = (group.topCaptions || []).map((cap) => {
          const timeLabel = escapeHtml(cap.timeLabel || "unknown");
          const original = escapeHtml(truncate(cap.originalText || ""));
          const translated = escapeHtml(truncate(cap.translatedText || ""));
          const capScore = Number(cap.score || 0).toFixed(2);
          const deepLink = `${group.videoUrl || ""}&t=${Math.max(0, Math.floor(Number(cap.seconds || 0)))}s`;
          const titleBadge = (cap.titleScore > 0)
              ? `<span style="font-size: 9px; background: #7c3aed33; color: #a78bfa; border-radius: 4px; padding: 1px 5px; margin-left: 4px;">title match</span>`
              : "";

          return `
            <div class="result-caption-item" style="margin-left: 10px; margin-top: 8px; border-left: 2px solid #555; padding-left: 8px;">
              <div class="result-line"><strong>${timeLabel}</strong>${titleBadge} • ${translated || original}</div>
              <div class="result-meta" style="font-size: 0.85em; color: #aaa;">Score: ${capScore} • <a href="${escapeHtml(deepLink)}" target="_blank" rel="noopener noreferrer">Jump to timestamp</a></div>
            </div>
          `;
      }).join("");

      return `
        <div class="result-item" style="margin-bottom: 16px; padding-bottom: 8px; border-bottom: 1px solid #444;">
          <div class="result-video" style="font-weight: bold; color: #4dabf7; margin-bottom: 4px;">
            <a href="${videoLink}" target="_blank" rel="noopener noreferrer" style="color: #4dabf7; text-decoration: none;">${videoTitle}</a>
            <span style="font-size: 0.85em; font-weight: normal; color: #888;">(Score: ${videoScore})</span>
          </div>
          ${captionsHtml}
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
    const scored = await searchCaptions(query);
    const grouped = groupByVideo(scored, 3, 5);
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

// ── Ask AI ────────────────────────────────────────────────────────────────────
function renderAiResults(results) {
  if (!results.length) {
    aiResultsEl.style.display = "block";
    aiResultsEl.innerHTML = `
      <div class="ai-results-header">✨ AI Results</div>
      <div class="empty-state">AI could not find relevant matches.</div>
    `;
    return;
  }

  const html = results.map((r) => {
    const timeLabel = escapeHtml(r.timeLabel || "unknown");
    const original = escapeHtml(truncate(r.originalText || ""));
    const translated = escapeHtml(truncate(r.translatedText || ""));
    const reason = escapeHtml(r.aiReason || "");
    const deepLink = `${r.videoUrl || ""}&t=${Math.max(0, Math.floor(Number(r.seconds || 0)))}s`;

    return `
      <div class="ai-result-item">
        <div class="result-line"><strong>${timeLabel}</strong> • ${translated || original}</div>
        <div class="ai-reason">💡 ${reason}</div>
        <div class="result-meta" style="margin-top: 4px; font-size: 10px; color: #888;"><a href="${escapeHtml(deepLink)}" target="_blank" rel="noopener noreferrer" style="color: #a855f7;">Jump to timestamp</a></div>
      </div>
    `;
  }).join("");

  aiResultsEl.style.display = "block";
  aiResultsEl.innerHTML = `
    <div class="ai-results-header">✨ AI Picks</div>
    ${html}
  `;
}

async function runAiSearch() {
  const query = (searchInput.value || "").trim();
  if (!query) {
    aiResultsEl.style.display = "block";
    aiResultsEl.innerHTML = `<div class="ai-results-header">✨ AI</div><div class="empty-state">Enter a search query first.</div>`;
    return;
  }

  const apiKey = groqApiKeyInput?.value?.trim();
  if (!apiKey) {
    aiResultsEl.style.display = "block";
    aiResultsEl.innerHTML = `<div class="ai-results-header">✨ AI</div><div class="empty-state">Please enter your Groq API key above.</div>`;
    return;
  }

  // Show loading state
  askAiBtn.disabled = true;
  askAiBtn.textContent = "⏳ Thinking…";
  aiResultsEl.style.display = "block";
  aiResultsEl.innerHTML = `<div class="ai-results-header">✨ AI</div><div class="empty-state">Searching locally & asking Groq…</div>`;

  try {
    // Step 1: Local fuzzy search to get candidates
    const scored = await searchCaptions(query);
    const topCandidates = scored.slice(0, 20).map((c) => ({
      videoUrl: c.videoUrl,
      timeLabel: c.timeLabel,
      seconds: c.seconds,
      originalText: c.originalText,
      translatedText: c.translatedText,
    }));

    if (!topCandidates.length) {
      aiResultsEl.innerHTML = `<div class="ai-results-header">✨ AI</div><div class="empty-state">No captions in the database to analyze.</div>`;
      return;
    }

    // Step 2: Send to Groq via background worker
    const response = await chrome.runtime.sendMessage({
      type: "GROQ_RERANK",
      query,
      candidates: topCandidates,
      groqApiKey: apiKey,
    });

    if (response?.error) {
      aiResultsEl.innerHTML = `<div class="ai-results-header">✨ AI</div><div class="empty-state">Error: ${escapeHtml(response.error)}</div>`;
      return;
    }

    renderAiResults(response?.results || []);
  } catch (err) {
    aiResultsEl.innerHTML = `<div class="ai-results-header">✨ AI</div><div class="empty-state">Error: ${escapeHtml(err.message)}</div>`;
  } finally {
    askAiBtn.disabled = false;
    askAiBtn.textContent = "✨ Ask AI";
  }
}

askAiBtn?.addEventListener("click", runAiSearch);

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
