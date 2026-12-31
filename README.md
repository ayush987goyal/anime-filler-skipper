# Anime Filler Skipper

Automatically skip **pure filler** anime episodes on Crunchyroll in **one hop** (no stepping through 77-episode filler blocks one page load at a time!), while keeping **Manga Canon**, **Mixed Canon/Filler**, and (by default) **Anime Canon** episodes intact.

Built from one zero-dependency modular codebase targeting:
- **Chrome / Brave / Edge** (Manifest V3 Extension)
- **Firefox** (Manifest V3 Extension, Firefox 142+)
- **Tampermonkey / Violentmonkey** (single-file `.user.js` userscript)

---

## Features

- **Pure filler only by default:** Never skips Mixed Canon/Filler episodes (e.g., Naruto Ep 141, 142, 220; Shippuden Ep 460–461, 469). Optional watch mode in the popup also lets you skip Anime Canon if desired.
- **1-hop instant jumping on Crunchyroll:** Passively observes Crunchyroll's same-origin session CMS metadata (`world: "MAIN"` in MV3—no `unsafeWindow` needed!) to jump straight from e.g. Naruto Ep 143 → Ep 220 in a single redirect, with an automatic DOM *Next Episode* fallback.
- **Safe multi-season (`S2 E1`) episode matching:** Detects whether a Crunchyroll series uses continuous numbering or resets per season, computes absolute episode numbers, and cross-checks episode title & air date against per-show data before auto-skipping.
- **Immediate skip + `"Watch anyway"` toast:** Pauses filler playback immediately, jumps to the next canon/mixed episode, and displays a toast with a one-click **`Watch Ep X anyway`** button (whitelists that episode for the rest of your tab session).
- **Per-show toggle & subtle status badge:** Keep auto-skip enabled globally while pausing it on specific shows (e.g. *Gintama*), plus a toggleable on-page `CANON` / `MIXED` / `ANIME CANON` / `FILLER` pill that auto-hides in fullscreen.
- **Zero backend / offline-ready:** Weekly GitHub Actions refresh static JSON in [`data/`](data/), served via jsDelivr CDN and cached locally for 7 days, with a bundled offline fallback inside the extension.
- **Built-in `"Copy Debug Info"`:** One click in the popup copies detected `series_id`, episode number, matched AFL slug, and verification status for fast bug reports.

---

## Installation (No Build Required)

Download the ready-to-use files directly from the [**Latest GitHub Release**](https://github.com/ayush987goyal/anime-filler-skipper/releases/latest):

### Chrome / Brave / Edge (MV3 Extension)
1. Download [**`anime-filler-skipper-chrome.zip`**](https://github.com/ayush987goyal/anime-filler-skipper/releases/latest/download/anime-filler-skipper-chrome.zip) and unzip it into a folder.
2. Open `chrome://extensions/` and enable **Developer mode** (top right).
3. Click **Load unpacked** and select the unzipped folder.
4. Open any anime episode on Crunchyroll!

### Firefox (MV3 Extension, Firefox 142+)
1. Download [**`anime-filler-skipper-firefox.zip`**](https://github.com/ayush987goyal/anime-filler-skipper/releases/latest/download/anime-filler-skipper-firefox.zip) and unzip it.
2. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → select `manifest.json` from the unzipped folder.
*(Temporary add-ons reset when Firefox restarts unless self-signed as an unlisted add-on on AMO.)*

### Tampermonkey / Violentmonkey (1-Click Userscript)
1. With Tampermonkey or Violentmonkey installed, click [**`anime-filler-skipper.user.js`**](https://github.com/ayush987goyal/anime-filler-skipper/releases/latest/download/anime-filler-skipper.user.js).
2. Click **Install** — Tampermonkey will automatically check GitHub Releases for future updates.

---

## How It Works

1. **Show resolution (exact ID first):** Looks up Crunchyroll's immutable `series_id` in [`mappings/crunchyroll.json`](mappings/crunchyroll.json) (`O(1)` exact match, immune to localized titles), with an exact normalized-title fallback guarded against movies/spin-offs and a manual slug override in the popup.
2. **Two-tier static JSON data:**
   - `data/index.json` (~25 KB): compact index of shows + filler ranges, cached locally for 7 days (with an offline fallback bundled at build time).
   - `data/shows/<slug>.json` (~5–15 KB, lazy-loaded per show): full `{ ep, type, title, aired }` table for exact `Canon / Mixed / Anime Canon / Filler` badges and episode-title/air-date verification.
3. **Weekly polite refresh:** [`.github/workflows/update-data.yml`](.github/workflows/update-data.yml) crawls AnimeFillerList once per week honoring `robots.txt` `Crawl-delay` and runs [`scraper/check-regression.js`](scraper/check-regression.js) before committing any updates.

---

## Development & Testing

```bash
npm run validate:mappings  # Validate mappings/crunchyroll.json
npm run build              # Build Chrome MV3, Firefox MV3, and Tampermonkey .user.js
npm test                   # Run unit tests (Node built-in test runner)
npm run test:e2e           # Run real Chrome + Playwright MV3 extension E2E tests
```

---

## Contributing

Contributions are very welcome!

- **Add a Crunchyroll show mapping:** Edit [`mappings/crunchyroll.json`](mappings/crunchyroll.json) to add `"<CRUNCHYROLL_SERIES_ID>": { "slug": "<afl-slug>", "title": "<Show Title>" }` and open a PR—CI validates the JSON automatically.
- **Add a new streaming site adapter:** Core filler logic lives in `src/core/`, and Crunchyroll-specific logic is isolated in `src/adapters/crunchyroll/`. Adding Netflix, Prime Video, or another site only requires a new adapter module under `src/adapters/<site>/`.

---

## Credits & Acknowledgements

This project builds on community data and open-source ideas from several great projects:

- **[AnimeFillerList.com](https://www.animefillerlist.com/)** — Community-maintained canon, mixed, anime-canon, and filler episode classifications. Our weekly scraper honors `robots.txt` crawl delays and serves cached static JSON so end users don't hammer their servers.
- **[nickEatsBread/filler-scrape](https://github.com/nickEatsBread/filler-scrape)** *(MIT License)* — Inspired our AnimeFillerList HTML parsing conventions (handling Drupal's `mixed_canon/filler` class token, Quick List vs. episode-table cross-checking, and GitHub Actions regression checks).
- **[AniraTeam/AniFiller](https://github.com/AniraTeam/AniFiller)** — Inspired the per-episode JSON schema (`episode`, `title`, `type`, `aired_date`) for rich badges and episode verification.
- **[aljaz-h/NuvioDesktop-FillerSkip](https://github.com/aljaz-h/NuvioDesktop-FillerSkip)** — Inspired using episode air dates / episode fingerprinting to safely verify numbering across multi-season splits.

---

## Privacy & License

- **Privacy Policy:** [PRIVACY.md](PRIVACY.md) — collects zero user data, analytics, or credentials.
- **License:** [MIT](LICENSE)
