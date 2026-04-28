# TMT Subtitle Translator — Chrome Extension

Translates YouTube subtitles in real-time between **English**, **Nepali**, and **Tamang**
using the Google TMT API, and overlays the translated text directly on the video.

---

## 📁 File Structure

```
tmt-subtitle-extension/
├── manifest.json       Chrome Extension manifest (v3)
├── background.js       Service worker — sets default settings on install
├── content.js          Core logic: captures captions, calls API, overlays text
├── content.css         Styling for the subtitle overlay
├── popup.html          Extension popup UI
├── popup.js            Popup interaction logic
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

1. Open any YouTube video that has **auto-generated captions** enabled
   - On the video, click **CC** (closed captions) to turn on auto-captions if not already on
2. Click the TMT extension icon in your toolbar
3. Choose:
   - **Source language** — the language the video is spoken in
   - **Target language** — the language you want the translation in
4. Click **Apply Settings**
5. The translated subtitle will appear as a dark overlay above YouTube's own caption bar

---

## ⚙️ How It Works

### The Core Challenge
YouTube doesn't expose subtitle files for most videos — captions are auto-generated and
rendered directly in the DOM as `<span class="ytp-caption-segment">` elements.

### The Solution: MutationObserver
```
YouTube Player DOM
      │
      ▼
MutationObserver  ◄─── watches .ytp-caption-segment for text changes
      │
      ▼  (debounced 300ms, deduped, cached)
TMT Translation API
      │
      ▼
Custom Overlay DIV  ◄─── positioned over the video via fixed CSS
```

1. **Capture**: A `MutationObserver` watches the player DOM for changes to caption segments
2. **Debounce**: Waits 300 ms for the caption to settle (YouTube sometimes fires rapid DOM updates)
3. **Cache**: Already-translated phrases are served instantly from an in-memory Map
4. **Translate**: Sends the text to `https://tmt.ilprl.ku.edu.np/lang-translate`
5. **Overlay**: Injects a `<div id="tmt-subtitle-overlay">` fixed above the native captions

### Supported Languages
| Language | API Code |
|----------|----------|
| English  | `en`     |
| Nepali   | `ne`     |
| Tamang   | `tmg`    |

---

## ⚠️ Notes

- **Auto-captions must be ON** in the YouTube video (click the CC button)
- The extension works on any video where YouTube provides auto-generated captions
- Rate-limited — a 300 ms debounce and in-memory cache prevent flooding the API
- For security, move the API key to an environment variable before publishing publicly

---

## 🐛 Troubleshooting

| Issue | Fix |
|-------|-----|
| No overlay appears | Make sure CC captions are turned on in the YouTube video |
| Overlay text is cut off | Reload the page; player dimensions may not have loaded yet |
| Translation is slow | The first translation of a phrase hits the API; subsequent uses come from cache |
| Extension not loading | Ensure all files are in the same folder and reload on `chrome://extensions` |
