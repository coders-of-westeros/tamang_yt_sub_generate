/**
 * TMT Subtitle Translator - Background Service Worker
 * Handles default settings on install.
 * Also proxies API calls from content scripts to avoid CORS restrictions.
 */

const TMT_API_URL = "https://tmt.ilprl.ku.edu.np/lang-translate";
const TMT_API_KEY = "team_83d04ec49acc0584";

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.set({
    isEnabled: true,
    srcLang: "en",
    tgtLang: "ne",
  });
  console.log("[TMT] Extension installed with default settings.");
});

/**
 * Listen for TRANSLATE requests from content.js.
 * Background service workers are not subject to CORS restrictions,
 * so the fetch to the TMT API succeeds here even though it would
 * be blocked if made directly from the YouTube page context.
 */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type !== "TRANSLATE") return false;

  // Guard: skip empty or whitespace-only strings — the API returns an
  // HTML error page for these, which causes the "Unexpected token '<'" error.
  const text = (msg.text || "").trim();
  if (!text) {
    sendResponse({ message_type: "FAIL", message: "Empty text" });
    return true;
  }

  fetch(TMT_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TMT_API_KEY}`,
    },
    body: JSON.stringify({
      text: text,
      src_lang: msg.srcLang,
      tgt_lang: msg.tgtLang,
    }),
  })
    .then(async (res) => {
      // The API sometimes returns an HTML error page (e.g. 502/504 gateway
      // errors) instead of JSON. Detect this before calling .json() to avoid
      // the "Unexpected token '<'" SyntaxError.
      const contentType = res.headers.get("content-type") || "";
      if (!contentType.includes("application/json")) {
        const body = await res.text();
        console.warn("[TMT Background] Non-JSON response (HTTP", res.status, "):", body.slice(0, 150));
        return { message_type: "FAIL", message: `Server error (HTTP ${res.status})` };
      }
      return res.json();
    })
    .then((data) => sendResponse(data))
    .catch((err) => {
      console.error("[TMT Background] Fetch error:", err);
      sendResponse({ message_type: "FAIL", message: err.message });
    });

  // Return true to keep the message channel open for the async response
  return true;
});
