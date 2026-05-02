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
const DB_VERSION = 2; // bumped: compound index now includes srcLang + tgtLang
const STORE = "captions";

let _db = null;

function openDB() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      const oldVersion = e.oldVersion;

      // Create store on fresh install
      let store;
      if (!db.objectStoreNames.contains(STORE)) {
        store = db.createObjectStore(STORE, {
          keyPath: "id",
          autoIncrement: true,
        });
        store.createIndex("videoUrl", "videoUrl", { unique: false });
      } else {
        store = e.target.transaction.objectStore(STORE);
      }

      // v2 migration: replace old 2-field index with 4-field language-aware index
      if (oldVersion < 2) {
        if (store.indexNames.contains("videoUrl_seconds")) {
          store.deleteIndex("videoUrl_seconds");
        }
        // Compound index: videoUrl + seconds + srcLang + tgtLang  →  unique translation
        store.createIndex(
          "videoUrl_seconds_langs",
          ["videoUrl", "seconds", "srcLang", "tgtLang"],
          { unique: true },
        );
      }
    };
    req.onsuccess = (e) => {
      _db = e.target.result;
      resolve(_db);
    };
    req.onerror = (e) => reject(e.target.error);
  });
}

async function addCaption(entry) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);

    const putReq = store.add(entry);
    putReq.onsuccess = () => resolve(putReq.result);
    putReq.onerror = (e) => {
      if (e.target.error.name === "ConstraintError") {
        e.preventDefault(); // Ignore duplicates silently
        resolve(null);
      } else {
        reject(e.target.error);
      }
    };
  });
}

/**
 * Look up an existing translation in IndexedDB.
 * Returns the stored record (or null if not found).
 */
async function getCachedTranslation(videoUrl, seconds, srcLang, tgtLang) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const idx = tx.objectStore(STORE).index("videoUrl_seconds_langs");
    const req = idx.get([videoUrl, seconds, srcLang, tgtLang]);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = (e) => reject(e.target.error);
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
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 1);
  if (!terms.length) return [];

  const scored = all
    .map((rec) => {
      const haystack =
        `${rec.originalText} ${rec.translatedText}`.toLowerCase();
      let score = 0;
      for (const term of terms) {
        let pos = 0;
        while ((pos = haystack.indexOf(term, pos)) !== -1) {
          score++;
          pos += term.length;
        }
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
      map.set(rec.videoUrl, {
        videoUrl: rec.videoUrl,
        totalScore: 0,
        bestMatch: rec,
        allMatches: [],
      });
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

    chrome.storage.sync.get(["tmtApiKey"], (data) => {
      const apiKey = data.tmtApiKey;
      if (!apiKey) {
        sendResponse({
          message_type: "FAIL",
          message: "Missing TMT API Key. Please add it in the extension popup.",
        });
        return;
      }

      fetch(TMT_API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          text,
          src_lang: msg.srcLang,
          tgt_lang: msg.tgtLang,
        }),
      })
        .then(async (res) => {
          const contentType = res.headers.get("content-type") || "";
          const retryAfterHeader = res.headers.get("retry-after");
          const retryAfterMs =
            retryAfterHeader && !Number.isNaN(Number(retryAfterHeader))
              ? Number(retryAfterHeader) * 1000
              : null;

          if (!contentType.includes("application/json")) {
            const body = await res.text();
            console.warn(
              "[TMT BG] Non-JSON response:",
              res.status,
              body.slice(0, 150),
            );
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
    });

    return true; // keep channel open
  }

  // ── GET_CACHED_TRANSLATION ─────────────────────────────────────────────────
  if (msg.type === "GET_CACHED_TRANSLATION") {
    const { videoUrl, seconds, srcLang, tgtLang } = msg.payload;
    getCachedTranslation(videoUrl, seconds, srcLang, tgtLang)
      .then((record) => {
        if (record) {
          console.log(
            "[TMT BG] Cache HIT for",
            videoUrl,
            "@",
            seconds,
            `[${srcLang}→${tgtLang}]`,
          );
          sendResponse({ found: true, translatedText: record.translatedText });
        } else {
          sendResponse({ found: false });
        }
      })
      .catch((err) => {
        console.error("[TMT BG] DB cache lookup error:", err);
        sendResponse({ found: false });
      });
    return true;
  }

  // ── ADD_TO_DB ──────────────────────────────────────────────────────────────
  if (msg.type === "ADD_TO_DB") {
    const {
      videoUrl,
      videoTitle,
      originalText,
      translatedText,
      timeLabel,
      seconds,
      srcLang,
      tgtLang,
    } = msg.payload;
    addCaption({
      videoUrl,
      videoTitle,
      originalText,
      translatedText,
      timeLabel,
      seconds,
      srcLang,
      tgtLang,
    })
      .then((id) => {
        if (id !== null)
          console.log("[TMT BG] Saved caption id:", id, "@", timeLabel);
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

  // ── GROQ_RERANK ──────────────────────────────────────────────────────────
  // Uses Groq (OpenAI-compatible) to semantically re-rank search results.
  // Expects: { query, candidates: [{videoUrl, timeLabel, seconds, originalText, translatedText}], groqApiKey }
  if (msg.type === "GROQ_RERANK") {
    const { query, candidates, groqApiKey } = msg;

    if (!groqApiKey) {
      sendResponse({ error: "No Groq API key configured." });
      return true;
    }

    // Build a compact numbered list of candidates for the prompt
    const candidateList = candidates
      .map(
        (c, i) =>
          `[${i}] (${c.timeLabel} | ${c.videoUrl}) EN: "${c.originalText}" → TR: "${c.translatedText}"`,
      )
      .join("\n");

    const systemPrompt = `You are an expert video content search assistant. The user has a library of translated YouTube captions stored locally. They searched for something and the local fuzzy search returned a list of candidate captions. Your job is to pick the 2 captions that BEST match the user's intent.

Rules:
- Return EXACTLY 2 picks (or fewer if the list has fewer than 2 relevant items).
- For each pick, return its index number and a 1-sentence explanation of why it matches.
- Return ONLY valid JSON — no markdown fences, no extra text.

Response schema:
{ "picks": [ { "index": <number>, "reason": "<string>" } ] }`;

    const userPrompt = `User query: "${query}"

Candidate captions:
${candidateList}

Return the 2 best matches as JSON.`;

    const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

    fetch(GROQ_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${groqApiKey}`,
      },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        temperature: 0.1,
        max_tokens: 512,
        response_format: { type: "json_object" },
      }),
    })
      .then(async (res) => {
        if (!res.ok) {
          const errText = await res.text();
          console.error(
            "[TMT BG] Groq API error:",
            res.status,
            errText.slice(0, 300),
          );
          return { error: `Groq API error (HTTP ${res.status})` };
        }
        const data = await res.json();
        const rawText = data?.choices?.[0]?.message?.content || "";
        try {
          const parsed = JSON.parse(rawText);
          // Map indices back to full caption objects
          const results = (parsed.picks || [])
            .filter((p) => p.index >= 0 && p.index < candidates.length)
            .map((p) => ({
              ...candidates[p.index],
              aiReason: p.reason,
            }));
          return { results };
        } catch (parseErr) {
          console.error(
            "[TMT BG] Groq JSON parse error:",
            parseErr,
            rawText.slice(0, 200),
          );
          return { error: "Failed to parse Groq response." };
        }
      })
      .then((result) => sendResponse(result))
      .catch((err) => {
        console.error("[TMT BG] Groq fetch error:", err);
        sendResponse({ error: err.message });
      });

    return true;
  }

  return false;
});
