/**
 * TMT Caption Database — IndexedDB wrapper
 * Stores every translated caption with video URL, timestamp, and text.
 * Exposes search helpers for popup-side retrieval in extension module context.
 */

const DB_NAME = "tmt_captions";
const DB_VERSION = 1;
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

            if (!db.objectStoreNames.contains(STORE)) {
                // id is auto-incremented; we also index on videoUrl for quick per-video queries
                const store = db.createObjectStore(STORE, {
                    keyPath: "id",
                    autoIncrement: true,
                });
                store.createIndex("videoUrl", "videoUrl", { unique: false });
                store.createIndex("videoUrl_seconds", ["videoUrl", "seconds"], { unique: true });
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

        // Check for an existing record with the same videoUrl + seconds
        const idx = store.index("videoUrl_seconds");
        const getReq = idx.getKey([entry.videoUrl, entry.seconds]);

        getReq.onsuccess = () => {
            if (getReq.result !== undefined) {
                // Already stored — skip
                resolve(null);
                return;
            }
            const putReq = store.add({
                videoUrl: entry.videoUrl,
                originalText: entry.originalText,
                translatedText: entry.translatedText,
                timeLabel: entry.timeLabel,
                seconds: entry.seconds,
                savedAt: Date.now(),
            });
            putReq.onsuccess = () => resolve(putReq.result);
            putReq.onerror = (e) => reject(e.target.error);
        };

        getReq.onerror = (e) => reject(e.target.error);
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

/**
 * Simple full-text search without FlexSearch (fallback).
 * Searches both originalText and translatedText fields.
 * Returns records scored by keyword match count, sorted descending.
 *
 * @param {string} query
 * @param {number} [limit=50]
 * @returns {Promise<Array>} — scored caption records
 */
export async function searchCaptions(query, limit = 50) {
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
                // Count occurrences for a richer score
                let pos = 0;
                while ((pos = haystack.indexOf(term, pos)) !== -1) {
                    score++;
                    pos += term.length;
                }
            }
            return { ...rec, score };
        })
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

    return scored;
}

/**
 * Group scored caption records by video URL.
 * Returns the top `topN` videos ranked by their aggregate score.
 *
 * @param {Array}  scoredRecords — output of searchCaptions()
 * @param {number} topN
 * @returns {Array<{videoUrl, totalScore, bestMatch, allMatches}>}
 */
export function groupByVideo(scoredRecords, topN = 3) {
    const map = new Map(); // videoUrl -> { totalScore, bestMatch, allMatches }

    for (const rec of scoredRecords) {
        if (!map.has(rec.videoUrl)) {
            map.set(rec.videoUrl, {
                videoUrl: rec.videoUrl,
                totalScore: 0,
                bestMatch: rec,   // highest individual score for this video
                allMatches: [],
            });
        }
        const entry = map.get(rec.videoUrl);
        entry.totalScore += rec.score;
        entry.allMatches.push(rec);
        if (rec.score > entry.bestMatch.score) {
            entry.bestMatch = rec;
        }
    }

    return Array.from(map.values())
        .sort((a, b) => b.totalScore - a.totalScore)
        .slice(0, topN);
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