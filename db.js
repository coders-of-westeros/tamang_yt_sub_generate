/**
 * TMT Caption Database — IndexedDB wrapper
 * Stores every translated caption with video URL, timestamp, and text.
 * Exposes search helpers for popup-side retrieval in extension module context.
 */

const DB_NAME = "tmt_captions";
const DB_VERSION = 3;
const STORE = "captions";

let _db = null;

/**
 * Open (or create) the IndexedDB database.
 * @returns {Promise<IDBDatabase>}
 */
export function openDB() {
    if (_db) return Promise.resolve(_db);

    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);

        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            const oldVersion = e.oldVersion;

            let store;
            if (!db.objectStoreNames.contains(STORE)) {
                // id is auto-incremented; we also index on videoUrl for quick per-video queries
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
                store.createIndex(
                    "videoUrl_seconds_langs",
                    ["videoUrl", "seconds", "srcLang", "tgtLang"],
                    { unique: true }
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

/**
 * Add a single caption entry to IndexedDB.
 * Skips duplicate (same videoUrl + seconds + originalText) to avoid double-writes.
 *
 * @param {Object} entry
 * @param {string} entry.videoUrl
 * @param {string} entry.originalText   — English caption
 * @param {string} entry.translatedText — Nepali/Tamang caption
 * @param {string} entry.timeLabel      — HH:MM:SS string (for display)
 * @param {number} entry.seconds        — Numeric seconds (for deep-link)
 */
export async function addCaption(entry) {
    const db = await openDB();

    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);

        const putReq = store.add({
            videoUrl: entry.videoUrl,
            videoTitle: entry.videoTitle || null,
            originalText: entry.originalText,
            translatedText: entry.translatedText,
            timeLabel: entry.timeLabel,
            seconds: entry.seconds,
            srcLang: entry.srcLang,
            tgtLang: entry.tgtLang,
            savedAt: Date.now(),
        });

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
 * Retrieve ALL caption records.
 * Used as the source for popup-side search/retrieval.
 * @returns {Promise<Array>}
 */
export async function getAllCaptions() {
    const db = await openDB();

    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readonly");
        const store = tx.objectStore(STORE);
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = (e) => reject(e.target.error);
    });
}

/**
 * Get all captions for a specific video URL.
 * @param {string} videoUrl
 * @returns {Promise<Array>}
 */
export async function getCaptionsByVideo(videoUrl) {
    const db = await openDB();

    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readonly");
        const store = tx.objectStore(STORE);
        const idx = store.index("videoUrl");
        const req = idx.getAll(videoUrl);
        req.onsuccess = () => resolve(req.result);
        req.onerror = (e) => reject(e.target.error);
    });
}

