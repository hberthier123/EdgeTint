# EdgeTint

A lightweight macOS menu bar app that counter-tints the pink/magenta edge glow on aging iMac 5K (and similar LCD) displays by overlaying a soft, translucent band along the screen edges. The center of the screen is never touched.

Built with JavaScript for Automation (JXA) + AppKit/CoreAnimation — **no Xcode required** to build or run.

## Features

- **Starts off by default**: launches quietly in the menu bar with no color applied until you turn it on.
- **Strength & color controls**:
  - **Color presets** (`iMac Pink`, `Warm Pink`, `Magenta`, `Yellow`) plus **Red / Green / Blue cut** (`0%`–`50%`)
  - **Overall strength** (`0%`–`300%`) master multiplier
  - **Max opacity** (`1%`–`35%`, default `8%`) smooth peak transparency cap across all methods (scales the curve cleanly with no flat-band clipping)
  - **Per-edge strength** (`Top`, `Bottom`, `Left`, `Right`, `0%`–`200%`)
- **Seamless non-overlapping corners**:
  - Left and right strips sit strictly between top and bottom (zero overlapping windows), while top and bottom render Display P3 2D textures with radial quarter-circle corner blending (zero corner doubling).
  - **Corner balance** (`50%`–`150%`, default `100%`) to match or fine-tune corner strength relative to straight edges.
- **Application methods** (all pure translucent Display P3 layers — no `CABackdropLayer` or blend-mode fallbacks):
  - **Adaptive** (opt-in, requires one-time Screen Recording permission): runs a tiny ~80 KB `edge-luma` helper (`SCScreenshotManager`, 64×36 sample every 0.8s, `<0.2%` CPU) that measures each edge's real brightness independently and smoothly blends between **Smooth Tint** on bright pages and **Dark UI** on dark areas—even per edge (e.g. dark sidebar + white page). Falls back to **Auto** if permission is not granted.
  - **Auto** (default, zero permissions): switches automatically per frontmost app with a smooth cross-fade — uses **Smooth Tint** for browsers (Chrome, Safari, Brave, Arc, Firefox, Edge, Dia, Orion, Vivaldi, Zen, etc.) and Light Mode apps, and **Dark UI** for dark-first apps and Dark Mode apps. Includes 1-click per-app Bright/Dark pinning in the menu bar.
  - **Tint**: pure counter-color (best on white/light UI)
  - **Balanced**: softer counter-color for mixed light/dark UI
  - **Dim**: darkens edge brightness while countering pink
  - **Dark UI**: subtle edge vignette that avoids lifting dark backgrounds
- **Band & falloff**: adjustable **Width** (`cm`), **Falloff** curve, and **Falloff shape** (`Smooth`, `Linear`, `Tight`, `Broad`).
- **Calibration tools**: A/B toggle, `Exaggerate ×4` sanity check, left/right half **Compare** mode, and optional **Test background** (`White`, `Light`, `Mid`, `Dark`, `Black`, or `Desktop`).
- **Remote control (optional)**: control another Mac's EdgeTint over SSH via `config.json`.

## Build & Install

Requires macOS 11+ (uses only built-in `osacompile`, `sips`, `iconutil`, `codesign`, and `hdiutil`):

```zsh
./build.sh
```

This creates `dist/EdgeTint.app`, `dist/EdgeTint-<version>.dmg`, and `dist/EdgeTint-<version>.zip`. Drag `EdgeTint.app` into `/Applications` and launch it.

Or run directly from source without building an app bundle:

```zsh
./edgetint run      # start in menu bar
./edgetint adjust   # start with calibration panel open
./edgetint stop     # stop
```

## Configuration

Settings are saved automatically to:

```
~/Library/Application Support/EdgeTint/config.json
```
