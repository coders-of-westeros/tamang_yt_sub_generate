/**
 * TMT Content Script — Shared State & Constants
 *
 * All variables here use `var` so they are accessible in the shared
 * global scope across every file in the multi-file content-script bundle.
 * Local variables inside functions still use let/const as normal.
 */

// ─── Configuration ────────────────────────────────────────────────────────────
var TMT_API_URL = "https://tmt.ilprl.ku.edu.np/lang-translate"; // kept for reference

// ── Rate-limit constants ──────────────────────────────────────────────────────
// MIN_REQUEST_INTERVAL_MS: hard floor between any two API calls.
// Tune this to just above the server's per-client rate-limit window.
var MIN_REQUEST_INTERVAL_MS = 5000;  // max 12 req/min — safe for strict APIs
var STABILITY_DELAY_MS = 400;   // wait for text to stop updating (mid-sentence)
var STABILITY_PUNCTUATION_MS = 150;   // fire faster when sentence ends with . ! ?
var RATE_LIMIT_MAX_BACKOFF_MS = 60000; // cap exponential backoff at 60 s

// ─── Runtime State ────────────────────────────────────────────────────────────
var isEnabled = true;
var srcLang = "en";
var tgtLang = "ne";

var lastCaptionText = "";   // last raw text seen from the DOM
var lastTranslatedText = "";   // last text we successfully sent to the API
var captionBuffer = "";   // sliding-window accumulator (reassembled sentence)
var lastCaptionStartTime = null;

var translationCache = new Map(); // in-memory cache: cacheKey → translatedText

var overlayEl = null;  // the subtitle overlay <div>
var captionObserver = null;  // MutationObserver watching the player

// ── Queue / rate-limit state ──────────────────────────────────────────────────
var stabilityTimer = null;   // fires when caption text stops changing
var translationQueueTimer = null;
var pendingTranslation = null;
var translationInFlight = false;
var translationRequestCounter = 0;
var latestQueuedRequestId = 0;
var lastRequestFiredAt = 0;      // wall-clock ms of the last dispatched request
var rateLimitBackoffUntil = 0;
var rateLimitBackoffDelay = 3000;
/**
 * TMT Content Script — Utility Helpers
 *
 * Pure functions with no side-effects that derive information from the
 * page/DOM. No state is read or written here — callers pass what they need.
 */

// ─── Video metadata ───────────────────────────────────────────────────────────

function getVideoId() {
  const params = new URLSearchParams(window.location.search);
  return params.get("v");
}

function getVideoUrl() {
  const videoId = getVideoId();
  return videoId ? `https://www.youtube.com/watch?v=${videoId}` : null;
}

function getVideoTitle() {
  // Primary: og:title meta tag (most reliable, set early by YouTube)
  const ogTitle = document.querySelector('meta[property="og:title"]');
  if (ogTitle?.content) return ogTitle.content.trim();

  // Fallback: the main page <title> element (has " - YouTube" suffix)
  const pageTitle = document.title;
  if (pageTitle) return pageTitle.replace(/ - YouTube$/, "").trim();

  return null;
}

// ─── Playback ─────────────────────────────────────────────────────────────────

function getCurrentVideoTime() {
  const video = document.querySelector("video.html5-main-video");
  return video ? Math.round(video.currentTime * 100) / 100 : null;
}

// ─── Formatting ───────────────────────────────────────────────────────────────

function formatTime(seconds) {
  if (seconds === null || seconds === undefined) return "unknown";
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}
/**
 * TMT Content Script — Overlay UI
 *
 * Handles creating, showing, hiding, and repositioning the subtitle overlay.
 */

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
/**
 * TMT Content Script — Cache Management
 *
 * Handles instantly returning translations if they already exist in the
 * in-memory cache or the background IndexedDB cache.
 */

/**
 * Checks in-memory cache and IndexedDB cache. 
 * If found, displays it immediately and returns true.
 * If not found, returns false.
 */
async function checkCacheAndShow(text, videoUrl, currentTime, timeStr) {
  if (!isEnabled) return false;

  if (srcLang === tgtLang) {
    showOverlay(text);
    return true;
  }

  const cacheKey = `${srcLang}\u2192${tgtLang}:${text}`;
  if (translationCache.has(cacheKey)) {
    console.log("[TMT] Cache hit (memory):", text);
    showOverlay(translationCache.get(cacheKey));
    return true;
  }

  if (videoUrl) {
    try {
      const secondsKey = Math.round(currentTime);
      const dbCacheRes = await chrome.runtime.sendMessage({
        type: "GET_CACHED_TRANSLATION",
        payload: { videoUrl, seconds: secondsKey, srcLang, tgtLang },
      });

      if (dbCacheRes && dbCacheRes.found) {
        console.log("[TMT] Caption (from DB cache):", { time: timeStr, original: text });
        translationCache.set(cacheKey, dbCacheRes.translatedText);
        if (translationCache.size > 200) translationCache.delete(translationCache.keys().next().value);
        showOverlay(dbCacheRes.translatedText);
        return true;
      }
    } catch (err) {
      console.warn("[TMT] DB cache lookup error:", err);
    }
  }

  return false;
}
/**
 * TMT Content Script — Translation Queue & Rate Limiter
 *
 * Responsible for enforcing the minimum wall-clock gap between API calls
 * and handling exponential backoff upon receiving 429 errors.
 */