const STOP_WORDS = new Set(["a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "if", "in", "into", "is", "it", "no", "not", "of", "on", "or", "such", "that", "the", "their", "then", "there", "these", "they", "this", "to", "was", "will", "with"]);

function tokenize(text) {
    return text.toLowerCase()
        .replace(/[^\w\s\u0900-\u097F]/g, "") // support English and Devanagari
        .split(/\s+/)
        .filter(w => w.length > 1 && !STOP_WORDS.has(w));
}

function getWordSimilarity(w1, w2) {
    if (w1 === w2) return 1.0;
    if (w1.length < 2 || w2.length < 2) return 0.0;

    const bg1 = [];
    for (let i = 0; i < w1.length - 1; i++) bg1.push(w1.slice(i, i + 2));
    const bg2 = [];
    for (let i = 0; i < w2.length - 1; i++) bg2.push(w2.slice(i, i + 2));

    bg1.sort();
    bg2.sort();

    let intersection = 0;
    let i = 0, j = 0;
    while (i < bg1.length && j < bg2.length) {
        if (bg1[i] === bg2[j]) { intersection++; i++; j++; }
        else if (bg1[i] < bg2[j]) i++;
        else j++;
    }
    return (2.0 * intersection) / (bg1.length + bg2.length);
}

/**
 * Advanced full-text search with fuzzy matching and scoring.
 */
export async function searchCaptions(query) {
    const allCaptions = await getAllCaptions();
    const queryWords = tokenize(query);
    if (!queryWords.length) return [];

    const scoredCaptions = [];

    for (const caption of allCaptions) {
        const captionText = `${caption.originalText} ${caption.translatedText}`;
        const captionWords = tokenize(captionText);
        const titleWords = tokenize(caption.videoTitle || "");

        if (!captionWords.length && !titleWords.length) continue;

        // ── Caption-level score (drives individual caption ranking) ──────────
        let captionScore = 0;
        let matchedTermsCount = 0;

        for (const qWord of queryWords) {
            let maxCapSim = 0;
            for (const cWord of captionWords) {
                const sim = getWordSimilarity(qWord, cWord);
                if (sim > maxCapSim) maxCapSim = sim;
            }
            if (maxCapSim > 0.65) {
                matchedTermsCount++;
                captionScore += maxCapSim === 1.0 ? 2.0 : maxCapSim;
            }
        }

        // Multi-term phrase bonus (caption only)
        if (matchedTermsCount > 1) {
            captionScore *= (1 + (matchedTermsCount * 0.25));
        }

        // ── Title-level score (stored as metadata, applied at video level) ───
        // This does NOT inflate individual caption scores.
        // groupByVideo uses it once to boost the whole video's rank.
        let titleScore = 0;
        for (const qWord of queryWords) {
            let maxTitleSim = 0;
            for (const tWord of titleWords) {
                const sim = getWordSimilarity(qWord, tWord);
                if (sim > maxTitleSim) maxTitleSim = sim;
            }
            if (maxTitleSim > 0.65) {
                titleScore += maxTitleSim === 1.0 ? 2.0 : maxTitleSim;
            }
        }

        // Only include captions that have either a caption match OR a title match
        if (captionScore > 0 || titleScore > 0) {
            scoredCaptions.push({ ...caption, score: captionScore, captionScore, titleScore });
        }
    }

    return scoredCaptions.sort((a, b) => b.score - a.score);
}

/**
 * Group scored caption records by video URL and rank them.
 */
export function groupByVideo(scoredCaptions, topNVideos = 3, topNCaptions = 5) {
    const videoMap = new Map();

    for (const cap of scoredCaptions) {
        if (!videoMap.has(cap.videoUrl)) {
            const storedTitle = cap.videoTitle;
            const videoIdMatch = cap.videoUrl.match(/v=([^&]+)/);
            const videoTitle = storedTitle
                || (videoIdMatch ? `YouTube Video (${videoIdMatch[1]})` : cap.videoUrl);

            // Compute title score once per video (use the first caption's titleScore
            // since all captions from the same video have the same titleScore)
            videoMap.set(cap.videoUrl, {
                videoUrl: cap.videoUrl,
                videoTitle,
                titleScore: cap.titleScore || 0,
                totalScore: 0,
                captions: []
            });
        }

        videoMap.get(cap.videoUrl).captions.push(cap);
    }

    const grouped = Array.from(videoMap.values());

    for (const group of grouped) {
        // Rank captions within the video by their own caption-only score
        group.captions.sort((a, b) => b.captionScore - a.captionScore);
        group.topCaptions = group.captions.slice(0, topNCaptions);

        // Video total = sum of top caption scores + title bonus (applied once, not per caption)
        const captionTotal = group.topCaptions.reduce((sum, c) => sum + c.captionScore, 0);
        const titleBonus = group.titleScore * 1.5; // title match lifts the whole video
        group.totalScore = captionTotal + titleBonus;
    }

    grouped.sort((a, b) => b.totalScore - a.totalScore);
    return grouped.slice(0, topNVideos);
}

/**
 * Return stats: total caption count and unique video count.
 * @returns {Promise<{captionCount: number, videoCount: number}>}
 */
export async function getStats() {
    const all = await getAllCaptions();
    const videos = new Set(all.map((r) => r.videoUrl));
    return { captionCount: all.length, videoCount: videos.size };
}