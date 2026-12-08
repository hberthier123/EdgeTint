# EdgeTint

A lightweight macOS menu bar app that counter-tints the pink/magenta edge glow on aging iMac 5K (and similar LCD) displays by overlaying a soft, translucent band along the screen edges. The center of the screen is never touched.

Built with JavaScript for Automation (JXA) + AppKit/CoreAnimation — **no Xcode required** to build or run.

## Features

- **Starts off by default**: launches quietly in the menu bar with no color applied until you turn it on.
- **Strength & color controls**:
  - **Overall strength** (`0%`–`300%`) master multiplier
  - **Max opacity** (`1%`–`35%`, default `6%`) hard transparency cap across all methods
  - **Red / Green / Blue cut** (`0%`–`50%`)
  - **Per-edge strength** (`Top`, `Bottom`, `Left`, `Right`, `0%`–`200%`)
- **Application methods** (all pure translucent `CAGradientLayer` overlays — no `CABackdropLayer` or blend-mode fallbacks):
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