// ── Wall-clock inter-request gap guard ────────────────────────────────────────

// Returns how many ms we still need to wait before we're allowed to fire.
function msUntilNextRequest() {
  const sinceLastRequest = Date.now() - lastRequestFiredAt;
  return Math.max(0, MIN_REQUEST_INTERVAL_MS - sinceLastRequest);
}

function getBackoffDelayMs() {
  return Math.max(0, rateLimitBackoffUntil - Date.now());
}

function scheduleQueueDrain(delayMs) {
  if (translationQueueTimer) clearTimeout(translationQueueTimer);
  translationQueueTimer = setTimeout(() => {
    translationQueueTimer = null;
    drainTranslationQueue();
  }, Math.max(0, delayMs));
}

function enqueueTranslation(text, videoUrl, currentTime, timeStr) {
  const requestId = ++translationRequestCounter;
  latestQueuedRequestId = requestId;
  pendingTranslation = { requestId, text, videoUrl, currentTime, timeStr };
  drainTranslationQueue();
}

function drainTranslationQueue() {
  if (!isEnabled || translationInFlight || !pendingTranslation) return;

  // 1. Respect exponential backoff from a 429
  const backoffMs = getBackoffDelayMs();
  if (backoffMs > 0) { scheduleQueueDrain(backoffMs); return; }

  // 2. Enforce minimum wall-clock gap between requests
  const gapMs = msUntilNextRequest();
  if (gapMs > 0) { scheduleQueueDrain(gapMs); return; }

  const request = pendingTranslation;
  pendingTranslation = null;
  translationInFlight = true;
  lastRequestFiredAt = Date.now();

  translateCaption(request)
    .finally(() => {
      translationInFlight = false;
      if (pendingTranslation) drainTranslationQueue();
    });
}

async function translateCaption(request) {
  if (!isEnabled) return;
  const { requestId, text, videoUrl, currentTime, timeStr } = request;
  const cacheKey = `${srcLang}\u2192${tgtLang}:${text}`;

  try {
    const response = await chrome.runtime.sendMessage({ type: "TRANSLATE", text, srcLang, tgtLang });

    // ── 429 handling with exponential backoff + ±20% jitter ─────────────────
    if (response?.httpStatus === 429 || /\b429\b/.test(response?.message || "")) {
      const retryAfterMs = Number(response?.retryAfterMs);
      const baseDelay = Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : rateLimitBackoffDelay;
      // Add ±20% jitter to spread retries and avoid a thundering-herd effect
      const jitter = baseDelay * 0.2 * (Math.random() * 2 - 1);
      const backoffWithJitter = Math.round(Math.min(baseDelay + jitter, RATE_LIMIT_MAX_BACKOFF_MS));

      rateLimitBackoffUntil = Date.now() + backoffWithJitter;
      rateLimitBackoffDelay = Math.min(rateLimitBackoffDelay * 2, RATE_LIMIT_MAX_BACKOFF_MS);
      console.warn(`[TMT] Rate-limited (429). Backing off ${backoffWithJitter}ms. Next backoff: ${rateLimitBackoffDelay}ms`);

      if (pendingTranslation) drainTranslationQueue();
      return;
    }

    if (response && response.message_type === "SUCCESS" && response.output) {
      const translatedText = response.output;

      // Mark as successfully translated so stability timer can skip duplicates
      lastTranslatedText = text;

      translationCache.set(cacheKey, translatedText);
      if (translationCache.size > 200) translationCache.delete(translationCache.keys().next().value);

      // Reset backoff delay on success (it may have been elevated by a prior 429)
      rateLimitBackoffDelay = 3000;

      console.log("[TMT] Translated:", { time: timeStr, original: text, translated: translatedText });

      if (videoUrl) {
        chrome.runtime.sendMessage({
          type: "ADD_TO_DB",
          payload: {
            videoUrl,
            videoTitle: getVideoTitle(),
            originalText: text,
            translatedText,
            timeLabel: timeStr,
            seconds: Math.round(currentTime),
            srcLang,
            tgtLang,
          },
        });
      }

      showOverlay(translatedText);
    } else {
      console.warn("[TMT] Translation failed:", response?.message);
    }
  } catch (err) {
    console.error("[TMT] Messaging error:", err);
  }
}
/**
 * TMT Content Script — Caption Observer
 *
 * Scrapes the YouTube DOM, reconstructs full sentences from the rolling 
 * caption window, and schedules translations.
 */

