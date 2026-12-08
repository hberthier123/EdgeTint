// Draws the EdgeTint app icon (1024x1024 PNG): a display whose left half still has
// the pink edge glow and whose right half is clean, split down the middle.
// Usage: osascript -l JavaScript make-icon.js /path/to/icon_1024.png

ObjC.import('Cocoa');

function rgb(r, g, b, a) { return $.NSColor.colorWithCalibratedRedGreenBlueAlpha(r / 255, g / 255, b / 255, a === undefined ? 1 : a); }
function rect(x, y, w, h) { return $.NSMakeRect(x, y, w, h); }
function rounded(x, y, w, h, r) { return $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius(rect(x, y, w, h), r, r); }

function run(argv) {
  var out = argv[0], S = 1024;
  var rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, S, S, 8, 4, true, false, 'NSCalibratedRGBColorSpace', 0, 0);
  rep.setSize($.NSMakeSize(S, S));
  var ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext(ctx);

  // Icon body with a soft drop shadow (macOS icon grid: 824pt body inside 1024).
  var body = rounded(100, 100, 824, 824, 185);
  $.NSGraphicsContext.saveGraphicsState;
  var sh = $.NSShadow.alloc.init;
  sh.setShadowBlurRadius(28); sh.setShadowOffset($.NSMakeSize(0, -12)); sh.setShadowColor(rgb(0, 0, 0, 0.35));
  sh.set;
  rgb(40, 44, 52).setFill; body.fill;
  $.NSGraphicsContext.restoreGraphicsState;
  $.NSGradient.alloc.initWithStartingColorEndingColor(rgb(29, 32, 39), rgb(62, 67, 79)).drawInBezierPathAngle(body, 90);

  // Stand.
  rgb(132, 138, 150).setFill;
  $.NSBezierPath.fillRect(rect(474, 196, 76, 60));
  rounded(384, 176, 256, 26, 13).fill;

  // Screen.
  var sx = 168, sy = 252, sw = 688, sh2 = 520;
  var screen = rounded(sx, sy, sw, sh2, 34);
  rgb(246, 247, 249).setFill; screen.fill;

  // Pink edge glow, left half only (the "uncorrected" side).
  var band = 120;
  var pink = $.NSGradient.alloc.initWithStartingColorEndingColor(rgb(255, 84, 168, 0.85), rgb(255, 84, 168, 0));
  $.NSGraphicsContext.saveGraphicsState;
  screen.addClip;
  $.NSBezierPath.clipRect(rect(sx, sy, sw / 2, sh2));
  pink.drawInRectAngle(rect(sx, sy, band, sh2), 0);                 // left edge
  pink.drawInRectAngle(rect(sx, sy + sh2 - band, sw, band), 270);   // top edge
  pink.drawInRectAngle(rect(sx, sy, sw, band), 90);                 // bottom edge
  $.NSGraphicsContext.restoreGraphicsState;

  // Split line.
  rgb(150, 156, 168).setFill;
  $.NSBezierPath.fillRect(rect(sx + sw / 2 - 3, sy, 6, sh2));

  // Thin bezel line around the screen.
  rgb(12, 14, 18, 0.55).setStroke;
  screen.setLineWidth(6); screen.stroke;

  ctx.flushGraphics;
  $.NSGraphicsContext.restoreGraphicsState;
  var png = rep.representationUsingTypeProperties(4, $({}));
  if (!png.writeToFileAtomically(out, true)) throw new Error('could not write ' + out);
  return 'wrote ' + out;
}
