# TMT Subtitle Translator — Hackathon Submission

Translates YouTube subtitles in real-time between **English**, **Nepali**, and **Tamang** using the Google TMT API, and overlays the translated text directly on the video. This extension features persistent caching, fuzzy local search, and AI-powered semantic re-ranking using the Groq API.

---

## 📖 User Guide (How to Test the Build)

Follow these steps to install the executable / deployable build on your local machine:

### 1. Installation
1. Download the `.zip` file from the **GitHub Releases** page.
2. Extract the `.zip` file to a folder on your computer.
3. Open Google Chrome and navigate to `chrome://extensions/`.
4. Turn on the **Developer mode** toggle in the top-right corner.
5. Click the **Load unpacked** button in the top-left corner.
6. Select the extracted folder. The TMT extension icon will now appear in your browser toolbar!

### 2. Usage
1. Open any YouTube video that has **auto-generated captions** (CC) enabled.
2. Click the **TMT extension icon** in your toolbar to open the popup.
3. Configure your preferences:
   - **Source language** — the language the video is spoken in.
   - **Target language** — the language you want to translate to.
4. Click **Apply Settings**.
5. The translated subtitles will now appear seamlessly as a dark overlay above YouTube's native caption bar.
6. Paste the API of TMT and Groq.

### 3. Exploring the AI Search Feature
1. Open the extension popup.
2. Enter your **Groq API Key** in the designated input field.
3. Use the search bar to query any word or phrase from a video you have previously translated.
4. Click **Ask AI**. The system will perform a local fuzzy search and then use Groq's `llama-3.3-70b-versatile` model to semantically analyze and re-rank the best exact matches, providing reasoning for its picks.

---

## ⚙️ System Details & Core Architecture

This project is built as a Chrome Extension (Manifest V3) with a highly optimized, modular architecture designed to handle real-time DOM mutations without violating strict API rate limits.

### 1. The "Continuous Sentence Accumulator"
YouTube streams auto-captions word-by-word in a sliding window (e.g., "Jaden oh yes" -> "Jaden oh yes Jayden"). Translating these fragments directly causes disjointed grammar and severe screen flickering.
- **Overlap Detection:** The `MutationObserver` in the Content Script mathematically compares incoming DOM updates against previous text to find overlapping words.
- **Buffer Building:** It extracts only the *new* words and appends them to a continuous sentence buffer, effectively reconstructing complete, logical sentences in real-time.
- **Result:** The translation API receives stable, complete context rather than jumpy fragments, leading to significantly higher translation accuracy.

### 2. Zero-Latency Caching (IndexedDB)
To save API calls and eliminate network latency upon re-watching a video:
- **Instant Memory + DB Lookups:** Before any translation request is queued, the extension synchronously checks an in-memory `Map` and the local `IndexedDB`.
- **Zero-Lag UI:** If a translation exists in the cache, the overlay updates instantly, completely bypassing the rate-limiter and API queues.
- **Schema:** Uses a compound index `[videoUrl, seconds, srcLang, tgtLang]`. We apply `Math.round()` to YouTube's floating-point timestamps to guarantee a 100% cache hit rate.

### 3. API Queue & Rate Limiter (429 Protection)
The external TMT Translation API has strict rate limits. To protect the server and prevent `HTTP 429 Too Many Requests` errors:
- **3-Second Wall-Clock Guard:** The extension enforces a hard 3000ms minimum interval between API calls. As the user speaks, their sentence is accumulated locally. Once the 3-second window opens, the *entire* accumulated sentence is sent at once.
- **Exponential Backoff + Jitter:** If the server does return a 429, the extension implements exponential backoff with a ±20% jitter to prevent thundering-herd retries.
- **Service Worker Proxy:** All API requests are routed through `background.js` to avoid Cross-Origin Resource Sharing (CORS) blocks in the DOM.

### 4. Advanced Fuzzy Search & Groq AI Re-ranking
The extension provides a powerful search engine to retrieve saved captions:
- **Dice's Coefficient:** Local search utilizes an n-gram (bigram) string similarity algorithm. This inherently handles typos (e.g., searching "Erlang" will match "Erling").
- **Title Context Multiplier:** The video's `og:title` is stored with every caption. If a search query matches the video title, the video receives a `1.5x` score multiplier to prioritize context.
- **Semantic Re-ranking (RAG):** Local fuzzy search is fast but lacks true semantic understanding. The extension forwards the top 20 candidate captions to the **Groq API** (`llama-3.3-70b-versatile`). The LLM analyzes the user's intent and returns the top 2 most relevant timestamped captions, complete with JSON-formatted reasoning.

---

## 📁 File Structure

```
tmt-subtitle-extension/
├── manifest.json       Chrome Extension manifest (v3)
├── background.js       Service worker — DB routing, API calls, and Groq integration
├── content.js          Core logic: DOM observer, Sentence Accumulator, and Rate Limiter
├── content.css         Styling for the subtitle overlay
├── db.js               IndexedDB wrapper, Fuzzy Search algorithm, grouping logic
├── popup.html          Extension popup UI
├── popup.js            Popup interaction logic and UI rendering
└── icons/              Extension branding assets
```

---

## 🐛 Troubleshooting

| Issue | Fix |
|-------|-----|
| No overlay appears | Make sure CC captions are turned on in the YouTube video |
| Overlay text is cut off | Reload the page; player dimensions may not have loaded yet |
| HTTP 429 API Error | The API rate limit was hit. The queue system will automatically retry. |
| Search hits are empty | Ensure you have actually watched videos with the extension active to build the cache |
