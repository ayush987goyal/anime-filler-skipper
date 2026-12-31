#!/usr/bin/env python3
"""
Generate crisp, store-compliant icons, screenshots (1280x800, 24-bit RGB PNG),
and promo tiles (440x280 small, 1400x560 marquee) for Chrome Web Store & Firefox AMO.

Uses Playwright Chromium to render authentic HTML/CSS/SVG + actual popup CSS,
and Pillow to enforce exact store dimensions and 24-bit RGB (no alpha) on screenshots/tiles.
"""

import base64
import sys
from pathlib import Path
from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ICONS_DIR = ROOT / "icons"
OUT_DIR = ROOT / "store-assets"
POPUP_CSS = (ROOT / "src" / "extension" / "popup" / "popup.css").read_text(encoding="utf-8")

SCENE_PATH = Path(sys.argv[1]) if len(sys.argv) > 1 else None
SCENE_DATA_URI = ""
if SCENE_PATH and SCENE_PATH.exists():
    b64 = base64.b64encode(SCENE_PATH.read_bytes()).decode("ascii")
    mime = "image/png" if SCENE_PATH.suffix.lower() == ".png" else "image/jpeg"
    SCENE_DATA_URI = f"data:{mime};base64,{b64}"

ICON_SVG = """
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#1e2029"/>
      <stop offset="100%" stop-color="#111218"/>
    </linearGradient>
    <linearGradient id="orangeGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ff9447"/>
      <stop offset="100%" stop-color="#f47521"/>
    </linearGradient>
    <linearGradient id="ringGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ff9f56"/>
      <stop offset="100%" stop-color="#e55c0c"/>
    </linearGradient>
  </defs>
  <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#bgGrad)" stroke="url(#ringGrad)" stroke-width="7"/>
  <!-- Double fast-forward + stop bar (1-hop skip mark) -->
  <path d="M27 36.5 C27 33.8 30 32.2 32.3 33.7 L62.5 60.8 C64.3 62.4 64.3 65.6 62.5 67.2 L32.3 94.3 C30 95.8 27 94.2 27 91.5 Z" fill="url(#orangeGrad)"/>
  <path d="M60 36.5 C60 33.8 63 32.2 65.3 33.7 L95.5 60.8 C97.3 62.4 97.3 65.6 95.5 67.2 L65.3 94.3 C63 95.8 60 94.2 60 91.5 Z" fill="url(#orangeGrad)"/>
  <rect x="97" y="33" width="11" height="62" rx="4.5" fill="url(#orangeGrad)"/>
</svg>
""".strip()

ICON_DATA_URI = "data:image/svg+xml;base64," + base64.b64encode(ICON_SVG.encode("utf-8")).decode("ascii")

BASE_STYLE = """
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
  background: #0d0e13;
  color: #f3f4f6;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
}
"""


def to_rgb_png(path: Path, size: tuple[int, int]):
    img = Image.open(path).convert("RGB")
    if img.size != size:
        img = img.resize(size, Image.Resampling.LANCZOS)
    img.save(path, format="PNG", optimize=True)