function attachCaptionObserver(player) {
  if (captionObserver) captionObserver.disconnect();

  captionObserver = new MutationObserver(() => {
    const domText = getCurrentCaptionText(player);

    if (!domText) {
      lastCaptionText = "";
      captionBuffer = "";
      // Caption disappeared — don't blank the overlay immediately;
      if (stabilityTimer) { clearTimeout(stabilityTimer); stabilityTimer = null; }
      setTimeout(() => {
        if (!getCurrentCaptionText(player)) hideOverlay();
      }, 800);
      return;
    }

    if (domText === lastCaptionText) return;

    // --- Accumulate Sentence from Sliding Window ---
    const oldWords = lastCaptionText.split(/\s+/).filter(Boolean);
    const newWordsArr = domText.split(/\s+/).filter(Boolean);

    let overlap = 0;
    const maxCheck = Math.min(oldWords.length, newWordsArr.length);
    for (let i = maxCheck; i > 0; i--) {
      const oldSuffix = oldWords.slice(oldWords.length - i).join(" ");
      const newPrefix = newWordsArr.slice(0, i).join(" ");
      if (oldSuffix === newPrefix) {
        overlap = i;
        break;
      }
    }

    const newWords = newWordsArr.slice(overlap);
    lastCaptionText = domText;
    lastCaptionStartTime = getCurrentVideoTime();

    if (overlap === 0 || !captionBuffer) {
      // Hard break (speaker change, scene cut, or no overlap)
      captionBuffer = domText;
    } else if (newWords.length > 0) {
      // Append new words
      captionBuffer += " " + newWords.join(" ");
    }

    // Cap buffer length to prevent runaway sizes when punctuation is missing
    if (captionBuffer.split(/\s+/).length > 20) {
      captionBuffer = domText;
    }

    const currentTime = lastCaptionStartTime;
    const timeStr = formatTime(currentTime);
    const videoUrl = getVideoUrl();

    // Capture the buffer NOW before any async work
    const bufferSnapshot = captionBuffer;

    // 1. Instant Cache Check (Memory + IndexedDB)
    checkCacheAndShow(bufferSnapshot, videoUrl, currentTime, timeStr).then(found => {
      if (found) {
        // Translation is on screen! Cancel API timer.
        if (stabilityTimer) { clearTimeout(stabilityTimer); stabilityTimer = null; }
      } else {
        // 2. Schedule API Translation — use the LATEST buffer, not the snapshot,
        //    so we translate the most current text when the timer fires.
        const latestTime = getCurrentVideoTime();
        scheduleStabilityTranslation(captionBuffer, videoUrl, latestTime, formatTime(latestTime));
      }
    });
  });

  captionObserver.observe(player, { childList: true, subtree: true, characterData: true });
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

function scheduleStabilityTranslation(text, videoUrl, currentTime, timeStr) {
  if (stabilityTimer) clearTimeout(stabilityTimer);

  const endsWithPunctuation = /[.!?]["']?\s*$/.test(text);
  const delay = endsWithPunctuation ? STABILITY_PUNCTUATION_MS : STABILITY_DELAY_MS;

  stabilityTimer = setTimeout(() => {
    stabilityTimer = null;

    // Re-read the latest buffer — it may have grown since this timer was set
    const latestText = captionBuffer || text;
    const latestTime = getCurrentVideoTime();

    // Skip if we already successfully translated exactly this text
    if (latestText === lastTranslatedText) return;

    enqueueTranslation(latestText, videoUrl, latestTime, formatTime(latestTime));
  }, delay);
}
/**
 * TMT Content Script — Initialization & Event Listeners
 *
 * Entry point. Wires up the observer, loads settings, and listens for page 
 * navigations (SPF/AJAX).
 */

console.log("[TMT] content script loaded");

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
    resetTranslationThrottleState();
    setTimeout(() => {
      const player = document.querySelector("#movie_player");
      if (player) attachCaptionObserver(player);
    }, 1500);
  });
}

function resetTranslationThrottleState() {
  if (stabilityTimer) clearTimeout(stabilityTimer);
  if (translationQueueTimer) clearTimeout(translationQueueTimer);
  stabilityTimer = null;
  translationQueueTimer = null;
  pendingTranslation = null;
  translationInFlight = false;
  translationRequestCounter = 0;
  latestQueuedRequestId = 0;
  lastRequestFiredAt = 0;
  rateLimitBackoffUntil = 0;
  rateLimitBackoffDelay = 3000;
  lastTranslatedText = "";
}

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
    lastTranslatedText = "";
    captionBuffer = "";
    resetTranslationThrottleState();
  }
});
