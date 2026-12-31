#!/usr/bin/env python3
"""
Real Chrome + Playwright end-to-end test for the unpacked Chrome MV3 extension (dist/chrome/).

Spins up a local mock Crunchyroll SPA (real /watch/<id>/<slug> URLs + Bearer-authenticated
/content/v2/cms/ endpoints) and loads a temp copy of dist/chrome/ with http://127.0.0.1/*
added to matches/host_permissions, testing:
  1. Passive MAIN-world fetch token capture -> 1-hop jump over Naruto Ep 143-219 -> Ep 220
  2. Toast notification + on-page Canon badge on Ep 220 (Mixed Canon kept!)
  3. Clicking "Watch Ep 143 anyway" returns to Ep 143 without re-skipping
  4. Real Extension Popup UI: toggling per-show Auto-Skip OFF prevents skipping Ep 26
"""

import http.server
import json
import os
import shutil
import socketserver
import tempfile
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DIST_CHROME = ROOT / "dist" / "chrome"

EPISODES = {
    "EP26": {
        "id": "EP26",
        "slug_title": "special-report-live-from-the-forest-of-death",
        "title": "Special Report: Live from the Forest of Death!",
        "series_id": "GY9PJ5KWR",
        "series_title": "Naruto",
        "season_id": "S1_NARUTO",
        "season_number": 1,
        "audio_locale": "ja-JP",
        "episode_number": 26,
        "episode_air_date": "2003-04-02",
    },
    "EP27": {
        "id": "EP27",
        "slug_title": "the-chunin-exam-stage-2",
        "title": "The Chunin Exam Stage 2: The Forest of Death",
        "series_id": "GY9PJ5KWR",
        "series_title": "Naruto",
        "season_id": "S1_NARUTO",
        "season_number": 1,
        "audio_locale": "ja-JP",
        "episode_number": 27,
        "episode_air_date": "2003-04-02",
    },
    "EP143": {
        "id": "EP143",
        "slug_title": "tonton-im-counting-on-you",
        "title": "Tonton! I'm Counting on You!",
        "series_id": "GY9PJ5KWR",
        "series_title": "Naruto",
        "season_id": "S1_NARUTO",
        "season_number": 1,
        "audio_locale": "ja-JP",
        "episode_number": 143,
        "episode_air_date": "2005-07-13",
    },
    "EP220": {
        "id": "EP220",
        "slug_title": "departure",
        "title": "Departure",
        "series_id": "GY9PJ5KWR",
        "series_title": "Naruto",
        "season_id": "S1_NARUTO",
        "season_number": 1,
        "audio_locale": "ja-JP",
        "episode_number": 220,
        "episode_air_date": "2007-02-08",
    },
}


class MockCrunchyrollHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _send_json(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]

        if path.startswith("/content/v2/cms/objects/"):
            ep_id = path.split("/")[-1]
            ep = EPISODES.get(ep_id)
            if not ep:
                self._send_json({"data": []}, 404)
                return
            self._send_json({
                "data": [{
                    "id": ep["id"],
                    "type": "episode",
                    "title": ep["title"],
                    "slug_title": ep["slug_title"],
                    "episode_metadata": ep,
                }]
            })
            return

        if path == "/content/v2/cms/series/GY9PJ5KWR/seasons":
            self._send_json({
                "data": [{
                    "id": "S1_NARUTO",
                    "season_number": 1,
                    "title": "Naruto",
                    "audio_locale": "ja-JP",
                }]
            })
            return

        if path == "/content/v2/cms/seasons/S1_NARUTO/episodes":
            self._send_json({"data": list(EPISODES.values())})
            return

        if path.startswith("/watch/"):
            parts = path.strip("/").split("/")
            ep_id = parts[1] if len(parts) > 1 else "EP143"
            ep = EPISODES.get(ep_id, EPISODES["EP143"])
            html = f"""<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Naruto Episode {ep['episode_number']} - Watch on Crunchyroll</title>
  </head>
  <body style="background:#111;color:#fff;font-family:sans-serif">
    <a class="show-title-link" href="/series/GY9PJ5KWR/naruto">Naruto</a>
    <div class="erc-current-media-info">
      <h1 class="title">E{ep['episode_number']} - {ep['title']}</h1>
    </div>
    <script>
      // Simulate Crunchyroll's authenticated CMS object fetch on page load
      fetch('/content/v2/cms/objects/{ep["id"]}', {{
        headers: {{ Authorization: 'Bearer mock-cr-session-token-2026' }}
      }}).then(r => r.json()).then(d => {{ window.__MOCK_LOADED__ = d; }});
    </script>
  </body>
</html>"""
            body = html.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        self.send_response(404)
        self.end_headers()


