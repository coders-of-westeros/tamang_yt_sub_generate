/**
 * TMT Subtitle Translator - Content Script
 * Captures YouTube auto-captions via MutationObserver,
 * translates them using the TMT API, and overlays the result.
 */
// Diagnostic: confirm content script loaded
console.log("[TMT] content script loaded");

// ─── Configuration ────────────────────────────────────────────────────────────
const TMT_API_URL = "https://tmt.ilprl.ku.edu.np/lang-translate";
const TMT_API_KEY = "team_83d04ec49acc0584";

// ─── State ────────────────────────────────────────────────────────────────────
let isEnabled = true;
let srcLang = "en";       // Source language of YouTube video
let tgtLang = "ne";       // Target translation language
let lastCaptionText = ""; // Prevent re-translating the same text
let translationCache = new Map(); // Cache: originalText -> translatedText
let debounceTimer = null;
let overlayEl = null;
let captionObserver = null;
let playerObserver = null;

// ─── Load settings from storage ───────────────────────────────────────────────
chrome.storage.sync.get(["isEnabled", "srcLang", "tgtLang"], (data) => {
  if (data.isEnabled !== undefined) isEnabled = data.isEnabled;
  if (data.srcLang) srcLang = data.srcLang;
  if (data.tgtLang) tgtLang = data.tgtLang;
  init();
});

// Listen for settings changes from popup
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "SETTINGS_UPDATED") {
    isEnabled = msg.isEnabled;
    srcLang = msg.srcLang;
    tgtLang = msg.tgtLang;

    if (!isEnabled) {
      hideOverlay();
    }
    // Clear cache when languages change
    translationCache.clear();
    lastCaptionText = "";
  }
});

// ─── Initialisation ───────────────────────────────────────────────────────────
function init() {
  createOverlay();
  waitForPlayer();
}

/**
 * YouTube is a SPA — the player may not exist yet.
 * Poll until we find #movie_player, then attach the caption observer.
 */
function waitForPlayer() {
  const player = document.querySelector("#movie_player");
  if (player) {
    attachCaptionObserver(player);
  } else {
    setTimeout(waitForPlayer, 1000);
  }

  // Also handle navigation between videos (YouTube SPA)
  observeUrlChanges();
}

/**
 * Watch for YouTube's SPA navigation (yt-navigate-finish event).
 * Re-attach when the user navigates to a new video.
 */
function observeUrlChanges() {
  document.addEventListener("yt-navigate-finish", () => {
    translationCache.clear();
    lastCaptionText = "";
    hideOverlay();

    // Small delay to let the new player render
    setTimeout(() => {
      const player = document.querySelector("#movie_player");
      if (player) attachCaptionObserver(player);
    }, 1500);
  });
}

// ─── Caption Observer ─────────────────────────────────────────────────────────
/**
 * Attach a MutationObserver to the caption container inside the player.
 * YouTube renders captions inside .caption-window > .ytp-caption-segment
 */
function attachCaptionObserver(player) {
  if (captionObserver) captionObserver.disconnect();

  captionObserver = new MutationObserver(() => {
    const captionText = getCurrentCaptionText(player);
    if (captionText && captionText !== lastCaptionText) {
      lastCaptionText = captionText;
      scheduleTranslation(captionText);
    } else if (!captionText) {
      hideOverlay();
    }
  });

  captionObserver.observe(player, {
    childList: true,
    subtree: true,
    characterData: true,
  });
}

/**
 * Collect all visible caption segment text from the player.
 * YouTube splits one subtitle line across multiple .ytp-caption-segment spans.
 */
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
/**
 * Debounce translation by 300 ms — YouTube sometimes fires rapid DOM updates
 * for the same subtitle; we only want to translate the settled text.
 */
function scheduleTranslation(text) {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => translateCaption(text), 300);
}

async function translateCaption(text) {
  if (!isEnabled) return;
  if (srcLang === tgtLang) {
    showOverlay(text);
    return;
  }

  // Serve from cache if available
  const cacheKey = `${srcLang}→${tgtLang}:${text}`;
  if (translationCache.has(cacheKey)) {
    showOverlay(translationCache.get(cacheKey));
    return;
  }

  try {
    // ✅ Route through background service worker to avoid CORS restrictions.
    // Content scripts cannot directly fetch cross-origin URLs from page context.
    const data = await chrome.runtime.sendMessage({
      type: "TRANSLATE",
      text,
      srcLang,
      tgtLang,
    });
    console.log("[TMT] Translation request sent:", { text, srcLang, tgtLang });
    console.log("[TMT] Translation response:", data);

    if (data && data.message_type === "SUCCESS" && data.output) {
      translationCache.set(cacheKey, data.output);
      if (translationCache.size > 200) {
        const firstKey = translationCache.keys().next().value;
        translationCache.delete(firstKey);
      }
      showOverlay(data.output);
    } else {
      console.warn("[TMT] Translation failed:", data?.message);
    }
  } catch (err) {
    console.error("[TMT] Messaging error:", err);
  }
}

// ─── Overlay UI ───────────────────────────────────────────────────────────────
function createOverlay() {
  if (overlayEl) return;

  overlayEl = document.createElement("div");
  overlayEl.id = "tmt-subtitle-overlay";
  overlayEl.style.display = "none";
  document.body.appendChild(overlayEl);

  // Keep overlay positioned over the video player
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

/**
 * Position the overlay at the bottom-center of the video,
 * just above YouTube's own caption line.
 */
function repositionOverlay() {
  const video = document.querySelector("video.html5-main-video");
  if (!video || !overlayEl) return;

  const rect = video.getBoundingClientRect();

  // Cap width at 85% of video width or 860px, whichever is smaller
  const overlayWidth = Math.min(rect.width * 0.85, 860);

  // Center horizontally within the video bounds
  overlayEl.style.width = overlayWidth + "px";
  overlayEl.style.left = (rect.left + (rect.width - overlayWidth) / 2) + "px";
  overlayEl.style.transform = "none"; // override CSS fallback transform

  // Place ~80% down the video height (above YouTube's own captions)
  overlayEl.style.top = (rect.top + rect.height * 0.80) + "px";
}
