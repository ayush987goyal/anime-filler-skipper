# Privacy Policy — Anime Filler Skipper

**Last updated:** December 31, 2026

Anime Filler Skipper is an open-source, privacy-first browser extension and userscript. **We do not collect, transmit, sell, or share any personal data, watch history, credentials, or analytics.**

## What Data Is Stored Locally

All state stays strictly inside your browser on your own device:

- **Extension settings (`chrome.storage.local` / `browser.storage.local`):** Global enable/disable toggle, per-show auto-skip toggles, watch mode preference (pure filler vs. anime canon), badge visibility, manual show slug overrides, and a 7-day local cache of static filler episode lists.
- **Session overrides (`sessionStorage` on `crunchyroll.com`):** Episodes you explicitly chose to watch via the **"Watch anyway"** button and transient toast/skip-chain state. These are scoped to your current Crunchyroll tab and cleared automatically when you close the tab.

## Network Requests Made by the Extension

1. **Static Filler Lists (`https://cdn.jsdelivr.net/gh/ayush987goyal/anime-filler-skipper@main/*`):**
   - The extension fetches public, read-only JSON files containing anime episode canon/filler classifications (cached locally for 7 days).
   - No cookies, user identifiers, or browsing history are sent with these requests.
2. **Same-Origin Crunchyroll Metadata (`https://www.crunchyroll.com/content/v2/cms/*`):**
   - When you watch an episode on Crunchyroll, the extension passively reads episode/season metadata already loaded by Crunchyroll (and queries Crunchyroll's own same-origin CMS endpoint using your existing in-page session) solely to resolve absolute episode numbers and jump directly past filler blocks in one hop.
   - This metadata never leaves your browser.

## Remote Code

Anime Filler Skipper **never** downloads or executes remote JavaScript. All executable code is packaged directly inside the extension bundle reviewed by the browser store.

## Contact

If you have questions about privacy or security, please open an issue at:
https://github.com/ayush987goyal/anime-filler-skipper/issues
