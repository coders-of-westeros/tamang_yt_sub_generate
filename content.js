/**
 * TMT Subtitle Translator - Content Script
 * Captures YouTube auto-captions via MutationObserver,
 * translates them using the TMT API, and overlays the result.
 */
console.log("[TMT] content script loaded");

// ─── Configuration ────────────────────────────────────────────────────────────
const TMT_API_URL = "https://tmt.ilprl.ku.edu.np/lang-translate";
const TMT_API_KEY = "team_83d04ec49acc0584";

// ─── State ────────────────────────────────────────────────────────────────────
let isEnabled = true;
let srcLang = "en";
let tgtLang = "ne";
let lastCaptionText = "";
let translationCache = new Map();
let debounceTimer = null;
let overlayEl = null;
let captionObserver = null;
let lastCaptionStartTime = null;

// ─── Load settings from storage ───────────────────────────────────────────────
chrome.storage.sync.get(["isEnabled", "srcLang", "tgtLang"], (data) => {
  if (data.isEnabled !== undefined) isEnabled = data.isEnabled;
  if (data.srcLang) srcLang = data.srcLang;
  if (data.tgtLang) tgtLang = data.tgtLang;
  init();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "SETTINGS_UPDATED") {
    isEnabled = msg.isEnabled;
    srcLang = msg.srcLang;
    tgtLang = msg.tgtLang;
    if (!isEnabled) hideOverlay();
    translationCache.clear();
    lastCaptionText = "";
  }
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function getVideoId() {
  const params = new URLSearchParams(window.location.search);
  return params.get("v");
}

function getVideoUrl() {
  const videoId = getVideoId();
  return videoId ? `https://www.youtube.com/watch?v=${videoId}` : null;
}

function getCurrentVideoTime() {
  const video = document.querySelector("video.html5-main-video");
  return video ? Math.round(video.currentTime * 100) / 100 : null;
}

function formatTime(seconds) {
  if (seconds === null || seconds === undefined) return "unknown";
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

// ─── Initialisation ───────────────────────────────────────────────────────────
function init() {
  console.log("[TMT] Initializing for video:", getVideoUrl());
  createOverlay();
  waitForPlayer();
}

function waitForPlayer() {
  const player = document.querySelector("#movie_player");
  if (player) {
    attachCaptionObserver(player);
  } else {
    setTimeout(waitForPlayer, 1000);
  }
  observeUrlChanges();
}

function observeUrlChanges() {
  document.addEventListener("yt-navigate-finish", () => {
    console.log("[TMT] Navigated to new video:", getVideoUrl());
    translationCache.clear();
    lastCaptionText = "";
    hideOverlay();
    setTimeout(() => {
      const player = document.querySelector("#movie_player");
      if (player) attachCaptionObserver(player);
    }, 1500);
  });
}

// ─── Caption Observer ─────────────────────────────────────────────────────────
function attachCaptionObserver(player) {
  if (captionObserver) captionObserver.disconnect();

  captionObserver = new MutationObserver(() => {
    const captionText = getCurrentCaptionText(player);
    if (captionText && captionText !== lastCaptionText) {
      lastCaptionText = captionText;
      lastCaptionStartTime = getCurrentVideoTime();
      scheduleTranslation(captionText, getVideoUrl());
    } else if (!captionText) {
      if (lastCaptionStartTime !== null) {
        const endTime = getCurrentVideoTime();
        console.log("[TMT] Caption ended:", {
          caption: lastCaptionText,
          startTime: formatTime(lastCaptionStartTime),
          endTime: formatTime(endTime),
          duration: Math.round((endTime - lastCaptionStartTime) * 100) / 100 + " sec",
        });
      }
      hideOverlay();
    }
  });

  captionObserver.observe(player, {
    childList: true,
    subtree: true,
    characterData: true,
  });
}

function getCurrentCaptionText(player) {
  const segments = player.querySelectorAll(".ytp-caption-segment");
  if (!segments.length) return "";
  return Array.from(segments)
    .map((s) => s.textContent.trim())
    .filter(Boolean)
    .join(" ")
    .trim();
}

// ─── Translation ──────────────────────────────────────────────────────────────
function scheduleTranslation(text, videoUrl) {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => translateCaption(text, videoUrl), 300);
}

async function translateCaption(text, videoUrl) {
  if (!isEnabled) return;

  const currentTime = getCurrentVideoTime();
  const timeStr = formatTime(currentTime);

  if (srcLang === tgtLang) {
    console.log("[TMT] Caption (same language, no translation):", { time: timeStr, caption: text });
    showOverlay(text);
    return;
  }

  const cacheKey = `${srcLang}→${tgtLang}:${text}`;
  if (translationCache.has(cacheKey)) {
    const cached = translationCache.get(cacheKey);
    console.log("[TMT] Caption (from cache):", { time: timeStr, original: text, translated: cached });
    showOverlay(cached);
    return;
  }

  try {
    const response = await chrome.runtime.sendMessage({
      type: "TRANSLATE",
      text,
      srcLang,
      tgtLang,
    });

    console.log("[TMT] Translation response:", response);

    // BUG FIX: renamed inner variable from `data` to `response` to avoid
    // redeclaration clash with the outer `data` parameter name that existed
    // in the original code (would cause SyntaxError at runtime).
    if (response && response.message_type === "SUCCESS" && response.output) {
      const translatedText = response.output;

      translationCache.set(cacheKey, translatedText);
      if (translationCache.size > 200) {
        translationCache.delete(translationCache.keys().next().value);
      }

      console.log("[TMT] Caption (translated):", {
        time: timeStr,
        seconds: currentTime,
        original: text,
        translated: translatedText,
        videoUrl,
      });

      // Persist to IndexedDB via background worker (avoids popup-only context issues)
      if (videoUrl) {
        chrome.runtime.sendMessage({
          type: "ADD_TO_DB",
          payload: {
            videoUrl,
            originalText: text,
            translatedText,
            timeLabel: timeStr,
            seconds: currentTime,
          },
        });
      }

      showOverlay(translatedText);
    } else {
      console.warn("[TMT] Translation failed:", response?.message, { time: timeStr });
    }
  } catch (err) {
    console.error("[TMT] Messaging error:", err, { time: timeStr });
  }
}

// ─── Overlay UI ───────────────────────────────────────────────────────────────
function createOverlay() {
  if (overlayEl) return;

  overlayEl = document.createElement("div");
  overlayEl.id = "tmt-subtitle-overlay";
  overlayEl.style.cssText = `
    display: none;
    position: fixed;
    z-index: 9999;
    background: rgba(0,0,0,0.75);
    color: #fff;
    font-size: 18px;
    font-family: sans-serif;
    padding: 6px 14px;
    border-radius: 4px;
    text-align: center;
    pointer-events: none;
    max-width: 860px;
  `;
  document.body.appendChild(overlayEl);
  window.addEventListener("resize", repositionOverlay);
}

function showOverlay(text) {
  if (!overlayEl || !isEnabled) return;
  overlayEl.textContent = text;
  repositionOverlay();
  overlayEl.style.display = "block";
}

function hideOverlay() {
  if (overlayEl) overlayEl.style.display = "none";
}

function repositionOverlay() {
  const video = document.querySelector("video.html5-main-video");
  if (!video || !overlayEl) return;

  const rect = video.getBoundingClientRect();
  const overlayWidth = Math.min(rect.width * 0.85, 860);

  overlayEl.style.width = overlayWidth + "px";
  overlayEl.style.left = rect.left + (rect.width - overlayWidth) / 2 + "px";
  overlayEl.style.transform = "none";
  overlayEl.style.top = rect.top + rect.height * 0.80 + "px";
}