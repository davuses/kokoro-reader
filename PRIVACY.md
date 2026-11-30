# Privacy Policy — Kokoro Reader

**Last updated:** December 1, 2026

Kokoro Reader is designed to run **100% locally on your device**.

## Data Collection
- **No personal data collected:** Kokoro Reader does not collect, store, transmit, sell, or share any personal information, browsing history, or web page content.
- **No analytics or telemetry:** The extension contains no tracking scripts, advertising SDKs, or usage telemetry.

## How Page Text Is Processed
- When you click **Read this page**, **Pick element**, or **Read selection**, text from the active tab is extracted and synthesized into speech **entirely inside your browser** using local WebGPU or WebAssembly inference.
- No page text or generated audio ever leaves your computer.

## Network Requests
- The only external network request made by the extension is downloading the open-source Kokoro-82M ONNX model weights from `https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX` on first use.
- Once downloaded, the model weights are stored locally in your browser's Cache Storage and run offline.

## Local Storage
- Your extension preferences (selected voice, playback speed, device preference, and per-page reading position resume markers) are saved locally using `chrome.storage.local` and never synced to external servers.

## Contact
For privacy questions or issues, please open an issue on the project's GitHub repository.