def render_icons(page):
    ICONS_DIR.mkdir(parents=True, exist_ok=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    # 1. Full-bleed extension icons (rendered at 512x512 then cleanly downsampled)
    page.set_viewport_size({"width": 512, "height": 512})
    page.set_content(f"""<!doctype html><html><body style="margin:0;background:transparent;width:512px;height:512px;display:flex;align-items:center;justify-content:center;">
      <img src="{ICON_DATA_URI}" style="width:512px;height:512px;display:block;" />
    </body></html>""")
    tmp_full = OUT_DIR / "_tmp_icon_512.png"
    page.screenshot(path=str(tmp_full), omit_background=True)
    base_full = Image.open(tmp_full).convert("RGBA")
    for sz in (16, 32, 48, 128):
        resized = base_full.resize((sz, sz), Image.Resampling.LANCZOS)
        resized.save(ICONS_DIR / f"icon-{sz}.png", format="PNG", optimize=True)
    tmp_full.unlink()

    # 2. Chrome Web Store icon (128x128 RGBA with 96x96 artwork + 16px transparent margin + soft shadow)
    page.set_viewport_size({"width": 512, "height": 512})
    page.set_content(f"""<!doctype html><html><body style="margin:0;background:transparent;width:512px;height:512px;display:flex;align-items:center;justify-content:center;">
      <img src="{ICON_DATA_URI}" style="width:384px;height:384px;display:block;filter:drop-shadow(0 14px 20px rgba(0,0,0,0.45));" />
    </body></html>""")
    tmp_store = OUT_DIR / "_tmp_store_icon_512.png"
    page.screenshot(path=str(tmp_store), omit_background=True)
    store_img = Image.open(tmp_store).convert("RGBA").resize((128, 128), Image.Resampling.LANCZOS)
    store_img.save(OUT_DIR / "store-icon-128x128.png", format="PNG", optimize=True)
    tmp_store.unlink()


def render_screenshot_1(page):
    """1280x800: 1-hop filler skip in action (badge + toast + 'Watch Ep 143 anyway')."""
    page.set_viewport_size({"width": 1280, "height": 800})
    bg_css = f"background: url('{SCENE_DATA_URI}') center/cover no-repeat;" if SCENE_DATA_URI else "background: linear-gradient(135deg, #1b2135, #3a241b);"
    html = f"""<!doctype html>
<html>
<head><style>
{BASE_STYLE}
.canvas {{
  width: 1280px;
  height: 800px;
  background: radial-gradient(circle at 18% 0%, rgba(244,117,33,0.16), transparent 46%),
              radial-gradient(circle at 86% 100%, rgba(59,130,246,0.12), transparent 48%),
              #0d0e14;
  padding: 36px 48px 34px;
  display: flex;
  flex-direction: column;
  gap: 22px;
}}
.headline-bar {{
  display: flex;
  align-items: center;
  justify-content: space-between;
}}
.brand-group {{
  display: flex;
  align-items: center;
  gap: 14px;
}}
.brand-group img {{
  width: 46px;
  height: 46px;
}}
.eyebrow {{
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: #f47521;
  margin-bottom: 3px;
}}
.title {{
  font-size: 28px;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: #ffffff;
}}
.title span {{
  color: #f47521;
}}
.chip-row {{
  display: flex;
  gap: 10px;
}}
.chip {{
  background: rgba(255,255,255,0.06);
  border: 1px solid rgba(255,255,255,0.12);
  border-radius: 999px;
  padding: 7px 14px;
  font-size: 13px;
  font-weight: 600;
  color: #d1d5db;
}}
.chip strong {{ color: #ffffff; }}

.browser-frame {{
  flex: 1;
  background: #14151a;
  border-radius: 16px;
  border: 1px solid rgba(255,255,255,0.12);
  box-shadow: 0 28px 70px rgba(0,0,0,0.65);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}}
.browser-top {{
  height: 42px;
  background: #1b1d25;
  border-bottom: 1px solid #2a2d3a;
  display: flex;
  align-items: center;
  padding: 0 16px;
  gap: 12px;
}}
.dots {{ display: flex; gap: 7px; }}
.dot {{ width: 11px; height: 11px; border-radius: 50%; }}
.url-bar {{
  flex: 1;
  max-width: 640px;
  margin: 0 auto;
  background: #111319;
  border: 1px solid #2c3040;
  border-radius: 8px;
  padding: 5px 14px;
  font-size: 12.5px;
  color: #9ca3af;
  display: flex;
  align-items: center;
  gap: 8px;
}}
.url-bar span.domain {{ color: #e5e7eb; font-weight: 600; }}
.ext-btn {{
  width: 26px;
  height: 26px;
  border-radius: 6px;
  background: rgba(244,117,33,0.14);
  border: 1px solid rgba(244,117,33,0.5);
  display: flex;
  align-items: center;
  justify-content: center;
}}
.ext-btn img {{ width: 18px; height: 18px; }}

.player-stage {{
  position: relative;
  flex: 1;
  {bg_css}
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
}}
.player-vignette {{
  position: absolute;
  inset: 0;
  background: linear-gradient(180deg, rgba(10,11,16,0.42) 0%, rgba(10,11,16,0.06) 36%, rgba(10,11,16,0.16) 62%, rgba(10,11,16,0.88) 100%);
}}

/* Authentic Badge from src/ui/badge.js */
.afs-badge {{
  position: absolute;
  top: 22px;
  right: 22px;
  z-index: 10;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 14px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.22);
  border: 1px solid #f59e0b;
  color: #ffffff;
  font-size: 13.5px;
  font-weight: 700;
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(8px);
}}
.afs-badge-dot {{
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #f59e0b;
}}
.afs-badge-ep {{
  color: #e5e7eb;
  font-weight: 500;
}}

/* Authentic Toast from src/ui/toast.js */
.afs-toast {{
  position: absolute;
  bottom: 92px;
  right: 24px;
  z-index: 12;
  width: 468px;
  background: rgba(20, 21, 25, 0.96);
  color: #ffffff;
  border: 1px solid rgba(244, 117, 33, 0.7);
  border-left: 4px solid #f47521;
  border-radius: 10px;
  padding: 15px 17px;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65);
  backdrop-filter: blur(10px);
}}
.afs-toast-top {{
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}}
.afs-toast-title {{
  font-weight: 700;
  font-size: 15px;
  color: #ffffff;
  margin-bottom: 4px;
}}
.afs-toast-sub {{
  color: #c7cad1;
  font-size: 13px;
  line-height: 1.4;
}}
.afs-toast-close {{
  color: #9aa0a6;
  font-size: 20px;
  line-height: 1;
}}
.afs-toast-btn {{
  margin-top: 11px;
  display: inline-block;
  background: #f47521;
  color: #141519;
  border-radius: 6px;
  padding: 7px 13px;
  font-size: 13px;
  font-weight: 700;
}}

/* Callout tag pointing to 1-hop skip */
.callout-pill {{
  position: absolute;
  top: 22px;
  left: 24px;
  z-index: 10;
  background: rgba(15, 17, 23, 0.82);
  border: 1px solid rgba(255,255,255,0.16);
  backdrop-filter: blur(8px);
  border-radius: 10px;
  padding: 10px 14px;
  display: flex;
  align-items: center;
  gap: 10px;
}}
.callout-pill .ep-jump {{
  font-size: 13.5px;
  font-weight: 700;
  color: #ffffff;
}}
.callout-pill .ep-jump span {{
  color: #f47521;
}}
.callout-pill .ep-sub {{
  font-size: 12px;
  color: #b7bcc7;
}}

.player-controls {{
  position: relative;
  z-index: 10;
  padding: 0 24px 18px;
}}
.progress-track {{
  height: 5px;
  background: rgba(255,255,255,0.25);
  border-radius: 999px;
  overflow: hidden;
  margin-bottom: 12px;
}}
.progress-fill {{
  width: 24%;
  height: 100%;
  background: #f47521;
  border-radius: 999px;
}}
.controls-row {{
  display: flex;
  align-items: center;
  justify-content: space-between;
}}
.ep-info {{
  display: flex;
  flex-direction: column;
  gap: 2px;
}}
.ep-series {{
  font-size: 12px;
  font-weight: 700;
  color: #f47521;
  text-transform: uppercase;
  letter-spacing: 0.06em;
}}
.ep-name {{
  font-size: 17px;
  font-weight: 700;
  color: #ffffff;
}}
.time-code {{
  font-size: 13px;
  color: #d1d5db;
  font-weight: 600;
}}
</style></head>
<body>
  <div class="canvas">
    <div class="headline-bar">
      <div class="brand-group">
        <img src="{ICON_DATA_URI}" alt="Logo"/>
        <div>
          <div class="eyebrow">Anime Filler Skipper</div>
          <div class="title">Skip Pure Filler Arcs in <span>One Hop</span></div>
        </div>
      </div>
      <div class="chip-row">
        <div class="chip"><strong>Keeps</strong> Manga Canon &amp; Mixed</div>
        <div class="chip"><strong>1-Click</strong> Watch Anyway</div>
      </div>
    </div>

    <div class="browser-frame">
      <div class="browser-top">
        <div class="dots">
          <div class="dot" style="background:#ef4444;"></div>
          <div class="dot" style="background:#f59e0b;"></div>
          <div class="dot" style="background:#22c55e;"></div>
        </div>
        <div class="url-bar">
          <span>🔒</span>
          <span class="domain">www.crunchyroll.com</span><span>/watch/G6493545R/departure</span>
        </div>
        <div class="ext-btn"><img src="{ICON_DATA_URI}" alt=""/></div>
      </div>

      <div class="player-stage">
        <div class="player-vignette"></div>

        <div class="callout-pill">
          <div style="font-size:20px;">⚡</div>
          <div>
            <div class="ep-jump">Ep 143 <span>→</span> Ep 220 <span style="color:#22c55e;">(1 jump)</span></div>
            <div class="ep-sub">Skipped 77 pure filler episodes automatically</div>
          </div>
        </div>

        <div class="afs-badge">
          <span class="afs-badge-dot"></span>
          <span>MIXED CANON</span>
          <span class="afs-badge-ep">Ep 220</span>
        </div>

        <div class="afs-toast">
          <div class="afs-toast-top">
            <div>
              <div class="afs-toast-title">Skipped Naruto filler: Ep 143–219 (77 eps) → Ep 220</div>
              <div class="afs-toast-sub">Pure filler skipped automatically. Mixed Canon &amp; Canon episodes are kept.</div>
            </div>
            <div class="afs-toast-close">×</div>
          </div>
          <div class="afs-toast-btn">Watch Ep 143 anyway</div>
        </div>

        <div class="player-controls">
          <div class="progress-track"><div class="progress-fill"></div></div>
          <div class="controls-row">
            <div class="ep-info">
              <div class="ep-series">Naruto · Season 1</div>
              <div class="ep-name">E220 — Departure</div>
            </div>
            <div class="time-code">05:42 / 23:25</div>
          </div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>"""
    page.set_content(html)
    out = OUT_DIR / "screenshot-1-skip-toast.png"
    page.screenshot(path=str(out))
    to_rgb_png(out, (1280, 800))


def render_screenshot_2(page):
    """1280x800: Real extension popup controls + feature callouts."""
    page.set_viewport_size({"width": 1280, "height": 800})
    bg_css = f"background: url('{SCENE_DATA_URI}') center/cover no-repeat;" if SCENE_DATA_URI else "background: #141519;"
    # Scope popup.css inside .popup-shell
    scoped_popup_css = POPUP_CSS.replace("body {", ".popup-shell {")
    html = f"""<!doctype html>
<html>
<head><style>
{BASE_STYLE}
{scoped_popup_css}
body {{
  width: 1280px;
  height: 800px;
  background: radial-gradient(circle at 80% 15%, rgba(244,117,33,0.18), transparent 44%),
              radial-gradient(circle at 12% 85%, rgba(34,197,94,0.10), transparent 45%),
              #0d0e14;
  padding: 52px 64px;
  display: grid;
  grid-template-columns: 1.15fr 0.85fr;
  gap: 54px;
  align-items: center;
}}
.left-col {{
  display: flex;
  flex-direction: column;
  gap: 24px;
}}
.eyebrow {{
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: #f47521;
}}
.eyebrow img {{ width: 32px; height: 32px; }}
.hero-title {{
  font-size: 44px;
  font-weight: 800;
  line-height: 1.12;
  letter-spacing: -0.025em;
  color: #ffffff;
}}
.hero-title span {{ color: #f47521; }}
.hero-sub {{
  font-size: 17px;
  color: #b7bcc7;
  line-height: 1.55;
  max-width: 560px;
}}
.feature-list {{
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-top: 4px;
}}
.feat {{
  display: flex;
  align-items: flex-start;
  gap: 14px;
  background: rgba(255,255,255,0.04);
  border: 1px solid rgba(255,255,255,0.09);
  border-radius: 12px;
  padding: 15px 18px;
}}
.feat-icon {{
  width: 36px;
  height: 36px;
  border-radius: 9px;
  background: rgba(244,117,33,0.16);
  border: 1px solid rgba(244,117,33,0.38);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  flex-shrink: 0;
}}
.feat h3 {{
  font-size: 15.5px;
  font-weight: 700;
  color: #ffffff;
  margin-bottom: 3px;
}}
.feat p {{
  font-size: 13.5px;
  color: #9ca3af;
  line-height: 1.45;
}}

.right-col {{
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
}}
.backdrop-card {{
  position: absolute;
  width: 460px;
  height: 610px;
  border-radius: 22px;
  {bg_css}
  opacity: 0.22;
  filter: blur(10px);
}}
.popup-wrap {{
  position: relative;
  z-index: 2;
  transform: scale(1.18);
  border-radius: 14px;
  overflow: hidden;
  border: 1px solid rgba(244,117,33,0.45);
  box-shadow: 0 32px 80px rgba(0,0,0,0.72);
}}
.popup-shell select {{
  font-size: 10.8px;
  padding: 7px 6px;
}}
</style></head>
<body>
  <div class="left-col">
    <div class="eyebrow">
      <img src="{ICON_DATA_URI}" alt=""/>
      <span>Full Control From Your Toolbar</span>
    </div>
    <div class="hero-title">Per-Show Toggles &amp;<br/><span>Smart Watch Modes</span></div>
    <div class="hero-sub">Keep auto-skip on globally while pausing it on comedy classics like Gintama, switch between Pure Filler or Anime Canon modes, or override any show mapping in one click.</div>
    <div class="feature-list">
      <div class="feat">
        <div class="feat-icon">🎛️</div>
        <div>
          <h3>Global &amp; Per-Show Auto-Skip</h3>
          <p>Toggle skipping for the active anime independently without disabling other shows.</p>
        </div>
      </div>
      <div class="feat">
        <div class="feat-icon">🎯</div>
        <div>
          <h3>Verified Multi-Season Matching</h3>
          <p>Cross-checks episode title &amp; air date so S2 E1 numbering resets never misfire.</p>
        </div>
      </div>
      <div class="feat">
        <div class="feat-icon">🔒</div>
        <div>
          <h3>100% Local &amp; Open Source</h3>
          <p>Settings stay in your browser. Zero tracking, zero telemetry, zero remote code.</p>
        </div>
      </div>
    </div>
  </div>

  <div class="right-col">
    <div class="backdrop-card"></div>
    <div class="popup-wrap">
      <div class="popup-shell">
        <header class="header">
          <div class="brand">
            <img src="{ICON_DATA_URI}" alt="" class="logo" />
            <div>
              <h1>Anime Filler Skipper</h1>
              <div class="subtitle">Crunchyroll 1-Hop Skip</div>
            </div>
          </div>
          <label class="switch">
            <input type="checkbox" checked />
            <span class="slider"></span>
          </label>
        </header>

        <section class="card">
          <div class="card-row">
            <span class="label">Current Tab</span>
            <span class="pill pill-mixed">MIXED CANON</span>
          </div>
          <div class="show-title">Naruto</div>
          <div class="meta-line">Ep 220 · Verified by title &amp; air date</div>

          <div class="per-show-row">
            <span>Auto-skip for this show</span>
            <label class="switch switch-sm">
              <input type="checkbox" checked />
              <span class="slider"></span>
            </label>
          </div>
        </section>

        <section class="card">
          <div class="field">
            <label>Watch Mode</label>
            <select>
              <option selected>Skip Pure Filler only (keep Mixed &amp; Anime Canon)</option>
            </select>
          </div>

          <div class="toggle-row">
            <span>Show on-page status badge</span>
            <label class="switch switch-sm">
              <input type="checkbox" checked />
              <span class="slider"></span>
            </label>
          </div>
        </section>

        <section class="card">
          <div class="field">
            <label>AnimeFillerList Slug Override</label>
            <div class="override-controls">
              <input type="text" value="naruto" />
              <button type="button" class="btn btn-primary">Save</button>
              <button type="button" class="btn btn-ghost">Reset</button>
            </div>
          </div>
        </section>

        <footer class="actions">
          <button type="button" class="btn btn-secondary">Clear "Watch anyway"</button>
          <button type="button" class="btn btn-secondary">Refresh Data</button>
          <button type="button" class="btn btn-ghost">Copy Debug Info</button>
        </footer>
      </div>
    </div>
  </div>
</body>
</html>"""
    page.set_content(html)
    out = OUT_DIR / "screenshot-2-popup-controls.png"
    page.screenshot(path=str(out))
    to_rgb_png(out, (1280, 800))


def render_screenshot_3(page):
    """1280x800: Episode classification breakdown + supported shows + privacy."""
    page.set_viewport_size({"width": 1280, "height": 800})
    html = f"""<!doctype html>
<html>
<head><style>
{BASE_STYLE}
body {{
  width: 1280px;
  height: 800px;
  background: radial-gradient(circle at 50% -10%, rgba(244,117,33,0.20), transparent 52%),
              #0d0e14;
  padding: 50px 64px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
}}
.top {{
  display: flex;
  align-items: center;
  justify-content: space-between;
}}
.top-left {{
  display: flex;
  align-items: center;
  gap: 16px;
}}
.top-left img {{ width: 52px; height: 52px; }}
.top-left h1 {{
  font-size: 34px;
  font-weight: 800;
  letter-spacing: -0.02em;
}}
.top-left h1 span {{ color: #f47521; }}
.top-left p {{
  font-size: 15px;
  color: #9ca3af;
  margin-top: 3px;
}}
.privacy-tag {{
  background: rgba(34,197,94,0.14);
  border: 1px solid rgba(34,197,94,0.45);
  color: #86efac;
  padding: 10px 18px;
  border-radius: 999px;
  font-size: 14px;
  font-weight: 700;
}}

.grid {{
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 20px;
}}
.type-card {{
  background: #171922;
  border: 1px solid #2b2f3e;
  border-radius: 16px;
  padding: 24px 22px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}}
.pill-badge {{
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: fit-content;
  padding: 6px 13px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 700;
}}
.pill-dot {{ width: 8px; height: 8px; border-radius: 50%; }}
.type-card h2 {{ font-size: 19px; font-weight: 700; color: #ffffff; }}
.type-card p {{ font-size: 13.5px; color: #9ca3af; line-height: 1.5; flex: 1; }}
.action-tag {{
  font-size: 13px;
  font-weight: 700;
  padding: 7px 12px;
  border-radius: 8px;
  text-align: center;
}}
.keep {{ background: rgba(34,197,94,0.14); color: #4ade80; border: 1px solid rgba(34,197,94,0.3); }}
.opt {{ background: rgba(59,130,246,0.14); color: #93c5fd; border: 1px solid rgba(59,130,246,0.3); }}
.skip {{ background: rgba(239,68,68,0.16); color: #fca5a5; border: 1px solid rgba(239,68,68,0.35); }}

.shows-box {{
  background: #151720;
  border: 1px solid #282c3a;
  border-radius: 16px;
  padding: 24px 28px;
}}
.shows-head {{
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}}
.shows-head h3 {{ font-size: 18px; font-weight: 700; color: #ffffff; }}
.shows-head span {{ font-size: 13.5px; color: #f47521; font-weight: 600; }}
.show-pills {{
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}}
.show-pill {{
  background: rgba(255,255,255,0.05);
  border: 1px solid rgba(255,255,255,0.1);
  border-radius: 999px;
  padding: 8px 15px;
  font-size: 13.5px;
  font-weight: 600;
  color: #e5e7eb;
}}
.show-pill.more {{
  background: rgba(244,117,33,0.14);
  border-color: rgba(244,117,33,0.45);
  color: #ffb27d;
}}
</style></head>
<body>
  <div class="top">
    <div class="top-left">
      <img src="{ICON_DATA_URI}" alt=""/>
      <div>
        <h1>Never Miss <span>Canon Story</span> Again</h1>
        <p>Powered by weekly-updated AnimeFillerList classifications with 7-day offline caching</p>
      </div>
    </div>
    <div class="privacy-tag">✓ Zero Tracking · MIT Open Source</div>
  </div>

  <div class="grid">
    <div class="type-card">
      <div class="pill-badge" style="background:rgba(34,197,94,0.18);border:1px solid #22c55e;">
        <span class="pill-dot" style="background:#22c55e;"></span> CANON
      </div>
      <h2>Manga Canon</h2>
      <p>Core story episodes directly adapted from the source manga. Always plays uninterrupted with a green status badge.</p>
      <div class="action-tag keep">✓ Always Kept</div>
    </div>

    <div class="type-card">
      <div class="pill-badge" style="background:rgba(245,158,11,0.18);border:1px solid #f59e0b;">
        <span class="pill-dot" style="background:#f59e0b;"></span> MIXED CANON
      </div>
      <h2>Mixed Canon / Filler</h2>
      <p>Episodes containing crucial manga plot alongside filler scenes (like Naruto Ep 141, 142 &amp; 220). Never skipped.</p>
      <div class="action-tag keep">✓ Always Kept</div>
    </div>

    <div class="type-card">
      <div class="pill-badge" style="background:rgba(59,130,246,0.18);border:1px solid #3b82f6;">
        <span class="pill-dot" style="background:#3b82f6;"></span> ANIME CANON
      </div>
      <h2>Anime Canon</h2>
      <p>Original anime-expanded story arcs (e.g. Boruto &amp; Shippuden). Kept by default, or skip via Watch Mode toggle.</p>
      <div class="action-tag opt">⚙ Kept by Default (Optional)</div>
    </div>

    <div class="type-card" style="border-color:rgba(244,117,33,0.45);">
      <div class="pill-badge" style="background:rgba(239,68,68,0.18);border:1px solid #ef4444;">
        <span class="pill-dot" style="background:#ef4444;"></span> FILLER
      </div>
      <h2>Pure Filler</h2>
      <p>Standalone filler episodes with no canon story progression. Skipped in one hop with a 1-click "Watch anyway" button.</p>
      <div class="action-tag skip">⚡ Skipped Automatically</div>
    </div>
  </div>

  <div class="shows-box">
    <div class="shows-head">
      <h3>Works Across Your Favorite Long-Running Anime</h3>
      <span>Curated Crunchyroll IDs + Automatic Title Match + Manual Override</span>
    </div>
    <div class="show-pills">
      <span class="show-pill">Naruto</span>
      <span class="show-pill">Naruto Shippuden</span>
      <span class="show-pill">One Piece</span>
      <span class="show-pill">Bleach</span>
      <span class="show-pill">Boruto</span>
      <span class="show-pill">Black Clover</span>
      <span class="show-pill">Fairy Tail</span>
      <span class="show-pill">Gintama</span>
      <span class="show-pill">My Hero Academia</span>
      <span class="show-pill">Dragon Ball Z / Super</span>
      <span class="show-pill">Inuyasha</span>
      <span class="show-pill">Blue Exorcist</span>
      <span class="show-pill">Hunter x Hunter</span>
      <span class="show-pill">Soul Eater</span>
      <span class="show-pill">Black Butler</span>
      <span class="show-pill more">+ Hundreds more on AnimeFillerList</span>
    </div>
  </div>
</body>
</html>"""
    page.set_content(html)
    out = OUT_DIR / "screenshot-3-watch-modes.png"
    page.screenshot(path=str(out))
    to_rgb_png(out, (1280, 800))


def render_promo_small(page):
    """440x280: Chrome Web Store Small Promo Tile (24-bit RGB PNG, no alpha)."""
    page.set_viewport_size({"width": 440, "height": 280})
    bg_css = f"background: url('{SCENE_DATA_URI}') center/cover no-repeat;" if SCENE_DATA_URI else "background: #141519;"
    html = f"""<!doctype html>
<html>
<head><style>
{BASE_STYLE}
.tile {{
  position: relative;
  width: 440px;
  height: 280px;
  {bg_css}
  overflow: hidden;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 24px;
}}
.overlay {{
  position: absolute;
  inset: 0;
  background: linear-gradient(155deg, rgba(13,14,20,0.88) 0%, rgba(18,20,28,0.80) 55%, rgba(244,117,33,0.28) 100%);
}}
.content {{
  position: relative;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 11px;
}}
.icon {{
  width: 72px;
  height: 72px;
  filter: drop-shadow(0 8px 20px rgba(0,0,0,0.55));
}}
.name {{
  font-size: 27px;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: #ffffff;
  line-height: 1.1;
}}
.tagline {{
  font-size: 13.5px;
  font-weight: 600;
  color: #e5e7eb;
}}
.pills {{
  display: flex;
  gap: 7px;
  margin-top: 2px;
}}
.p {{
  font-size: 11px;
  font-weight: 700;
  padding: 4px 10px;
  border-radius: 999px;
  background: rgba(20,21,25,0.86);
  border: 1px solid rgba(255,255,255,0.2);
  color: #f3f4f6;
}}
.p.orange {{
  background: rgba(244,117,33,0.24);
  border-color: #f47521;
  color: #ffd0ad;
}}
</style></head>
<body>
  <div class="tile">
    <div class="overlay"></div>
    <div class="content">
      <img class="icon" src="{ICON_DATA_URI}" alt=""/>
      <div class="name">Anime Filler Skipper</div>
      <div class="tagline">1-Hop Pure Filler Skipping for Crunchyroll</div>
      <div class="pills">
        <span class="p orange">⚡ 1-Hop Skip</span>
        <span class="p">Keeps Canon &amp; Mixed</span>
      </div>
    </div>
  </div>
</body>
</html>"""
    page.set_content(html)
    out = OUT_DIR / "promo-small-440x280.png"
    page.screenshot(path=str(out))
    to_rgb_png(out, (440, 280))


def render_promo_marquee(page):
    """1400x560: Chrome Web Store Marquee Promo Tile (24-bit RGB PNG, no alpha)."""
    page.set_viewport_size({"width": 1400, "height": 560})
    bg_css = f"background: url('{SCENE_DATA_URI}') center/cover no-repeat;" if SCENE_DATA_URI else "background: #141519;"
    html = f"""<!doctype html>
<html>
<head><style>
{BASE_STYLE}
.marquee {{
  position: relative;
  width: 1400px;
  height: 560px;
  {bg_css}
  overflow: hidden;
  display: grid;
  grid-template-columns: 1.15fr 0.85fr;
  align-items: center;
  padding: 56px 76px;
  gap: 48px;
}}
.overlay {{
  position: absolute;
  inset: 0;
  background: linear-gradient(95deg, rgba(11,12,18,0.95) 0%, rgba(14,16,24,0.86) 52%, rgba(18,20,28,0.62) 100%);
}}
.left {{
  position: relative;
  z-index: 2;
  display: flex;
  flex-direction: column;
  gap: 18px;
}}
.brand {{
  display: flex;
  align-items: center;
  gap: 18px;
}}
.brand img {{
  width: 78px;
  height: 78px;
  filter: drop-shadow(0 10px 24px rgba(0,0,0,0.55));
}}
.brand-kicker {{
  font-size: 14px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.12em;
  color: #f47521;
  margin-bottom: 4px;
}}
.brand h1 {{
  font-size: 48px;
  font-weight: 800;
  letter-spacing: -0.025em;
  color: #ffffff;
  line-height: 1.05;
}}
.desc {{
  font-size: 20px;
  color: #d1d5db;
  line-height: 1.5;
  max-width: 660px;
}}
.badges {{
  display: flex;
  gap: 12px;
  margin-top: 4px;
}}
.b {{
  padding: 9px 16px;
  border-radius: 999px;
  font-size: 14px;
  font-weight: 700;
  background: rgba(255,255,255,0.08);
  border: 1px solid rgba(255,255,255,0.16);
  color: #f3f4f6;
}}
.b.orange {{
  background: rgba(244,117,33,0.22);
  border-color: #f47521;
  color: #ffd0ad;
}}
.right {{
  position: relative;
  z-index: 2;
  display: flex;
  flex-direction: column;
  gap: 18px;
  align-items: flex-end;
}}
.toast-card {{
  width: 470px;
  background: rgba(20, 21, 25, 0.96);
  border: 1px solid rgba(244, 117, 33, 0.72);
  border-left: 5px solid #f47521;
  border-radius: 12px;
  padding: 20px 22px;
  box-shadow: 0 22px 55px rgba(0, 0, 0, 0.65);
}}
.toast-t {{ font-size: 17px; font-weight: 700; color: #ffffff; margin-bottom: 6px; }}
.toast-s {{ font-size: 14px; color: #c7cad1; margin-bottom: 14px; }}
.toast-b {{
  display: inline-block;
  background: #f47521;
  color: #141519;
  font-weight: 700;
  font-size: 14px;
  padding: 8px 16px;
  border-radius: 7px;
}}
.mini-badges {{
  display: flex;
  gap: 10px;
}}
.mb {{
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 14px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 700;
  color: #ffffff;
  backdrop-filter: blur(8px);
}}
</style></head>
<body>
  <div class="marquee">
    <div class="overlay"></div>
    <div class="left">
      <div class="brand">
        <img src="{ICON_DATA_URI}" alt=""/>
        <div>
          <div class="brand-kicker">For Crunchyroll</div>
          <h1>Anime Filler Skipper</h1>
        </div>
      </div>
      <div class="desc">Jump straight past pure filler arcs in a single hop — keeping Manga Canon &amp; Mixed Canon episodes intact, with one-click Watch Anyway controls.</div>
      <div class="badges">
        <span class="b orange">⚡ 1-Hop Arc Skipping</span>
        <span class="b">Per-Show Toggles</span>
        <span class="b">Zero Tracking · MIT</span>
      </div>
    </div>
    <div class="right">
      <div class="mini-badges">
        <span class="mb" style="background:rgba(34,197,94,0.25);border:1px solid #22c55e;">● CANON</span>
        <span class="mb" style="background:rgba(245,158,11,0.25);border:1px solid #f59e0b;">● MIXED CANON</span>
        <span class="mb" style="background:rgba(239,68,68,0.25);border:1px solid #ef4444;">● FILLER</span>
      </div>
      <div class="toast-card">
        <div class="toast-t">Skipped Naruto filler: Ep 143–219 (77 eps) → Ep 220</div>
        <div class="toast-s">Pure filler skipped automatically. Mixed Canon &amp; Canon episodes are kept.</div>
        <div class="toast-b">Watch Ep 143 anyway</div>
      </div>
    </div>
  </div>
</body>
</html>"""
    page.set_content(html)
    out = OUT_DIR / "promo-marquee-1400x560.png"
    page.screenshot(path=str(out))
    to_rgb_png(out, (1400, 560))


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chromium", headless=True)
        context = browser.new_context(device_scale_factor=2)
        page = context.new_page()

        render_icons(page)
        render_screenshot_1(page)
        render_screenshot_2(page)
        render_screenshot_3(page)
        render_promo_small(page)
        render_promo_marquee(page)

        browser.close()

    print("[store-assets] Generated and verified all icons, screenshots, and promo tiles:")
    for path in sorted(list(ICONS_DIR.glob("*.png")) + list(OUT_DIR.glob("*.png"))):
        im = Image.open(path)
        print(f"  - {path.relative_to(ROOT)}: {im.size[0]}x{im.size[1]} mode={im.mode} ({path.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
