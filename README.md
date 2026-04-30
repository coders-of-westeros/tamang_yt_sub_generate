# TMT Subtitle Translator — Chrome Extension

Translates YouTube subtitles in real-time between **English**, **Nepali**, and **Tamang** using the Google TMT API, and overlays the translated text directly on the video.

---

## 📁 File Structure

```
tmt-subtitle-extension/
├── manifest.json       Chrome Extension manifest (v3)
├── background.js       Service worker — sets default settings on install, DB routing, Gemini API calls
├── content.js          Core logic: captures captions, handles bucket queuing, calls API, overlays text
├── content.css         Styling for the subtitle overlay
├── db.js               IndexedDB wrapper, Advanced Fuzzy Search algorithm, grouping logic
├── popup.html          Extension popup UI
├── popup.js            Popup interaction logic and UI rendering
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

---

## 🚀 How to Install (Developer Mode)

1. Open Chrome and go to `chrome://extensions/`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked**
4. Select the `tmt-subtitle-extension/` folder
5. The TMT icon will appear in your Chrome toolbar

---

## 🎬 How to Use

1. Open any YouTube video that has **auto-generated captions** enabled.
2. Click the TMT extension icon in your toolbar.
3. Choose:
   - **Source language** — the language the video is spoken in
   - **Target language** — the language you want the translation in
4. Click **Apply Settings**.
5. The translated subtitle will appear as a dark overlay above YouTube's own caption bar.
6. **Search & AI Re-ranking**: In the popup, you can search all previously translated captions. Enter a Gemini API key to semantically re-rank search results using AI.

---

## ⚙️ Core Architecture & Recent Enhancements

### 1. Translation Flow & Bucket System (429 Error Handling)
YouTube fires rapid DOM updates as subtitles stream in. To prevent spamming the external translation API and triggering `HTTP 429 Too Many Requests`, we implemented a **Bucket System (Queue + Exponential Backoff)**:
- **Debounce & Queue**: Captions are debounced (300ms) and queued.
- **Backoff**: If the API responds with a `429` status, the extension parses the `retry-after` header (or falls back to an exponential backoff strategy).
- **Bucket Draining**: Further translations are held in the "bucket" and paused until the `rateLimitBackoffUntil` timestamp passes. Once the timer expires, the queue automatically drains, preventing permanent blocking while honoring API limits.

### 2. IndexedDB Persistent Caching
To save API calls and reduce latency, translations are cached permanently:
- **Schema**: Uses `IndexedDB` with a compound index on `[videoUrl, seconds, srcLang, tgtLang]`.
- **Timestamp Normalization**: YouTube's `currentTime` is a floating-point number that slightly varies on replays. We `Math.round(currentTime)` the timestamp when storing and retrieving. This ensures a 100% cache hit rate when re-watching a translated video segment.
- Before a network call is ever made, `content.js` asks `background.js` to perform an IndexedDB cache lookup.

### 3. Advanced Fuzzy Search Algorithm
The extension provides a powerful local search engine to find saved captions:
- **Dice's Coefficient**: Instead of rigid substring matches, we use an n-gram (bigram) string similarity algorithm. This inherently handles typos (e.g., searching "Erlang" will match "Erling").
- **Title Context Multiplier**: The video's `og:title` (or fallback title) is captured and stored with every caption. If a search query matches the video title, the video receives a `1.5x` score multiplier, correctly prioritizing contextually relevant videos.
- **Scoring Isolation**: Title scores lift the video's overall rank globally but do not artificially inflate individual caption scores, ensuring clean and accurate local rankings.

### 4. RAG-Style AI Semantic Re-ranking (Gemini)
Local fuzzy search is fast but relies on n-grams. For true semantic understanding (e.g., matching "deciding the winner" with "scored the final goal"), the extension supports AI Re-ranking:
1. **Retrieval Pass**: `db.js` quickly pulls the top 20 candidate captions locally.
2. **Re-ranking Pass**: The candidate list is forwarded to the Gemini 2.0 Flash API (if an API key is provided).
3. **Reasoning**: Gemini returns the top 2 exact matches along with a JSON-formatted reasoning explanation, which is displayed directly in the UI with a deep-link to the exact timestamp.

---

## 🐛 Troubleshooting

| Issue | Fix |
|-------|-----|
| No overlay appears | Make sure CC captions are turned on in the YouTube video |
| Overlay text is cut off | Reload the page; player dimensions may not have loaded yet |
| HTTP 429 API Error | The API rate limit was hit. The bucket system will automatically retry. |
| AI Search returns 429 | Gemini free tier is heavily restricted in some regions. Use a VPN. |
| Search hits are empty | Ensure you have actually watched videos with the extension active to build the cache |
