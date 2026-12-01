# Kokoro Reader

A Chrome extension that reads web pages aloud with the **Kokoro-82M v1.0** neural voice, running **100% locally** on your device via WebGPU or multi-threaded WebAssembly (CPU). The model is downloaded once, cached in your browser, and works completely offline—nothing you read ever leaves your computer.

## Highlights

- **Fast local synthesis:** Direct `onnxruntime-web` (`1.31.1`) engine with code-split pure WASM / WebGPU runtimes, opening sub-clause streaming, and time-budgeted zero-stutter prebuffering (~1s warm start on WebGPU, ~3–4s on CPU/WASM).
- **Natural Misaki pronunciation:** Ships official Misaki US (`183k`) and British (`197k`) lexicons with grouped `E2M`-mapped `espeak-ng` fallback for proper nouns, numbers, and rare words.
- **10 curated English voices + voice blending:**
  - **American Female:** Heart, Bella, Sarah
  - **American Male:** Michael, Fenrir, Puck
  - **British Female:** Emma, Isabella
  - **British Male:** George, Fable
  - Blend any two voices at custom ratios in Settings.
- **Daily-driver reading UX:**
  - Readability-style smart article extraction (skips navs, sidebars, infoboxes, newsletters, related-article grids, and comments), **Pick element** mode, **Read selection**, and **Alt+Click** any paragraph to start reading right there.
  - Real-time **word-by-word + sentence highlighting** (light- and dark-page aware, powered by timestamped Kokoro token durations), clean footnote/citation/URL skipping, respectful auto-scroll with `↑ Back to reading`, and per-URL resume pills.
  - Compact/expanded frosted-glass in-page mini-player with custom speed popover (`0.7×`–`2×`) and OS media-key support (`MediaSession`).
  - On-demand model loading with configurable idle unload to free RAM/VRAM automatically.

## Quickstart

### Build and load unpacked

```bash
git clone https://github.com/davuses/kokoro-reader.git
cd kokoro-reader
npm install
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `dist` folder.

### Package a Chrome Web Store release zip

```bash
npm run pack
```

This runs a clean production build and writes `release/kokoro-reader-v<version>.zip`.

## Keyboard Shortcuts

- `Alt+Shift+R` — Read page / play–pause
- `Alt+Shift+E` — Pick an element on the page (`↑`/`↓` to grow/shrink selection, `Esc` to cancel)
- `Alt+Shift+S` — Read selected text
- `Alt+Shift+X` — Stop reading
- `Alt+Click` — Start reading from any clicked paragraph

## Architecture

- **Background service worker (`src/background.js`)** coordinates tabs, shortcuts, context menus, and the offscreen audio host.
- **Offscreen document + Web Worker (`src/offscreen/`)** runs `KokoroEngine` directly on `onnxruntime-web` (`webgpu` or `wasm`), preloads gzipped Misaki lexicons via native `DecompressionStream`, and schedules gapless Web Audio playback with semantic heading/paragraph pauses.
- **Content script (`src/content/`)** extracts article blocks, maps sentence ranges to the CSS Custom Highlight API, and renders the Shadow DOM floating mini-player.
- **Popup & Options (`src/popup/`, `src/options/`)** share unified light/dark design tokens (`src/shared/tokens.css`) and a bundled offline `Plus Jakarta Sans` variable font.

## Privacy

All text extraction, phonemization, and speech synthesis happen locally in Chrome. The only external request is fetching the open-source Kokoro-82M ONNX weights from Hugging Face on first run. See [PRIVACY.md](PRIVACY.md).

## Credits & Licenses

- Forked from [armand0e/kokoro-reader](https://github.com/armand0e/kokoro-reader)
- Neural TTS weights: [hexgrad/Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) & [onnx-community/Kokoro-82M-v1.0-ONNX](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) (Apache-2.0)
- English G2P lexicons: [hexgrad/misaki](https://github.com/hexgrad/misaki) (Apache-2.0)
- OOV fallback & runtime: `phonemizer` (`espeak-ng` WASM) and `onnxruntime-web` (MIT)
