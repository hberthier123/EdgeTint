# EdgeTint — digital de-mura for macOS

**Keep the monitor. Lose the pink border.**

Drag a white window from the middle of your screen to the edge. If the page turns pink, yellow or green near the bezel, changing the whole display’s white balance will shift the good pixels too. EdgeTint lets you correct just the edges, one side at a time.

[**Download for Mac →**](https://github.com/hberthier123/EdgeTint/releases/latest) · [Calibrate your display](#calibrate-your-display) · [How it works](#how-it-works)

![Illustration of the same white page before and after reducing a pink edge cast](docs/edge-tint.svg)

Originally made for a converted 27-inch iMac 5K, EdgeTint works with **external monitors and built-in Mac displays**. No specific brand, resolution, controller board or colorimeter is required. It’s a menu bar app: switch it off and you’re back to the original image.

## Pick one display

1. Download the DMG, drag **EdgeTint** into Applications and open it. The build is ad-hoc signed, not Apple-notarized. If macOS blocks it, review the source or build it yourself before using **System Settings → Privacy & Security → Open Anyway**.
2. EdgeTint remembers your display. With no saved choice, it selects a single identifiable screen running in native **5120 × 2880** mode. No 5K detected, a scaled mode, or several candidates? **Choose the screen with the tint.** Cancel to leave correction off.
3. Use **Choose Display…** in the menu bar to switch. Correction starts off at launch. If your display disconnects, EdgeTint pauses instead of moving the effect to the main screen. Mirrored screens and indistinguishable duplicates are excluded.

## Calibrate your display

Open **Adjust Edge Color…**, select **White** as the test background and turn on **Correction**. Use the center as your reference.

- **Match the color.** For pink edges, start with *iMac Pink* and adjust red and blue cut. For a green cast, reduce green. For warm yellow corners, try *Yellow*.
- **Match the shape.** Set the width to where the tint stops. Adjust the fade and corner balance. If only the left edge is affected, turn the other three down to zero.
- **Check the result.** Use **Compare** to correct just half the screen. Check gray, dark and desktop backgrounds before closing the panel. Settings save automatically and are shared when you switch displays.

## How it works

De-mura means compensating for uneven color or brightness across a panel. EdgeTint applies a manually tuned correction in software, not a factory calibration map or a firmware change. The center stays untouched.

**Auto** is the default. It chooses a light or dark correction by app and macOS appearance, without reading screen pixels. Pin a preference per app or choose **Tint**, **Balanced**, **Dim** or **Dark UI** directly.

**Adaptive** samples brightness in 46 zones around the perimeter. A dark sidebar and a white document can receive different strengths along the same edge.

**Exact** uses ScreenCaptureKit and Metal to calculate separate red, green and blue adjustments for each edge pixel in linear light. Black stays black. Fast motion can briefly show a colored fringe, and capture adds GPU work. Protected video may not be corrected.

The base app runs on macOS 11+. Adaptive and Exact need macOS 14+ and Screen Recording permission; they fall back to Auto when unavailable. Processing is local. Screenshots and screen sharing may include the correction.

**Best for a stationary edge cast.** EdgeTint cannot repair the panel, remove image retention, restore dead pixels or eliminate backlight bleed. It is not a substitute for measured color calibration.

## Build and test

Run `./build.sh` on macOS with Apple Command Line Tools for the Swift helpers. The app, DMG and ZIP are written to `dist/`. For the overlay modes alone, run `./edgetint run` or `./edgetint adjust` directly from source; `./edgetint stop` quits it.

```sh
node tests/displays.js
swift tests/exact.swift
swiftc -D TESTING packaging/edge-luma.swift tests/adaptive.swift -o build/edge-samples
build/edge-samples | node tests/adaptive.js
```

Settings and display pairing live in `~/Library/Application Support/EdgeTint/` (`config.json` and `target.json`). For optional SSH remote control and removal instructions, see the [installation guide](packaging/Read%20Me.txt).
