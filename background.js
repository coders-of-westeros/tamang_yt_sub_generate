/**
 * TMT Subtitle Translator - Background Service Worker
 * - Handles default settings on install
 * - Proxies TMT API calls (avoids CORS in content scripts)
 * - Persists caption entries to IndexedDB via db.js
 */

// ─── Import DB helpers ────────────────────────────────────────────────────────
// Service workers support ES module imports when manifest uses "type":"module"
// in the background declaration, or we inline the DB logic here for MV3 compat.
// We inline a minimal version to keep a single background file without bundling.

const DB_NAME = "tmt_captions";
const DB_VERSION = 1;
const STORE = "captions";

let _db = null;

function openDB() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, {
          keyPath: "id",
          autoIncrement: true,
        });
        store.createIndex("videoUrl", "videoUrl", { unique: false });
        // Compound index for dedup check
        store.createIndex("videoUrl_seconds", ["videoUrl", "seconds"], {
          unique: true,
        });
      }
    };
    req.onsuccess = (e) => { _db = e.target.result; resolve(_db); };
    req.onerror = (e) => reject(e.target.error);
  });
}

async function addCaption(entry) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const idx = store.index("videoUrl_seconds");
    const getReq = idx.getKey([entry.videoUrl, entry.seconds]);

    const putReq = store.add(entry);
    putReq.onerror = (e) => {
      if (e.target.error.name === "ConstraintError") {
        e.preventDefault(); // Ignore duplicates
        resolve(null);
      } else {
        reject(e.target.error);
      }
    };
  });
}

async function getAllCaptions() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

async function searchCaptions(query) {
  const all = await getAllCaptions();
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
  if (!terms.length) return [];

  const scored = all
    .map((rec) => {
      const haystack = `${rec.originalText} ${rec.translatedText}`.toLowerCase();
      let score = 0;
      for (const term of terms) {
        let pos = 0;
        while ((pos = haystack.indexOf(term, pos)) !== -1) { score++; pos += term.length; }
      }
      return { ...rec, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored;
}

function groupByVideo(scoredRecords, topN = 3) {
  const map = new Map();
  for (const rec of scoredRecords) {
    if (!map.has(rec.videoUrl)) {
      map.set(rec.videoUrl, { videoUrl: rec.videoUrl, totalScore: 0, bestMatch: rec, allMatches: [] });
    }
    const entry = map.get(rec.videoUrl);
    entry.totalScore += rec.score;
    entry.allMatches.push(rec);
    if (rec.score > entry.bestMatch.score) entry.bestMatch = rec;
  }
  return Array.from(map.values())
    .sort((a, b) => b.totalScore - a.totalScore)
    .slice(0, topN);
}

// async function getStats() {
//   const db = await openDB();
//   const tx = db.transaction(STORE, "readonly");
//   const store = tx.objectStore(STORE);

//   const countReq = store.count();
//   return { videoCount: videos.size };
// }

// ─── Constants ────────────────────────────────────────────────────────────────
const TMT_API_URL = "https://tmt.ilprl.ku.edu.np/lang-translate";
const TMT_API_KEY = env.TMT_API_KEY; // Injected at build time from .env

// ─── Install hook ─────────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.set({ isEnabled: true, srcLang: "en", tgtLang: "ne" });
  console.log("[TMT] Extension installed with default settings.");
});

// ─── Message router ───────────────────────────────────────────────────────────
// BUG FIX: Merged into a SINGLE onMessage listener. Having two listeners for
// the same extension can cause the second one to silently swallow messages or
// return false when the first listener matched and did not call sendResponse.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {

  // ── TRANSLATE ──────────────────────────────────────────────────────────────
  if (msg.type === "TRANSLATE") {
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
      body: JSON.stringify({ text, src_lang: msg.srcLang, tgt_lang: msg.tgtLang }),
    })
      .then(async (res) => {
        const contentType = res.headers.get("content-type") || "";
        const retryAfterHeader = res.headers.get("retry-after");
        const retryAfterMs = retryAfterHeader && !Number.isNaN(Number(retryAfterHeader))
          ? Number(retryAfterHeader) * 1000
          : null;

        if (!contentType.includes("application/json")) {
          const body = await res.text();
          console.warn("[TMT BG] Non-JSON response:", res.status, body.slice(0, 150));
          return {
            message_type: "FAIL",
            message: `Server error (HTTP ${res.status})`,
            httpStatus: res.status,
            retryAfterMs,
          };
        }
        const data = await res.json();
        return {
          ...data,
          httpStatus: res.status,
          retryAfterMs,
        };
      })
      .then((data) => sendResponse(data))
      .catch((err) => {
        console.error("[TMT BG] Fetch error:", err);
        sendResponse({ message_type: "FAIL", message: err.message });
      });

    return true; // keep channel open
  }

  // ── ADD_TO_DB ──────────────────────────────────────────────────────────────
  if (msg.type === "ADD_TO_DB") {
    const { videoUrl, originalText, translatedText, timeLabel, seconds } = msg.payload;
    addCaption({ videoUrl, originalText, translatedText, timeLabel, seconds })
      .then((id) => {
        if (id !== null) console.log("[TMT BG] Saved caption id:", id, "@", timeLabel);
        sendResponse({ message_type: "SUCCESS" });
      })
      .catch((err) => {
        console.error("[TMT BG] DB write error:", err);
        sendResponse({ message_type: "FAIL", message: err.message });
      });
    return true;
  }

  // ── SEARCH ─────────────────────────────────────────────────────────────────
  if (msg.type === "SEARCH") {
    const query = (msg.query || "").trim();
    if (!query) {
      sendResponse({ results: [] });
      return true;
    }
    searchCaptions(query)
      .then((scored) => {
        const grouped = groupByVideo(scored, 3);
        sendResponse({ results: grouped });
      })
      .catch((err) => {
        console.error("[TMT BG] Search error:", err);
        sendResponse({ results: [], error: err.message });
      });
    return true;
  }

  // ── GET_STATS ──────────────────────────────────────────────────────────────
  if (msg.type === "GET_STATS") {
    getStats()
      .then((stats) => sendResponse(stats))
      .catch(() => sendResponse({ captionCount: 0, videoCount: 0 }));
    return true;
  }

  return false;
});