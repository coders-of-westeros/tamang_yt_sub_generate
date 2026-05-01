/**
 * TMT Subtitle Translator - Content Script
 * Captures YouTube auto-captions via MutationObserver,
 * translates them using the TMT API, and overlays the result.
 */
console.log("[TMT] content script loaded");

// ─── Configuration ────────────────────────────────────────────────────────────
const TMT_API_URL = "https://tmt.ilprl.ku.edu.np/lang-translate";
// const TMT_API_KEY = env.TMT_API_KEY;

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
let translationQueueTimer = null;
let pendingTranslation = null;
let translationInFlight = false;
let translationRequestCounter = 0;
let latestQueuedRequestId = 0;
let rateLimitTokens = 3;
let rateLimitLastRefillAt = Date.now();
let rateLimitBackoffUntil = 0;
let rateLimitBackoffDelay = 2000;

const RATE_LIMIT_MAX_TOKENS = 3;
const RATE_LIMIT_REFILL_MS = 1500;
const RATE_LIMIT_MAX_BACKOFF_MS = 30000;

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
    resetTranslationThrottleState();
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

function getVideoTitle() {
  // Primary: og:title meta tag (most reliable, set early by YouTube)
  const ogTitle = document.querySelector('meta[property="og:title"]');
  if (ogTitle?.content) return ogTitle.content.trim();

  // Fallback 1: the main page <title> element (has " - YouTube" suffix)
  const pageTitle = document.title;
  if (pageTitle) return pageTitle.replace(/ - YouTube$/, "").trim();

  return null;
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

function resetTranslationThrottleState() {
  if (translationQueueTimer) clearTimeout(translationQueueTimer);
  translationQueueTimer = null;
  pendingTranslation = null;
  translationInFlight = false;
  translationRequestCounter = 0;
  latestQueuedRequestId = 0;
  rateLimitTokens = RATE_LIMIT_MAX_TOKENS;
  rateLimitLastRefillAt = Date.now();
  rateLimitBackoffUntil = 0;
  rateLimitBackoffDelay = 2000;
}

function refillRateLimitTokens() {
  const now = Date.now();
  const elapsed = now - rateLimitLastRefillAt;
  if (elapsed < RATE_LIMIT_REFILL_MS) return;

  const tokensToAdd = Math.floor(elapsed / RATE_LIMIT_REFILL_MS);
  if (tokensToAdd <= 0) return;

  rateLimitTokens = Math.min(RATE_LIMIT_MAX_TOKENS, rateLimitTokens + tokensToAdd);
  rateLimitLastRefillAt += tokensToAdd * RATE_LIMIT_REFILL_MS;
}

function getBackoffDelayMs() {
  return Math.max(0, rateLimitBackoffUntil - Date.now());
}

function getTokenWaitMs() {
  refillRateLimitTokens();
  if (rateLimitTokens > 0) return 0;
  const elapsed = Date.now() - rateLimitLastRefillAt;
  return Math.max(0, RATE_LIMIT_REFILL_MS - elapsed);
}

function scheduleQueueDrain(delayMs) {
  const waitMs = Math.max(0, delayMs);
  if (translationQueueTimer) clearTimeout(translationQueueTimer);
  translationQueueTimer = setTimeout(() => {
    translationQueueTimer = null;
    drainTranslationQueue();
  }, waitMs);
}

function enqueueTranslation(text, videoUrl, currentTime, timeStr) {
  const requestId = ++translationRequestCounter;
  latestQueuedRequestId = requestId;
  pendingTranslation = {
    requestId,
    text,
    videoUrl,
    currentTime,
    timeStr,
  };
  drainTranslationQueue();
}

function drainTranslationQueue() {
  if (!isEnabled || translationInFlight || !pendingTranslation) return;

  const backoffDelayMs = getBackoffDelayMs();
  if (backoffDelayMs > 0) {
    scheduleQueueDrain(backoffDelayMs);
    return;
  }

  const tokenWaitMs = getTokenWaitMs();
  if (tokenWaitMs > 0) {
    scheduleQueueDrain(tokenWaitMs);
    return;
  }

  const request = pendingTranslation;
  pendingTranslation = null;
  translationInFlight = true;
  rateLimitTokens = Math.max(0, rateLimitTokens - 1);

  translateCaption(request)
    .finally(() => {
      translationInFlight = false;
      if (pendingTranslation) {
        drainTranslationQueue();
      }
    });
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
    resetTranslationThrottleState();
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

      // ── Immediate Cache Lookup (zero-delay for repeated captions) ──────
      // Check the in-memory cache synchronously before scheduling any API
      // work.  If the translation is already known, show it instantly.
      const cacheKey = `${srcLang}→${tgtLang}:${captionText}`;
      if (translationCache.has(cacheKey)) {
        const cached = translationCache.get(cacheKey);
        console.log("[TMT] Caption (instant cache hit):", { original: captionText, translated: cached });
        showOverlay(cached);
        return; // Skip debounce + API entirely
      }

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

  // ── Adaptive Debouncing (based on token-bucket health) ─────────────────
  // When the bucket is full we can afford to fire quickly (100 ms).
  // When tokens are scarce we wait longer (500 ms) so the caption text
  // has more time to stabilise, avoiding wasted API calls.
  refillRateLimitTokens();
  let debounceDelay;
  if (rateLimitTokens >= RATE_LIMIT_MAX_TOKENS) {
    debounceDelay = 100;  // Bucket full → respond fast
  } else if (rateLimitTokens >= 2) {
    debounceDelay = 200;  // Healthy → moderate wait
  } else if (rateLimitTokens >= 1) {
    debounceDelay = 350;  // Getting low → let text settle
  } else {
    debounceDelay = 500;  // Empty → conserve, wait for full sentence
  }

  debounceTimer = setTimeout(() => {
    const currentTime = getCurrentVideoTime();
    const timeStr = formatTime(currentTime);
    enqueueTranslation(text, videoUrl, currentTime, timeStr);
  }, debounceDelay);
}

async function translateCaption(request) {
  if (!isEnabled) return;
  const { requestId, text, videoUrl, currentTime, timeStr } = request;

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
    // Check IndexedDB cache first
    if (videoUrl) {
      // Round to nearest second — currentTime floats vary slightly between plays
      const secondsKey = Math.round(currentTime);
      const dbCacheRes = await chrome.runtime.sendMessage({
        type: "GET_CACHED_TRANSLATION",
        payload: { videoUrl, seconds: secondsKey, srcLang, tgtLang }
      });

      if (dbCacheRes && dbCacheRes.found) {
        console.log("[TMT] Caption (from DB cache):", { time: timeStr, seconds: secondsKey, original: text, translated: dbCacheRes.translatedText });
        translationCache.set(cacheKey, dbCacheRes.translatedText);
        if (translationCache.size > 200) {
          translationCache.delete(translationCache.keys().next().value);
        }
        showOverlay(dbCacheRes.translatedText);
        return;
      }
    }

    const response = await chrome.runtime.sendMessage({
      type: "TRANSLATE",
      text,
      srcLang,
      tgtLang,
    });

    console.log("[TMT] Translation response:", response);

    if (response?.httpStatus === 429 || /\b429\b/.test(response?.message || "")) {
      const retryAfterMs = Number(response?.retryAfterMs);
      const baseDelay = Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : rateLimitBackoffDelay;

      rateLimitBackoffUntil = Date.now() + baseDelay;
      rateLimitBackoffDelay = Math.min(baseDelay * 2, RATE_LIMIT_MAX_BACKOFF_MS);
      console.warn("[TMT] Translation rate-limited; backing off:", {
        until: new Date(rateLimitBackoffUntil).toISOString(),
        nextDelayMs: rateLimitBackoffDelay,
        videoUrl,
      });

      if (pendingTranslation) {
        drainTranslationQueue();
      }
      return;
    }

    if (requestId < latestQueuedRequestId) {
      console.log("[TMT] Dropping stale translation result:", {
        time: timeStr,
        original: text,
        videoUrl,
      });
      return;
    }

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
            videoTitle: getVideoTitle(),
            originalText: text,
            translatedText,
            timeLabel: timeStr,
            seconds: Math.round(currentTime), // rounded so cache lookups hit reliably
            srcLang,
            tgtLang,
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