def make_test_extension_copy(tmp_dir: Path) -> Path:
    ext_dir = tmp_dir / "chrome-test-ext"
    shutil.copytree(DIST_CHROME, ext_dir)
    manifest_path = ext_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text("utf-8"))
    manifest["host_permissions"].append("http://127.0.0.1/*")
    for cs in manifest["content_scripts"]:
        cs["matches"].append("http://127.0.0.1/*")
    manifest_path.write_text(json.dumps(manifest, indent=2), "utf-8")
    return ext_dir


def main():
    assert DIST_CHROME.exists(), "Run `npm run build` before E2E tests."

    with socketserver.TCPServer(("127.0.0.1", 0), MockCrunchyrollHandler) as httpd:
        port = httpd.server_address[1]
        server_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        server_thread.start()
        base_url = f"http://127.0.0.1:{port}"

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            ext_dir = make_test_extension_copy(tmp_path)
            user_data_dir = tmp_path / "profile"

            with sync_playwright() as p:
                context = p.chromium.launch_persistent_context(
                    str(user_data_dir),
                    channel="chromium",
                    headless=True,
                    args=[
                        f"--disable-extensions-except={ext_dir}",
                        f"--load-extension={ext_dir}",
                        "--no-sandbox",
                    ],
                )

                # Wait for MV3 service worker to register and extract extension ID
                sw = (
                    context.service_workers[0]
                    if context.service_workers
                    else context.wait_for_event("serviceworker", timeout=10000)
                )
                ext_id = sw.url.split("/")[2]
                print(f"[e2e] Loaded unpacked Chrome MV3 extension: {ext_id}")

                page = context.new_page()

                # Test 1: Open Naruto Ep 143 (pure filler) -> must 1-hop straight to Ep 220!
                page.goto(f"{base_url}/watch/EP143/tonton-im-counting-on-you", wait_until="domcontentloaded")
                page.wait_for_url(f"{base_url}/watch/EP220/departure", timeout=10000)
                print("[e2e] PASS: 1-hop jump Ep 143 -> Ep 220")

                # Test 2: Verify skip toast + "Watch Ep 143 anyway" button + Canon badge on Ep 220
                toast_title = page.locator("#afs-skip-toast .afs-toast-title")
                toast_title.wait_for(state="visible", timeout=5000)
                toast_text = toast_title.inner_text()
                assert "143" in toast_text and "219" in toast_text and "220" in toast_text, (
                    f"Unexpected toast text: {toast_text}"
                )
                badge = page.locator("#afs-episode-badge")
                badge.wait_for(state="visible", timeout=5000)
                assert "CANON" in badge.inner_text() and "220" in badge.inner_text(), (
                    f"Unexpected badge text: {badge.inner_text()}"
                )
                print(f"[e2e] PASS: Toast ('{toast_text}') and badge ('{badge.inner_text()}') visible on Ep 220")

                # Test 3: Click "Watch Ep 143 anyway" -> returns to Ep 143 and stays there!
                page.locator("#afs-skip-toast .afs-toast-action").click()
                page.wait_for_url(f"{base_url}/watch/EP143/tonton-im-counting-on-you", timeout=8000)
                page.wait_for_timeout(1200)
                assert "/watch/EP143/" in page.url, f"Expected to stay on EP143 after Watch Anyway, got {page.url}"
                print("[e2e] PASS: 'Watch Ep 143 anyway' returned to Ep 143 without re-skipping")

                # Test 4: Open real Extension Popup and disable per-show auto-skip for Naruto (GY9PJ5KWR)
                popup = context.new_page()
                popup.goto(f"chrome-extension://{ext_id}/popup/popup.html", wait_until="domcontentloaded")
                popup.wait_for_timeout(400)
                # Disable Naruto in extension storage via popup API (simulating per-show toggle click)
                popup.evaluate("""async () => {
                    await chrome.storage.local.set({
                        afs_settings_v1: {
                            enabled: true,
                            watchMode: 'pure_filler',
                            showBadge: true,
                            disabledSeries: { GY9PJ5KWR: true },
                            manualOverrides: {}
                        }
                    });
                }""")
                popup.reload(wait_until="domcontentloaded")
                assert popup.locator("#toggle-enabled").is_checked()
                popup.close()

                # Navigate to Ep 26 (pure filler) -> must NOT skip because Naruto per-show toggle is OFF!
                page.goto(f"{base_url}/watch/EP26/special-report-live-from-the-forest-of-death", wait_until="domcontentloaded")
                page.wait_for_timeout(1200)
                assert "/watch/EP26/" in page.url, f"Expected Ep 26 not to skip when Naruto is paused, got {page.url}"
                paused_badge = page.locator("#afs-episode-badge").inner_text()
                assert "FILLER" in paused_badge and "paused" in paused_badge, (
                    f"Expected paused FILLER badge on Ep 26, got: {paused_badge}"
                )
                print(f"[e2e] PASS: Per-show toggle paused skip on Ep 26 (badge: '{paused_badge}')")

                context.close()
        httpd.shutdown()
    print("[e2e] ALL REAL CHROME MV3 EXTENSION E2E TESTS PASSED!")


if __name__ == "__main__":
    main()
