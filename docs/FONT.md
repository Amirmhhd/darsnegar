# Font — Vazirmatn (bundled)

DarsNegar UI typeface: **Vazirmatn**, bundled locally. No remote font
loading at runtime — no Google Fonts, no CDN, no network request for type.

## Files

| File | Size | SHA-256 |
| --- | ---: | --- |
| `extension/fonts/Vazirmatn-Variable.woff2` | 111,152 B (108.5 KiB) | `4e3fa217d38fdafc1fea4414ceb58ca5e662cf0ab5fa735a8c8c20e8b42cad92` |
| `extension/fonts/OFL.txt` | 4,391 B | `17e355067c8284f47743a1ee3b1ef7ff684ff0601eda357f9353b10b3016ab31` |

Total font payload: **111,152 B**, well under the 250 KB budget, so no
subsetting was needed. Keeping the full font preserves every OpenType
feature (GSUB/GPOS shaping for Persian/Arabic joining, ZWNJ handling)
and the full variable weight range; a subset risked breaking shaping
for a saving we did not need.

## Source and version

- Upstream: https://github.com/rastikerdar/vazirmatn (Saber Rastikerdar)
- Downloaded 2026-12-30 from
  `https://raw.githubusercontent.com/rastikerdar/vazirmatn/master/fonts/webfonts/Vazirmatn%5Bwght%5D.woff2`
  and `.../master/OFL.txt`
- Font version (name table): **Version 33.003**
- Renamed on disk from `Vazirmatn[wght].woff2` to
  `Vazirmatn-Variable.woff2` so CSS `url()` needs no bracket escaping.
  Bytes unchanged (hash above is the upstream file's hash).
- Verified: `file` reports Web Open Font Format 2; fontTools reads
  flavor `woff2`, `fvar` axis `wght 100–900` (default 400), 811 cmap
  entries. Coverage spot-checked present: full Persian alphabet incl.
  پ چ ژ گ, ZWNJ (U+200C), Persian digits ۰–۹, Latin, ASCII digits.
  Not present: ⭐ (U+2B50) and other emoji — keep emoji in the system
  fallback stack, they will render from the OS emoji font.

## License

SIL Open Font License 1.1. Full text in `extension/fonts/OFL.txt`,
shipped alongside the font as the license requires. Copyright 2015
The Vazirmatn Project Authors. OFL permits bundling/redistribution
with the license included; the font may not be sold by itself and
modified versions may not use the reserved name. We ship it unmodified.

## Side panel usage

`sidepanel.css` lives in `extension/src/sidepanel/`, the font in
`extension/fonts/`, so the relative path is `../../fonts/…`
(extension pages need no `web_accessible_resources` entry for their
own resources, and no manifest change is required for panel use):

```css
@font-face {
  font-family: "Vazirmatn";
  src: url("../../fonts/Vazirmatn-Variable.woff2") format("woff2-variations");
  font-weight: 100 900;
  font-style: normal;
  font-display: swap;
}

:root {
  --font-ui: "Vazirmatn", "Segoe UI", Tahoma, sans-serif;
}
```

Use real weights from the variable axis (400 body, 500 medium,
700 bold) instead of synthetic bold. `font-display: swap` is safe
here: the file is local, so swap is effectively instant and only
covers first paint before the panel CSS loads.

## Bridge overlay/pill (page context) — analysis, not implemented

The bridge visual renders in shadow DOM inside the class page. A
`@font-face` there pointing at the extension file requires exposing
the font to web pages:

```json
"web_accessible_resources": [{
  "resources": ["fonts/Vazirmatn-Variable.woff2"],
  "matches": ["<all_urls>"]
}]
```

plus a `chrome-extension://<id>/fonts/…` URL injected into the
shadow stylesheet. Tradeoffs:

- **Fingerprinting / presence leak.** Any site can probe that URL
  (load success/failure, timing) and detect DarsNegar is installed,
  on every site, even when the bridge is off and recording never
  started. For an extension whose privacy story is "invisible unless
  you invoke it on this tab", that is a real regression: class
  platforms/proctoring could enumerate it.
- **Permission surface.** `<all_urls>` in `web_accessible_resources`
  is exactly the broad-match pattern the any-site design avoided
  everywhere else; store review will ask why.
- Alternatives: (a) system font stack in the bridge visual
  (`"Segoe UI", Tahoma, sans-serif` — Tahoma renders Persian
  acceptably on Windows); (b) SW fetches the bundled woff2 and sends
  the bytes over the existing bridge port, content script registers
  it via `new FontFace(...)` + `document.fonts.add()` — no WAR, no
  probeable URL, but 111 KB over the port per injection and the
  rendered overlay still visually fingerprints the extension while
  visible; (c) base64 data-URI inside `bridge.js` (~148 KB of
  base64 in every injection) — rejected, bloat.

**Recommendation:** ship the redesign with Vazirmatn in the side
panel (zero manifest change, zero exposure) and keep the bridge
pill/overlay on the system stack. Revisit option (b) only if Amir
finds the overlay typography noticeably worse in real classes;
never option WAR/`<all_urls>`.

## Manifest needs (for the manifest owner)

- Side panel font: **none**.
- Bridge font via web-accessible resource: **not recommended** (above).
- Note for packaging: `extension/fonts/*` are new files — include
  them in the release zip and in the GitHub push file list. The
  woff2 is binary; like the WASM/icons it cannot go through the
  text-only snapshot push and needs the signed-in web upload route.
