// EdgeTint: digital edge de-mura for the selected display by
// scaling down red/blue (or any channel) in a soft band along the screen edges.
//
// Run with:  osascript -l JavaScript edgetint.js [run|calibrate|selftest|login-on|login-off]
//   run        menu bar icon + correction (what the login item uses)
//   calibrate  same, and opens the slider panel right away
//   remote-get              print the settings of the EdgeTint this copy controls
//   remote-set '{"widthCm":3}'   change some of them (same keys as config.json; also "exaggerate" and
//                           "compare", which last 20 s from the command line)
//
// Remote control: when the iMac is only a display for another Mac, its own menu bar and pointer are out of reach.
// A copy of EdgeTint on the other Mac whose config.json has
//     "remote": { "ssh": ["-F", "/path/to/ssh_config", "imac"], "screen": "DualScreen" }
// draws nothing itself: its menu and slider panel edit the iMac's settings instead. It reads them with
// `ssh ... cat config.json` and writes every change to control.json beside it; the iMac's copy looks at that file
// a few times a second, applies it and saves it as its own settings. ssh is the whole transport (key login, no
// password prompt: BatchMode), so the iMac listens on nothing new. "screen" names the display the test
// backgrounds go on (the one the iMac is showing); without it they go on the main display.
//
// Handover: the DualScreen viewer on this iMac can apply the same correction in its own renderer while its picture
// fills the screen, which spares the window server the four backdrop windows on every frame it shows. The viewer
// touches handover-request (beside config.json) once a second. While that file is under 2.5 s old and nothing here
// is being calibrated or compared, EdgeTint hides its windows and writes handover.json once a second: the screen
// size and band width in points and, per edge, the 16 gradient colours it would have drawn. The viewer applies them
// only while handover.json is fresh. When the requests stop, the windows come back.
//
// Exact: the edge-exact helper (packaging/edge-exact.swift) samples the edge bands and draws just the correction
// in four edge windows of its own. It calculates the edge gains in linear light. EdgeTint writes what it would draw to
// exact.json (the same per-edge gradients as handover.json, plus on/off and the compare half), hides its own edge
// windows while the helper runs, and shows them again (as Auto) when the helper can't run.
//
// JXA notes: ObjC.registerSubclass hangs on this machine, so menu items target an
// NSMutableArray with action addObject: (each click appends the clicked item) and a
// timer polls it. NSInteger values come back as strings, so they go through Number().

ObjC.import('Cocoa');
ObjC.import('QuartzCore');
ObjC.import('CoreGraphics');

var VERSION = '2.0.0';
var BUNDLE = $.NSBundle.mainBundle;
var IS_APP = /\.app$/.test(ObjC.unwrap(BUNDLE.bundlePath)); // packaged applet vs. `osascript edgetint.js`
var HOME = ObjC.unwrap($.NSHomeDirectory());
var CFG_DIR = HOME + '/Library/Application Support/EdgeTint';
var CFG_PATH = CFG_DIR + '/config.json';
var LOG_PATH = CFG_DIR + '/edgetint.log';
var CONTROL_PATH = CFG_DIR + '/control.json';   // written by a controlling copy on another Mac (see header)
var LUMA_PATH = CFG_DIR + '/luma.json';         // written by edge-luma helper in Adaptive mode
var HANDOVER_REQUEST = CFG_DIR + '/handover-request', HANDOVER_PATH = CFG_DIR + '/handover.json'; // see header
var EXACT_PATH = CFG_DIR + '/exact.json', EXACT_STATUS_PATH = CFG_DIR + '/exact-status.json'; // Exact (see header)
var AGENT_LABEL = 'local.edgetint';
var AGENT_PATH = HOME + '/Library/LaunchAgents/' + AGENT_LABEL + '.plist';

// The correction windows sit at the highest level the window server accepts (INT32_MAX), so they stay above
// kiosk / full-screen apps that raise their own window to CGShieldingWindowLevel (2147483628) or the
// maximum window level (2147483631). With canJoinAllSpaces + fullScreenAuxiliary (see makeEdge) they also
// follow native full-screen Spaces. The calibration windows stay far below.
var LEVEL_OVERLAY = 2147483647, LEVEL_PANEL = 1990, LEVEL_BG = 1980;
var EDGE_NAMES = ['top', 'bottom', 'left', 'right'];
var METHODS = ['Tint', 'Balanced', 'Dim', 'Dark UI', 'Auto', 'Adaptive', 'Exact'];
var BROWSER_BUNDLES = {
  'com.apple.Safari': 1, 'com.apple.SafariTechnologyPreview': 1,
  'com.google.Chrome': 1, 'com.google.Chrome.canary': 1, 'com.google.Chrome.beta': 1,
  'com.brave.Browser': 1, 'com.brave.Browser.beta': 1, 'com.brave.Browser.nightly': 1,
  'company.thebrowser.Browser': 1, 'company.thebrowser.dia': 1,
  'org.mozilla.firefox': 1, 'org.mozilla.firefoxdeveloperedition': 1, 'org.mozilla.nightly': 1,
  'com.microsoft.edgemac': 1, 'com.kagi.kagimacOS': 1,
  'com.operasoftware.Opera': 1, 'com.operasoftware.OperaGX': 1,
  'com.vivaldi.Vivaldi': 1, 'app.zen-browser.zen': 1, 'org.chromium.Chromium': 1
};
var DARK_APP_BUNDLES = {
  'com.spotify.client': 1, 'com.apple.Terminal': 1, 'com.googlecode.iterm2': 1,
  'com.mitchellh.ghostty': 1, 'dev.warp.Warp-Stable': 1, 'org.alacritty': 1, 'net.kovidgoyal.kitty': 1,
  'com.microsoft.VSCode': 1, 'com.microsoft.VSCodeInsiders': 1,
  'com.todesktop.230313mzl4w4u92': 1, 'dev.zed.Zed': 1, 'com.apple.dt.Xcode': 1,
  'com.hnc.Discord': 1, 'com.obsproject.obs-studio': 1, 'com.valvesoftware.steam': 1,
  'com.blackmagic-design.DaVinciResolve': 1, 'com.apple.FinalCut': 1, 'com.apple.logic10': 1,
  'org.blenderfoundation.blender': 1
};
var FALLOFFS = ['Smooth', 'Linear', 'Tight', 'Broad'];
var PRESETS = [
  ['iMac Pink', { r: 0.10, g: 0.00, b: 0.06 }],
  ['Warm Pink', { r: 0.12, g: 0.00, b: 0.03 }],
  ['Magenta',   { r: 0.10, g: 0.00, b: 0.10 }],
  ['Yellow',    { r: 0.08, g: 0.08, b: 0.00 }]
];
var BACKGROUNDS = [['White', 1.0], ['Light', 0.85], ['Mid', 0.6], ['Dark', 0.3], ['Black', 0.0], ['Desktop', -1]];
var COMPARE_LABELS = ['Whole screen', 'Left half only', 'Right half only'];
var MENU = { TOGGLE: 1, ADJUST: 2, CMP_LEFT: 3, CMP_RIGHT: 4, LOGIN: 5, QUIT: 6, APP_BRIGHT: 7, APP_DARK: 8, DISPLAY: 9 };

var DEFAULTS = {
  cut: { r: 0.10, g: 0.0, b: 0.06 },    // how much of each channel to remove at the very edge
  strength: 1.0,                        // master strength multiplier across all edges
  maxAlpha: 0.08,                       // smooth peak opacity cap (hard-capped at 0.35 so edges can never turn opaque)
  widthCm: 2.5,                         // band width
  curve: 1.0,                           // falloff shape (higher = hugs the edge more)
  falloff: 0,                           // 0 Smooth, 1 Linear, 2 Tight, 3 Broad
  corner: 1.0,                          // corner strength multiplier (1.0 = seamless, zero doubling)
  edge: { top: 1, bottom: 1, left: 1, right: 1 },
  method: 4,                            // 0 Tint, 1 Balanced, 2 Dim, 3 Dark UI, 4 Auto (per-app + system appearance),
                                        // 5 Adaptive (samples the edges), 6 Exact (corrected copy of the screen)
  enabled: true,
  backdropScale: 1.0
};

// ---------- utils ----------
var logLines = [];
function log(s) {
  logLines.push(new Date().toISOString() + ' ' + s);
  if (logLines.length > 200) logLines.shift();
  try { ensureDir(); $(logLines.join('\n') + '\n').writeToFileAtomicallyEncodingError(LOG_PATH, true, 4, null); } catch (e) {}
}
function ensureDir() { $.NSFileManager.defaultManager.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(CFG_DIR, true, $(), null); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function merge(d, c) {
  var o = clone(d);
  for (var k in c) {
    if (o[k] !== null && typeof o[k] === 'object' && c[k] !== null && typeof c[k] === 'object') { for (var j in c[k]) o[k][j] = c[k][j]; }
    else o[k] = c[k];
  }
  return o;
}
// Settings from any source (file, another Mac) brought into the ranges the sliders allow. "remote" is never part
// of the settings themselves: it says which EdgeTint this copy controls and stays on this Mac.
function sanitize(raw) {
  var c = merge(DEFAULTS, raw || {});
  delete c.remote;
  function num(v, lo, hi, d) { v = Number(v); return isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; }
  ['r', 'g', 'b'].forEach(function (k) { c.cut[k] = num(c.cut[k], 0, 1, DEFAULTS.cut[k]); });
  c.strength = num(c.strength, 0, 3, DEFAULTS.strength);
  c.maxAlpha = num(c.maxAlpha, 0.01, 0.35, DEFAULTS.maxAlpha);
  c.widthCm = num(c.widthCm, 0.2, 10, DEFAULTS.widthCm);
  c.curve = num(c.curve, 0.1, 5, DEFAULTS.curve);
  c.falloff = num(c.falloff, 0, FALLOFFS.length - 1, DEFAULTS.falloff) | 0;
  c.corner = num(c.corner, 0.5, 1.5, DEFAULTS.corner);
  EDGE_NAMES.forEach(function (n) { c.edge[n] = num(c.edge[n], 0, 3, 1); });
  c.method = num(c.method, 0, METHODS.length - 1, DEFAULTS.method) | 0;
  if (raw && raw.appMethods && typeof raw.appMethods === 'object') {
    c.appMethods = {};
    for (var bid in raw.appMethods) {
      var mv = num(raw.appMethods[bid], 0, 3, -1) | 0;
      if (mv >= 0) c.appMethods[bid] = mv;
    }
  } else {
    delete c.appMethods;
  }
  c.backdropScale = num(c.backdropScale, 0.05, 1, 1);
  c.enabled = c.enabled !== false;
  return c;
}
function loadCfg() {
  try {
    var s = $.NSString.stringWithContentsOfFileEncodingError(CFG_PATH, 4, null);
    if (!s.isNil()) {
      var raw = JSON.parse(ObjC.unwrap(s));
      if (raw.remote && raw.remote.ssh && raw.remote.ssh.length) remote = raw.remote;
      return sanitize(raw);
    }
  } catch (e) { log('loadCfg: ' + e); }
  return clone(DEFAULTS);
}
function saveCfg(c) {
  try {
    var o = clone(c);
    if (remote) o.remote = remote;
    ensureDir(); $(JSON.stringify(o, null, 2)).writeToFileAtomicallyEncodingError(CFG_PATH, true, 4, null);
  } catch (e) { log('saveCfg: ' + e); }
}
function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
// .CGColor through the JXA bridge yields a boxed pointer CA ignores; performSelector returns the real CGColor.
function p3(r, g, b, a) { return $.NSColor.colorWithDisplayP3RedGreenBlueAlpha(r, g, b, a).performSelector('CGColor'); }
function cgArray(list) { var a = $.NSMutableArray.array; list.forEach(function (c) { a.addObject(c); }); return a; }
function withoutAnimation(fn) { $.CATransaction.begin; $.CATransaction.setDisableActions(true); try { fn(); } finally { $.CATransaction.commit; } }
// Local pairing is separate from calibration presets and remote control writes.
var target = null, screenObserver = null;
function readPairing() {
  try { return JSON.parse(ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(CFG_DIR + '/target.json', 4, null))); }
  catch (e) { return null; }
}
var pairing = readPairing();
function selectTarget(list, pin) {
  if (!pin || !pin.uuid) return null;
  var matches = list.filter(function (d) {
    return !!d.internal === !!pin.internal && d.vendor === pin.vendor && d.model === pin.model && d.serial === pin.serial;
  });
  // Serial-less boards may expose identical EDIDs. Never break a tie by screen order.
  var d = matches[0];
  return matches.length === 1 && d.uuid === pin.uuid && d.active && !d.mirrored ? d : null;
}
function displayPin(d) {
  return { uuid: d.uuid, vendor: d.vendor, model: d.model, serial: d.serial, internal: !!d.internal };
}
function automaticDisplay(list) {
  var five = list.filter(function (d) {
    return d.nativeMode && Math.max(d.pw, d.ph) === 5120 && Math.min(d.pw, d.ph) === 2880;
  });
  return five.length === 1 ? selectTarget(list, displayPin(five[0])) : null;
}
function displayDialog(options) {
  var alert = $.NSAlert.alloc.init;
  alert.setMessageText('Which display has tinted edges?');
  alert.setInformativeText('EdgeTint corrects one display at a time. Choose the affected screen, then adjust its edge color.');
  var picker = $.NSPopUpButton.alloc.initWithFramePullsDown($.NSMakeRect(0, 0, 360, 28), false);
  options.forEach(function (d, i) {
    picker.addItemWithTitle((i + 1) + '. ' + d.name + ' — ' + d.pw + ' × ' + d.ph + (d.internal ? ' (built-in)' : '') + (d.main ? ' (main)' : ''));
    if (target && target.id === d.id) picker.selectItemAtIndex(i);
  });
  alert.setAccessoryView(picker);
  alert.addButtonWithTitle('Use Display'); alert.addButtonWithTitle('Cancel');
  return alert;
}
function chooseDisplay(automatic) {
  var list = displayList(true), d = automatic && !pairing ? automaticDisplay(list) : null;
  if (!d) {
    var options = list.filter(function (item) { return !!selectTarget(list, displayPin(item)); });
    app.activateIgnoringOtherApps(true);
    if (!options.length) {
      var warning = $.NSAlert.alloc.init;
      warning.setMessageText('No unique display available');
      warning.setInformativeText('Turn off mirroring or disconnect duplicate displays, then use Choose Display… in the EdgeTint menu.');
      warning.runModal;
      return false;
    }
    var alert = displayDialog(options);
    if (Number(alert.runModal) !== 1000) return false;
    d = options[Number(alert.accessoryView.indexOfSelectedItem)];
  }
  var pin = displayPin(d);
  if (!selectTarget(displayList(), pin)) return false; // unplugged while the dialog was open
  ensureDir();
  if (!$(JSON.stringify(pin)).writeToFileAtomicallyEncodingError(CFG_DIR + '/target.json', true, 4, null)) {
    log('Could not save display selection'); return false;
  }
  pairing = pin;
  return true;
}
function displayList(details) {
  var screens = $.NSScreen.screens, list = [];
  for (var i = 0; i < screens.count; i++) {
    var s = screens.objectAtIndex(i), id = Number(s.deviceDescription.objectForKey('NSScreenNumber').unsignedIntValue);
    var f = s.frame, uuid = ObjC.unwrap(ObjC.castRefToObject($.CFUUIDCreateString(null, $.CGDisplayCreateUUIDFromDisplayID(id))));
    var mode = details ? $.CGDisplayCopyDisplayMode(id) : null;
    list.push({ name: ObjC.unwrap(s.localizedName), main: i === 0,
      pw: mode ? Number($.CGDisplayModeGetPixelWidth(mode)) : 0, ph: mode ? Number($.CGDisplayModeGetPixelHeight(mode)) : 0,
      nativeMode: !!(mode && ($.CGDisplayModeGetIOFlags(mode) & 0x02000000)), // kDisplayModeNativeFlag, not a scaled framebuffer
      id: id, uuid: uuid, screen: s, vendor: Number($.CGDisplayVendorNumber(id)), model: Number($.CGDisplayModelNumber(id)),
      serial: Number($.CGDisplaySerialNumber(id)), internal: !!$.CGDisplayIsBuiltin(id), active: !!$.CGDisplayIsActive(id),
      mirrored: !!($.CGDisplayIsInMirrorSet(id) || $.CGDisplayIsInHWMirrorSet(id)),
      key: [uuid, id, f.origin.x, f.origin.y, f.size.width, f.size.height, s.backingScaleFactor].join(',') });
  }
  return list;
}
function refreshTarget(force) {
  if (remote) return;
  var next = null;
  try { next = selectTarget(displayList(), pairing); } catch (e) { log('display lookup: ' + e); }
  if (!force && (next ? next.key : '') === (target ? target.key : '')) return;
  target = next;
  EDGE_NAMES.forEach(function (n) { edges[n].win.orderOut(null); });
  if (bgWin) bgWin.orderOut(null);
  lastBg = -1;
  stopLumaHelper(); stopExactHelper();
  if (handedOver) { handedOver = false; endHandover(); }
  if (!target && calibrating) { panel.orderOut(null); endCalibration(); }
  layout(); applyAll(); updateMenuState();
  log(target ? 'display ' + target.key : 'paused: no unique unmirrored display');
}
// Where the calibration backgrounds go: on a controlling copy, the display the remote screen is showing.
function panelScreen() {
  if (remote && remote.screen) {
    var all = $.NSScreen.screens;
    for (var i = 0; i < Number(all.count); i++) {
      var sc = all.objectAtIndex(i);
      if (ObjC.unwrap(sc.localizedName).indexOf(remote.screen) >= 0) return sc;
    }
  }
  return remote ? $.NSScreen.screens.firstObject : target && target.screen;
}
function ptPerCm(screen) {
  var mm = 0;
  try {
    var did = screen.deviceDescription.objectForKey('NSScreenNumber').unsignedIntValue;
    mm = $.CGDisplayScreenSize(did).width;
  } catch (e) {}
  if (!(mm > 100)) mm = 597.7; // 27" 16:9 panel width
  return screen.frame.size.width / (mm / 10);
}
function findBackdrop(layer) {
  if (!layer || layer.isNil()) return null;
  if (ObjC.unwrap(layer.className).indexOf('Backdrop') >= 0) return layer;
  var subs = layer.sublayers; if (subs.isNil()) return null;
  for (var i = 0; i < Number(subs.count); i++) { var r = findBackdrop(subs.objectAtIndex(i)); if (r) return r; }
  return null;
}
function scriptPath() {
  var args = $.NSProcessInfo.processInfo.arguments;
  for (var i = 0; i < Number(args.count); i++) {
    var a = ObjC.unwrap(args.objectAtIndex(i));
    if (/\.js$/.test(a)) return a.charAt(0) === '/' ? a : ObjC.unwrap($.NSFileManager.defaultManager.currentDirectoryPath) + '/' + a;
  }
  return HOME + '/EdgeTint/edgetint.js';
}

// ---------- state ----------
var app = $.NSApplication.sharedApplication;
var remote = null;        // set by loadCfg on a copy that controls another Mac's EdgeTint; cfg is then that Mac's settings
var cfg = loadCfg();
var exaggerate = false;   // transient: ×4 sanity check while calibrating
var compare = 0;          // transient: 0 whole screen, 1 left half only, 2 right half only
var edges = {};
var bgWin = null, panel = null, ui = {};
var calibrating = false;
var handedOver = false, handoverWritten = 0; // the DualScreen viewer draws the correction (see header)

var lastFrontBundle = '', lastFrontName = '', lastAutoMethod = 1;
var lumaTask = null, lumaSeen = 0, lumaMissing = false;
var lumaState = { ok: false, permission: true };
var exactTask = null, exactStopping = null, exactStarted = 0, exactRetryAt = 0, exactFails = 0, exactStatusSeen = 0, exactWritten = '', exactWasActive = false;
var exactState = { ok: false, permission: true, missing: false };
var edgeTone = { top: [], bottom: [], left: [], right: [] };
var statusItem = null, menu = null, menuItems = {};
var clicks = $.NSMutableArray.array;
var timer = null;

var screenGeom = { X: 0, Y: 0, W: 2560, H: 1440, w: 94, tx: 0, tw: 2560 };

function isSystemDark() {
  var style = $.NSUserDefaults.standardUserDefaults.stringForKey('AppleInterfaceStyle');
  return !style.isNil() && ObjC.unwrap(style) === 'Dark';
}
function frontmostAppInfo() {
  try {
    var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!front || front.isNil()) return null;
    var bid = front.bundleIdentifier;
    var nm = front.localizedName;
    return {
      bid: (!bid || bid.isNil()) ? '' : ObjC.unwrap(bid),
      name: (!nm || nm.isNil()) ? '' : ObjC.unwrap(nm)
    };
  } catch (e) { return null; }
}
function detectAutoMethod() {
  var info = frontmostAppInfo();
  // Keep previous app when focusing EdgeTint's own Adjust panel
  if (info && info.bid && info.bid !== 'app.edgetint.EdgeTint' && info.bid !== 'com.apple.ScriptEditor.id.EdgeTint') {
    lastFrontBundle = info.bid;
    lastFrontName = info.name || info.bid;
  }
  var cur = lastFrontBundle;
  if (cfg.appMethods && cur && cfg.appMethods[cur] !== undefined) return cfg.appMethods[cur];
  if (cur && BROWSER_BUNDLES[cur]) return 0;      // Browsers -> Smooth Tint (independent of system mode)
  if (cur && DARK_APP_BUNDLES[cur]) return 3;     // Known dark-first apps -> Dark UI
  return isSystemDark() ? 3 : 0;                  // Other apps -> Dark UI in Dark Mode, Smooth Tint in Light Mode
}
// Auto, and Adaptive or Exact while their helper can't run: the edge windows follow the front app.
function autoFallback() {
  return cfg.method === 4 || (cfg.method === 5 && !lumaState.ok) || (cfg.method === 6 && !exactActive());
}
function effectiveMethod() {
  if (autoFallback()) {
    lastAutoMethod = detectAutoMethod();
    return lastAutoMethod;
  }
  return cfg.method;
}
function effectiveFalloff() {
  // In Auto/Adaptive mode, bright edges always use Smooth falloff
  if (cfg.method === 4 && effectiveMethod() === 0) return 0;
  if (cfg.method === 5 && lumaState.ok) return 0;
  return cfg.falloff;
}
function helperPath(name) {
  if (IS_APP) {
    var p = ObjC.unwrap(BUNDLE.resourcePath) + '/' + name;
    if ($.NSFileManager.defaultManager.isExecutableFileAtPath(p)) return p;
  }
  var dev = HOME + '/EdgeTint/build/' + name;
  if ($.NSFileManager.defaultManager.isExecutableFileAtPath(dev)) return dev;
  return null;
}
function lumaHelperPath() { return helperPath('edge-luma'); }
// A tint scaled by the local gray value cancels the overlay's darkening
// of uncut channels. A black patch contributes no added color.
function toneAt(samples, position) {
  var x = Math.max(0, Math.min(samples.length - 1, position * samples.length - 0.5));
  var i = Math.floor(x), t = x - i;
  if (!t) return samples[i];
  return samples[i] + (samples[i + 1] - samples[i]) * t * t * (3 - 2 * t);
}

function updateZones(o) {
  var dirty = {}, next = {};
  for (var i = 0; i < EDGE_NAMES.length; i++) {
    var name = EDGE_NAMES[i], values = o[name], prev = edgeTone[name];
    if (!Array.isArray(values) || values.length !== (i < 2 ? 16 : 9)) return null;
    next[name] = [];
    for (var j = 0; j < values.length; j++) {
      var v = values[j];
      if (typeof v !== 'number' || !(v >= 0 && v <= 1)) return null;
      if (prev.length && Math.abs(v - prev[j]) < 0.03) v = prev[j];
      next[name].push(v);
      if (v === prev[j]) continue;
      dirty[name] = true;
      // The horizontal strips also draw the ends of each side.
      if (i >= 2) {
        var end = screenGeom.w / screenGeom.H * values.length + 0.5;
        if (j < end) dirty.top = true;
        if (values.length - 1 - j < end) dirty.bottom = true;
      }
    }
  }
  edgeTone = next;
  return dirty;
}
function stopLumaHelper() {
  if (lumaTask) {
    try { if (lumaTask.isRunning) lumaTask.terminate; } catch (e) {}
    lumaTask = null;
  }
}
function syncLumaHelper() {
  var wanted = !!target && !remote && cfg.enabled && !handedOver && cfg.method === 5;
  if (!wanted) { stopLumaHelper(); return; }
  if (lumaTask && lumaTask.isRunning) return;
  var bin = lumaHelperPath();
  if (!bin) { lumaMissing = true; lumaState.ok = false; return; }
  lumaMissing = false;
  try {
    ensureDir();
    var t = $.NSTask.alloc.init;
    t.setLaunchPath(bin);
    t.setArguments($(['--display', String(target.id), '--uuid', target.uuid, '--interval', '150', '--out', LUMA_PATH]));
    t.setStandardOutput($.NSFileHandle.fileHandleWithNullDevice);
    t.setStandardError($.NSFileHandle.fileHandleWithNullDevice);
    t.launch;
    lumaTask = t;
  } catch (e) { log('edge-luma: ' + e); lumaTask = null; }
}
function pollLuma() {
  syncLumaHelper();
  if (!target || cfg.method !== 5 || !cfg.enabled || remote || handedOver) return;
  var a = $.NSFileManager.defaultManager.attributesOfItemAtPathError(LUMA_PATH, null);
  if (a.isNil()) return;
  var d = a.objectForKey('NSFileModificationDate');
  var st = d.isNil() ? 0 : Number(d.timeIntervalSince1970);
  if (!st || st === lumaSeen) return;
  lumaSeen = st;
  try {
    var txt = $.NSString.stringWithContentsOfFileEncodingError(LUMA_PATH, 4, null);
    if (txt.isNil()) return;
    var o = JSON.parse(ObjC.unwrap(txt));
    if (o.ok) {
      var dirty = updateZones(o);
      if (!dirty) return;
      var wasOk = lumaState.ok;
      lumaState.ok = true; lumaState.permission = true;
      if (!wasOk || Object.keys(dirty).length) crossfadeEdges(wasOk ? dirty : null);
      if (!wasOk) updateMenuState();
    } else if (o.permission === false) {
      var changedPerm = lumaState.permission !== false || lumaState.ok;
      lumaState.ok = false; lumaState.permission = false;
      if (changedPerm) { crossfadeEdges(); updateMenuState(); }
    }
  } catch (e) {}
}
function crossfadeEdges(dirty) {
  $.CATransaction.begin;
  $.CATransaction.setAnimationDuration(0.12);
  try {
    EDGE_NAMES.forEach(function (n) {
      var e = edges[n];
      if ((!dirty || dirty[n]) && edgeActive(n) && e.win.isVisible) configureEdge(e);
    });
  } finally { $.CATransaction.commit; }
}
// ---------- Exact (see header) ----------
// The helper runs while Exact is on (and while the panel is open, so its A/B checkbox switches at once). Its window
// stands in for the edge windows from the moment it starts, unless an earlier run failed: then from its first frame.
function exactWanted() { return !!target && !remote && cfg.method === 6 && !handedOver && (cfg.enabled || calibrating); }
function exactActive() {
  if (cfg.method !== 6 || !exactTask || !exactTask.isRunning) return false;
  return exactState.ok || (exactFails === 0 && Date.now() - exactStarted < 3000);
}
function r5(v) { return Math.round(v * 100000) / 100000; }
function writeExactState(force) {
  if (!force && !exactTask) return;
  var g = screenGeom;
  var o = { on: !!cfg.enabled, screen: [Number(g.W), Number(g.H)], widthPt: Number(g.w), corner: cfg.corner,
            compare: compare, band: [Number(g.tx) - Number(g.X), Number(g.tw)], edges: {} };
  EDGE_NAMES.forEach(function (n) { o.edges[n] = profile(cfg.edge[n]).map(function (p) { return [r5(p.r), r5(p.g), r5(p.b)]; }); });
  var s = JSON.stringify(o);
  if (s === exactWritten && !force) return;
  exactWritten = s;
  try { ensureDir(); $(s).writeToFileAtomicallyEncodingError(EXACT_PATH, true, 4, null); } catch (e) { log('exact.json: ' + e); }
}
function readExactStatus() {
  try {
    var txt = $.NSString.stringWithContentsOfFileEncodingError(EXACT_STATUS_PATH, 4, null);
    return txt.isNil() ? null : JSON.parse(ObjC.unwrap(txt));
  } catch (e) { return null; }
}
function stopExactHelper() {
  if (exactTask) {
    try { if (exactTask.isRunning) { exactTask.terminate; exactStopping = exactTask; } } catch (e) {}
    exactTask = null;
  }
  exactState.ok = false;
}
function startExactHelper() {
  var bin = helperPath('edge-exact');
  exactState.missing = !bin;
  if (!bin) return;
  try {
    writeExactState(true); // what to draw is on disk before the helper looks
    var t = $.NSTask.alloc.init;
    t.setLaunchPath(bin);
    t.setArguments($(['--display', String(target.id), '--uuid', target.uuid, '--state', EXACT_PATH, '--status', EXACT_STATUS_PATH]));
    t.setStandardOutput($.NSFileHandle.fileHandleWithNullDevice);
    t.setStandardError($.NSFileHandle.fileHandleWithNullDevice);
    t.launch;
    exactTask = t; exactStarted = Date.now(); exactState.ok = false;
  } catch (e) { log('edge-exact: ' + e); exactTask = null; exactRetryAt = Date.now() + 60000; }
}
// Starts, restarts and stops the helper, and keeps exact.json current. Exit 0 is a clean stop (the screen layout
// changed): start again now. Exit 2 is no Screen Recording permission: look again every 10 s. An error after a good
// run (macOS cut the capture off) restarts it at once too; any other error is a failure: try again after 5 s, then
// less and less often. A new helper never starts while the last one is still ending its capture.
function exactSync() {
  if (!exactWanted()) { if (exactTask) stopExactHelper(); exactRetryAt = 0; return; } // turned back on: try at once
  var now = Date.now();
  if (exactTask && !exactTask.isRunning) {
    var code = Number(exactTask.terminationStatus), st = readExactStatus();
    var ranWell = exactState.ok && now - exactStarted > 10000;
    exactTask = null; exactState.ok = false;
    if (code === 2) { exactState.permission = false; exactFails++; exactRetryAt = now + 10000; }
    else if (code !== 0) {
      if (ranWell) exactFails = 0;
      else { exactFails++; exactRetryAt = now + Math.min(60000, 5000 * exactFails); }
      log('edge-exact stopped (' + code + ')' + (st && st.error ? ': ' + st.error : ''));
    }
    updateMenuState();
  }
  if (exactStopping && !exactStopping.isRunning) exactStopping = null;
  if (!exactTask && !exactStopping && now >= exactRetryAt) startExactHelper();
  if (!exactTask) return;
  var a = $.NSFileManager.defaultManager.attributesOfItemAtPathError(EXACT_STATUS_PATH, null);
  var d = a.isNil() ? null : a.objectForKey('NSFileModificationDate');
  var stamp = (!d || d.isNil()) ? 0 : Number(d.timeIntervalSince1970);
  if (stamp && stamp !== exactStatusSeen) {
    exactStatusSeen = stamp;
    var o = readExactStatus();
    if (o && o.ok && Number(o.pid) === Number(exactTask.processIdentifier) && !exactState.ok) {
      exactState.ok = true; exactState.permission = true; exactFails = 0;
      updateMenuState();
    }
  }
  writeExactState(false);
}
function exactTick() {
  exactSync();
  if (exactActive() !== exactWasActive) { applyAll(); updateMenuState(); }
}

function autoMethodTick() {
  pollLuma();
  if (!autoFallback() || remote) return;
  var prevBid = lastFrontBundle;
  var next = detectAutoMethod();
  var appChanged = lastFrontBundle !== prevBid;
  if (next !== lastAutoMethod) {
    lastAutoMethod = next;
    if (cfg.enabled && !handedOver) crossfadeEdges();
    updateMenuState();
  } else if (appChanged) {
    updateMenuState();
  }
}
function makeEdge(name) {
  var win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, 10, 10), 0, 2, false);
  win.setOpaque(false); win.setHasShadow(false); win.setIgnoresMouseEvents(true);
  win.setBackgroundColor($.NSColor.clearColor); win.setLevel(LEVEL_OVERLAY);
  win.setCollectionBehavior(1 | 16 | 64 | 256); // all spaces, stationary, ignores cycle, fullscreen aux
  win.setReleasedWhenClosed(false);
  // Pure translucent Display P3 CALayer bitmap (no CABackdropLayer, no compositingFilter, never alpha=1):
  // avoids macOS 27's opaque backdrop fallback and lets top/bottom render seamless non-overlapping 2D corners.
  var ev = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 10, 10));
  ev.setWantsLayer(true); ev.setAutoresizingMask(18);
  win.setContentView(ev);
  var grad = $.CALayer.layer;
  grad.setFrame(ev.layer.bounds);
  grad.setMagnificationFilter('linear');
  grad.setMinificationFilter('linear');
  ev.layer.addSublayer(grad);
  edges[name] = { name: name, win: win, ev: ev, grad: grad, container: ev.layer };
}

function edgeActive(n) {
  if (!target || remote) return false; // a controlling copy corrects nothing here
  if (!cfg.enabled) return false;
  if (handedOver) return false;
  if (exactActive()) return false; // the Exact helper's window draws the whole correction
  if (compare === 1 && n === 'right') return false;
  if (compare === 2 && n === 'left') return false;
  return true;
}

function layout() {
  if (!target) return;
  var scr = target.screen;
  var f = scr.frame, X = f.origin.x, Y = f.origin.y, W = f.size.width, H = f.size.height;
  var w = Math.max(2, Math.min(Math.floor(Math.min(W, H) / 2), Math.round(cfg.widthCm * ptPerCm(scr))));
  var half = Math.round(W / 2), tx = X, tw = W;           // top/bottom strips stop at the middle in compare mode
  if (compare === 1) tw = half;
  else if (compare === 2) { tx = X + half; tw = W - half; }
  var sideH = Math.max(0, H - 2 * w);                     // left/right sit strictly between top and bottom: zero overlap
  screenGeom = { X: X, Y: Y, W: W, H: H, w: w, tx: tx, tw: tw };
  var rects = {
    top: [tx, Y + H - w, tw, w],
    bottom: [tx, Y, tw, w],
    left: [X, Y + w, w, sideH],
    right: [X + W - w, Y + w, w, sideH]
  };
  EDGE_NAMES.forEach(function (n) {
    var r = rects[n], e = edges[n];
    e.win.setFrameDisplay($.NSMakeRect(r[0], r[1], Math.max(1, r[2]), Math.max(1, r[3])), true);
    e.ev.layoutSubtreeIfNeeded; e.ev.displayIfNeeded;
  });
  if (bgWin) bgWin.setFrameDisplay(remote ? panelScreen().frame : f, true);
}

function ensureStructure(e) {
  var cont = e.ev.layer;
  if (!cont || cont.isNil()) return false;
  e.container = cont;
  var subs = cont.sublayers;
  var hasGrad = false;
  if (!subs.isNil()) {
    for (var i = 0; i < Number(subs.count); i++) {
      var L = subs.objectAtIndex(i);
      if (L.isEqual(e.grad)) hasGrad = true;
      else if (!L.hidden) L.setHidden(true);
    }
  }
  if (!hasGrad) cont.addSublayer(e.grad);
  return true;
}

// Cheap check run once a second: did macOS rebuild or move anything we set up?
function needsRepair(e) {
  var active = edgeActive(e.name), vis = e.win.isVisible;
  if (!active) return vis;
  if (!vis) return true;
  var cont = e.ev.layer;
  if (!cont || cont.isNil()) return true;
  var cb = cont.bounds.size, gb = e.grad.bounds.size;
  if (Math.abs(cb.width - gb.width) > 0.5 || Math.abs(cb.height - gb.height) > 0.5) return true;
  return false;
}

function falloffValue(t, expEnd, fo) {
  if (t <= 0) return 1;
  if (t >= 1) return 0;
  if (fo === 1) return Math.pow(1 - t, cfg.curve);
  if (fo === 2) return (Math.exp(-4 * cfg.curve * t) - expEnd) / (1 - expEnd);
  if (fo === 3) return Math.pow(1 - t * t, cfg.curve);
  return Math.pow(0.5 + 0.5 * Math.cos(Math.PI * t), cfg.curve); // 1 at edge -> 0 inside, smooth both ends
}

function alphaCapScale() {
  var k = cfg.strength * (exaggerate ? 4 : 1);
  var cap = exaggerate ? Math.min(0.45, cfg.maxAlpha * 4) : cfg.maxAlpha;
  var maxCut = Math.max(cfg.cut.r, cfg.cut.g, cfg.cut.b);
  var maxEdge = Math.max(cfg.edge.top, cfg.edge.bottom, cfg.edge.left, cfg.edge.right);
  var rawPeak = Math.min(1, maxCut * k * maxEdge * Math.max(1, cfg.corner));
  return { k: k, cap: cap, scale: rawPeak > cap ? cap / rawPeak : 1.0 };
}

function profile(edgeStrength) {
  var N = 16, out = [];
  var st = alphaCapScale();
  var expEnd = Math.exp(-4 * cfg.curve);
  var fo = effectiveFalloff();
  for (var i = 0; i < N; i++) {
    var t = i / (N - 1);
    var s = edgeStrength * falloffValue(t, expEnd, fo) * st.k * st.scale;
    out.push({ t: t, s: s, r: clamp01(1 - s * cfg.cut.r), g: clamp01(1 - s * cfg.cut.g), b: clamp01(1 - s * cfg.cut.b) });
  }
  return out;
}

var B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var P3_CS = $.CGColorSpaceCreateWithName($.kCGColorSpaceDisplayP3);
function u8ToBase64(u8) {
  var parts = [], len = u8.length;
  for (var i = 0; i < len; i += 3) {
    var a = u8[i], b = i + 1 < len ? u8[i + 1] : 0, c = i + 2 < len ? u8[i + 2] : 0;
    var n = (a << 16) | (b << 8) | c;
    parts.push(
      B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63] +
      (i + 1 < len ? B64_CHARS[(n >> 6) & 63] : '=') +
      (i + 2 < len ? B64_CHARS[n & 63] : '=')
    );
  }
  return parts.join('');
}

function edgePixels(name) {
  var g = screenGeom;
  var isHoriz = name === 'top' || name === 'bottom';
  var bw = isHoriz ? 256 : 48;
  var adaptiveOn = cfg.method === 5 && lumaState.ok;
  var bh = isHoriz ? 16 : (adaptiveOn ? 64 : 1);
  var ptr = new Uint8Array(bw * bh * 4);

  var st = alphaCapScale();
  var expEnd = Math.exp(-4 * cfg.curve);
  var fo = effectiveFalloff();
  // Tone controls how bright vs. dark the tint color is:
  //   0 Tint (1.0): pure counter-color, exact on white
  //   1 Balanced (0.60): softer counter-color for mixed light/dark UI
  //   2 Dim (0.30): darkens edge brightness while countering pink
  //   3 Dark UI (0.12): subtle shadow tint that barely lifts dark backgrounds
  var em = effectiveMethod();
  var baseTone = em === 1 ? 0.60 : em === 2 ? 0.30 : em === 3 ? 0.12 : 1.0;
  var crCut = cfg.cut.r, cgCut = cfg.cut.g, cbCut = cfg.cut.b;
  var eTop = cfg.edge.top, eBot = cfg.edge.bottom, eLeft = cfg.edge.left, eRight = cfg.edge.right;
  var corner = cfg.corner;

  function writePixel(idx, s, pxTone) {
    if (s <= 1e-6) return;
    var pr = clamp01(1 - s * crCut), pg = clamp01(1 - s * cgCut), pb = clamp01(1 - s * cbCut);
    var m = pr < pg ? (pr < pb ? pr : pb) : (pg < pb ? pg : pb);
    var aRaw = 1 - m;
    if (aRaw < 1e-6) return;
    var invA = pxTone / aRaw;
    var a = Math.min(st.cap, aRaw * st.scale);
    var a255 = a * 255;
    ptr[idx]     = Math.round((pr - m) * invA * a255);
    ptr[idx + 1] = Math.round((pg - m) * invA * a255);
    ptr[idx + 2] = Math.round((pb - m) * invA * a255);
    ptr[idx + 3] = Math.round(a255);
  }

  if (!isHoriz) {
    var edgeS = name === 'left' ? eLeft : eRight;
    var strengths = [];
    for (var col = 0; col < bw; col++) {
      var t = col / (bw - 1);
      var d = name === 'left' ? t : (1 - t);
      strengths.push(edgeS * falloffValue(d, expEnd, fo) * st.k);
    }
    for (var row = 0; row < bh; row++) {
      var sideTone = adaptiveOn ? toneAt(edgeTone[name], (g.w + row / (bh - 1) * (g.H - 2 * g.w)) / g.H) : baseTone;
      for (var col = 0; col < bw; col++) {
        writePixel((row * bw + col) * 4, strengths[col], sideTone);
      }
    }
  } else {
    var edgeV = name === 'top' ? eTop : eBot;
    var xOff = g.tx - g.X;
    var leftOn = compare !== 2, rightOn = compare !== 1;
    var tones = [];
    for (var col = 0; col < bw; col++) {
      var x = xOff + col / (bw - 1) * g.tw;
      tones.push(adaptiveOn ? toneAt(edgeTone[name], x / g.W) : baseTone);
    }
    for (var row = 0; row < bh; row++) {
      var ty = bh > 1 ? row / (bh - 1) : 0;
      var dV = name === 'top' ? ty : (1 - ty);
      var uV = 1 - dV;
      var y = (ty * g.w + (name === 'top' ? 0 : g.H - g.w)) / g.H;
      var leftTone = adaptiveOn ? toneAt(edgeTone.left, y) : baseTone;
      var rightTone = adaptiveOn ? toneAt(edgeTone.right, y) : baseTone;
      var straight = edgeV * falloffValue(dV, expEnd, fo) * st.k;
      var rowOff = row * bw * 4;
      for (var col = 0; col < bw; col++) {
        var px = xOff + (bw > 1 ? (col / (bw - 1)) * g.tw : 0);
        var toneV = tones[col], uH = 0, edgeH = 0, toneH = toneV;
        if (leftOn && px < g.w) { uH = 1 - px / g.w; edgeH = eLeft; toneH = leftTone; }
        else if (rightOn && g.W - px < g.w) { uH = 1 - (g.W - px) / g.w; edgeH = eRight; toneH = rightTone; }
        var s, pxTone = toneV;
        if (uH <= 0) {
          s = straight;
        } else {
          // Seamless quarter-circle corner blend: matches straight edges identically at seams, zero doubling at corner=1.
          var r = Math.min(1, Math.sqrt(uV * uV + uH * uH));
          var wEdge = (uV * edgeV + uH * edgeH) / (uV + uH);
          if (adaptiveOn) pxTone = (uV * toneV + uH * toneH) / (uV + uH);
          var cFactor = 1 + (corner - 1) * (uV * uH);
          s = wEdge * falloffValue(1 - r, expEnd, fo) * cFactor * st.k;
        }
        writePixel(rowOff + col * 4, s, pxTone);
      }
    }
  }

  return { width: bw, height: bh, pixels: ptr };
}

function renderEdgeImage(name) {
  var image = edgePixels(name), bw = image.width, bh = image.height;
  var data = $.NSData.alloc.initWithBase64EncodedStringOptions(u8ToBase64(image.pixels), 0);
  var prov = $.CGDataProviderCreateWithCFData(data);
  var cg = $.CGImageCreate(bw, bh, 8, 32, bw * 4, P3_CS, 1, prov, null, true, 0);
  return $.NSImage.alloc.initWithCGImageSize(cg, $.NSMakeSize(bw, bh));
}

function configureEdge(e) {
  if (!ensureStructure(e)) return;
  var grad = e.grad;
  grad.setFrame(e.container.bounds);
  grad.setHidden(false);
  grad.setValueForKey($(), 'compositingFilter');
  grad.setContents(renderEdgeImage(e.name));
}

function applyAll() {
  exactSync();
  exactWasActive = exactActive();
  withoutAnimation(function () {
    EDGE_NAMES.forEach(function (n) {
      var e = edges[n];
      if (!edgeActive(n)) { if (e.win.isVisible) e.win.orderOut(null); return; }
      if (!e.win.isVisible) e.win.orderFrontRegardless;
      configureEdge(e);
    });
  });
}

// ---------- remote control: the controlling side ----------
var REMOTE_DIR = '"$HOME/Library/Application Support/EdgeTint"';
var REMOTE_READ = 'cat ' + REMOTE_DIR + '/config.json';
// Written beside the settings and moved into place, so the other side never reads half a file.
var REMOTE_WRITE = 'D=' + REMOTE_DIR + '; mkdir -p "$D" && cat > "$D/control.json.tmp" && mv -f "$D/control.json.tmp" "$D/control.json"';
var remoteOK = true, remoteDirty = false, pushTask = null, pushStarted = 0, lastPush = 0, retryAt = 0;
var probe = null, probeStarted = 0, lastProbe = 0;

function remoteName() { return remote ? String(remote.ssh[remote.ssh.length - 1]) : ''; }
function sshTask(command, input, wantOutput) {
  var t = $.NSTask.alloc.init;
  t.setLaunchPath('/usr/bin/ssh');
  t.setArguments($(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4'].concat(remote.ssh.map(String), [command])));
  var inp = $.NSPipe.pipe, out = wantOutput ? $.NSPipe.pipe : null;
  t.setStandardInput(inp);
  t.setStandardOutput(out || $.NSFileHandle.fileHandleWithNullDevice);
  t.setStandardError($.NSFileHandle.fileHandleWithNullDevice);
  t.launch;
  if (input) inp.fileHandleForWriting.writeData($(input).dataUsingEncoding(4));
  inp.fileHandleForWriting.closeFile;
  return { task: t, out: out };
}
// Runs to the end (ssh gives up connecting after 4 s); null when it failed.
function sshSync(command, input) {
  try {
    var r = sshTask(command, input, true);
    var data = r.out.fileHandleForReading.readDataToEndOfFile;
    r.task.waitUntilExit;
    if (Number(r.task.terminationStatus) !== 0) return null;
    return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, 4)) || '';
  } catch (e) { log('ssh: ' + e); return null; }
}
function setReachable(ok) {
  if (ok === remoteOK) return;
  remoteOK = ok; log(remoteName() + (ok ? ' reachable' : ' not reachable'));
  updateMenuState();
}
function parseRemote(text) {
  if (text === null) return null;
  try { return sanitize(JSON.parse(text)); } catch (e) { log('remote settings unreadable: ' + e); return null; }
}
function remoteFetch() {
  var c = parseRemote(sshSync(REMOTE_READ, null));
  setReachable(c !== null);
  return c;
}
var selfName = null;
function controlPayload() {
  if (selfName === null) { try { selfName = ObjC.unwrap($.NSHost.currentHost.localizedName) || ''; } catch (e) { selfName = ''; } }
  return JSON.stringify({ v: 1, stamp: Date.now(), from: selfName, cfg: cfg, exaggerate: exaggerate, compare: compare });
}
function remotePushSync() {
  var ok = sshSync(REMOTE_WRITE, controlPayload()) !== null;
  setReachable(ok);
  return ok;
}
// Called on every tick: sends the latest state when something changed, one ssh at a time (a slider dragged for a
// second is a dozen sends, each the state at that moment), and again every 5 s while the other side is holding
// something temporary for us (see applyControl).
function remoteTick() {
  var now = Date.now();
  if (pushTask) {
    if (pushTask.isRunning) { if (now - pushStarted > 8000) pushTask.terminate; return; }
    var ok = Number(pushTask.terminationStatus) === 0;
    pushTask = null;
    setReachable(ok);
    if (!ok) { remoteDirty = true; retryAt = now + 2000; }
  }
  remoteProbe(now);
  if (!remoteDirty && (exaggerate || compare !== 0) && now - lastPush > 5000) remoteDirty = true;
  if (!remoteDirty || now < retryAt || now - lastPush < 80) return;
  remoteDirty = false; lastPush = now; pushStarted = now;
  try { pushTask = sshTask(REMOTE_WRITE, controlPayload(), false).task; }
  catch (e) { log('ssh: ' + e); remoteDirty = true; retryAt = now + 2000; }
}

// While the other Mac is out of reach (asleep, cable out), look for it every 10 s without holding up the menu,
// and take its settings when it is back, unless there is a change of ours still waiting to go.
function remoteProbe(now) {
  if (probe) {
    if (probe.task.isRunning) { if (now - probeStarted > 8000) probe.task.terminate; return; }
    var done = probe; probe = null;
    if (Number(done.task.terminationStatus) !== 0) return;
    var text = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(done.out.fileHandleForReading.readDataToEndOfFile, 4));
    var c = parseRemote(text || null);
    if (!c) return;
    setReachable(true);
    if (!remoteDirty && !pushTask && !calibrating) { cfg = c; updateMenuState(); }
    return;
  }
  if (remoteOK || pushTask || now - lastProbe < 10000) return;
  lastProbe = now; probeStarted = now;
  try { probe = sshTask(REMOTE_READ, null, true); } catch (e) { probe = null; }
}

// ---------- remote control: the controlled side ----------
var controlSeen = 0, controlAt = 0, controlHolds = false, fastUntil = 0, tickHz = 0;
function controlStamp() {
  var a = $.NSFileManager.defaultManager.attributesOfItemAtPathError(CONTROL_PATH, null);
  if (a.isNil()) return 0;
  var d = a.objectForKey('NSFileModificationDate');
  return d.isNil() ? 0 : Number(d.timeIntervalSince1970);
}
// The settings become this Mac's own (saved like slider changes). Exaggerate and compare are the controller's
// temporary checks: they last while it keeps writing, and end 20 s after its last file, so a controller that
// went away cannot leave half the screen uncorrected.
function applyControl(o) {
  var c = sanitize(merge(cfg, o.cfg || {})); // a file that names only some settings leaves the others alone
  var cmp = Number(o.compare); if (cmp !== 1 && cmp !== 2) cmp = 0;
  var ex = o.exaggerate === true;
  var key = JSON.stringify(c) + '|' + ex + '|' + cmp;
  controlAt = Date.now(); controlHolds = ex || cmp !== 0;
  if (key === JSON.stringify(cfg) + '|' + exaggerate + '|' + compare) return false;
  var relayout = c.widthCm !== cfg.widthCm || cmp !== compare;
  cfg = c; exaggerate = ex; compare = cmp;
  if (relayout) layout();
  applyAll(); updateMenuState();
  dirtySince = Date.now();
  return true;
}
function pollControl() {
  var now = Date.now();
  if (!calibrating) {
    var st = controlStamp();
    if (st && st !== controlSeen) {
      controlSeen = st;
      try {
        var text = $.NSString.stringWithContentsOfFileEncodingError(CONTROL_PATH, 4, null);
        if (!text.isNil()) {
          var o = JSON.parse(ObjC.unwrap(text));
          if (!controlAt) log('controlled from ' + (o.from || 'another Mac'));
          if (applyControl(o)) fastUntil = now + 3000;
        }
      } catch (e) { log('control.json: ' + e); }
    }
    if (controlHolds && now - controlAt > 20000) {
      controlHolds = false; exaggerate = false; compare = 0;
      layout(); applyAll(); updateMenuState();
      log('controller went quiet: compare and exaggerate ended');
    }
  }
  maybeSave();
  // Follow a dragged slider at 30 Hz; Adaptive at 10 Hz; 5 Hz otherwise.
  var hz = calibrating ? 30 : (now < fastUntil ? 20 : (cfg.method === 5 && cfg.enabled ? 10 : 5));
  if (hz !== tickHz) setRate(hz);
}

// ---------- login item ----------
function xmlEsc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function programArguments() {
  var args = IS_APP ? [ObjC.unwrap(BUNDLE.executablePath)]
    : ['/usr/bin/osascript', '-l', 'JavaScript', scriptPath(), 'run'];
  return args.map(function (a) { return '    <string>' + xmlEsc(a) + '</string>\n'; }).join('');
}
function agentPlist() {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n<dict>\n' +
    '  <key>Label</key><string>' + AGENT_LABEL + '</string>\n' +
    '  <key>ProgramArguments</key>\n  <array>\n' + programArguments() + '  </array>\n' +
    '  <key>RunAtLoad</key><true/>\n' +
    '  <key>LimitLoadToSessionType</key><string>Aqua</string>\n' +
    '  <key>ProcessType</key><string>Interactive</string>\n' +
    '</dict>\n</plist>\n';
}
function loginEnabled() { return !!$.NSFileManager.defaultManager.fileExistsAtPath(AGENT_PATH); }
function setLoginEnabled(on) {
  var fm = $.NSFileManager.defaultManager;
  if (on) {
    fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(HOME + '/Library/LaunchAgents', true, $(), null);
    $(agentPlist()).writeToFileAtomicallyEncodingError(AGENT_PATH, true, 4, null);
  } else if (loginEnabled()) {
    fm.removeItemAtPathError(AGENT_PATH, null);
  }
  log('start at login ' + (on ? 'on' : 'off'));
}

// ---------- menu bar ----------
function addMenuItem(title, tag) {
  var it = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(title, 'addObject:', '');
  if (tag) { it.setTarget(clicks); it.setTag(tag); } else it.setEnabled(false);
  menu.addItem(it);
  return it;
}
function titleText() {
  if (!remote && !target) return 'Paused — choose or reconnect a display';
  if (!remote) {
    var mLabel;
    if (cfg.method === 5) {
      mLabel = lumaState.ok ? 'Adaptive'
        : !lumaState.permission ? 'Adaptive — allow Screen Recording'
        : lumaMissing ? 'Adaptive → Auto'
        : 'Adaptive…';
    } else if (cfg.method === 6) {
      mLabel = !exactState.permission ? 'Exact — allow Screen Recording'
        : !cfg.enabled || exactActive() ? 'Exact'
        : 'Exact → Auto';
    } else if (cfg.method === 4) {
      mLabel = 'Auto → ' + METHODS[effectiveMethod()];
    } else {
      mLabel = METHODS[cfg.method];
    }
    return 'EdgeTint ' + VERSION + ' (' + mLabel + ', ' + Math.round(cfg.strength * 100) + '%)';
  }
  return 'EdgeTint ' + VERSION + ': controlling ' + remoteName() + (remoteOK ? '' : ' (not reachable)');
}
function buildStatusItem() {
  statusItem = $.NSStatusBar.systemStatusBar.statusItemWithLength(-1);
  menu = $.NSMenu.alloc.initWithTitle('EdgeTint');
  menu.setAutoenablesItems(false);
  menuItems.title = addMenuItem(titleText(), 0);
  menu.addItem($.NSMenuItem.separatorItem);
  menuItems.toggle = addMenuItem('Correction On', MENU.TOGGLE);
  if (!remote) menuItems.display = addMenuItem('Choose Display…', MENU.DISPLAY);
  menuItems.adjust = addMenuItem('Adjust Edge Color…', MENU.ADJUST);
  menuItems.appSep = $.NSMenuItem.separatorItem; menu.addItem(menuItems.appSep);
  menuItems.appBright = addMenuItem('Use Bright (Tint) for this app', MENU.APP_BRIGHT);
  menuItems.appDark = addMenuItem('Use Dark (Dark UI) for this app', MENU.APP_DARK);
  menu.addItem($.NSMenuItem.separatorItem);
  menuItems.cmpLeft = addMenuItem('Compare: Correct Left Half Only', MENU.CMP_LEFT);
  menuItems.cmpRight = addMenuItem('Compare: Correct Right Half Only', MENU.CMP_RIGHT);
  menu.addItem($.NSMenuItem.separatorItem);
  menuItems.login = addMenuItem('Start at Login', MENU.LOGIN);
  menuItems.quit = addMenuItem('Quit EdgeTint', MENU.QUIT);
  statusItem.setMenu(menu);
  updateMenuState();
}
function updateMenuState() {
  if (!statusItem) return;
  menuItems.title.setTitle(titleText());
  if (!remote) {
    menuItems.display.setTitle('Choose Display…' + (target ? '   ' + target.name : ''));
    menuItems.adjust.setEnabled(!!target);
    menuItems.toggle.setEnabled(!!target);
  }
  menuItems.toggle.setState(cfg.enabled ? 1 : 0);
  var showAppPin = !remote && cfg.method === 4 && !!lastFrontBundle;
  menuItems.appSep.setHidden(!showAppPin);
  menuItems.appBright.setHidden(!showAppPin);
  menuItems.appDark.setHidden(!showAppPin);
  if (showAppPin) {
    var em = effectiveMethod();
    var appLabel = lastFrontName || lastFrontBundle;
    menuItems.appBright.setTitle('Bright (Smooth Tint) for ' + appLabel);
    menuItems.appDark.setTitle('Dark (Dark UI) for ' + appLabel);
    menuItems.appBright.setState(em === 0 ? 1 : 0);
    menuItems.appDark.setState(em === 3 ? 1 : 0);
  }
  menuItems.cmpLeft.setState(compare === 1 ? 1 : 0);
  menuItems.cmpRight.setState(compare === 2 ? 1 : 0);
  menuItems.login.setState(loginEnabled() ? 1 : 0);
  var sym = !cfg.enabled ? 'rectangle'
    : compare === 1 ? 'rectangle.lefthalf.inset.filled'
    : compare === 2 ? 'rectangle.righthalf.inset.filled'
    : 'rectangle.inset.filled';
  var img = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription(sym, 'EdgeTint');
  var btn = statusItem.button;
  if (img.isNil()) { btn.setImage($()); btn.setTitle(cfg.enabled ? '◼︎' : '◻︎'); }
  else { img.setTemplate(true); btn.setTitle(''); btn.setImage(img); }
}
function processClicks() {
  var n = Number(clicks.count);
  if (!n) return;
  var tags = [];
  for (var i = 0; i < n; i++) tags.push(Number(clicks.objectAtIndex(i).tag));
  clicks.removeAllObjects;
  tags.forEach(handleMenu);
}
function handleMenu(tag) {
  if (remote && !calibrating && (tag === MENU.TOGGLE || tag === MENU.CMP_LEFT || tag === MENU.CMP_RIGHT)) {
    var theirs = remoteFetch(); // someone else (the command line, the iMac's own panel) may have changed them
    if (theirs) cfg = theirs;
  }
  if (tag === MENU.TOGGLE) setEnabled(!cfg.enabled);
  else if (tag === MENU.DISPLAY && !remote) {
    if (chooseDisplay(false)) {
      if (calibrating) { panel.orderOut(null); endCalibration(); }
      cfg.enabled = false;
      refreshTarget(true);
      openPanel();
    }
  }
  else if (tag === MENU.ADJUST) openPanel();
  else if (tag === MENU.APP_BRIGHT || tag === MENU.APP_DARK) {
    if (lastFrontBundle) {
      if (!cfg.appMethods) cfg.appMethods = {};
      cfg.appMethods[lastFrontBundle] = tag === MENU.APP_BRIGHT ? 0 : 3;
      lastAutoMethod = cfg.appMethods[lastFrontBundle];
      if (cfg.enabled && !handedOver) crossfadeEdges();
      updateMenuState();
      saveCfg(cfg);
    }
  }
  else if (tag === MENU.CMP_LEFT) setCompare(compare === 1 ? 0 : 1);
  else if (tag === MENU.CMP_RIGHT) setCompare(compare === 2 ? 0 : 2);
  else if (tag === MENU.LOGIN) { setLoginEnabled(!loginEnabled()); updateMenuState(); }
  else if (tag === MENU.QUIT) {
    stopLumaHelper();
    stopExactHelper();
    saveCfg(cfg);
    if (handedOver) endHandover();
    if (remote && (exaggerate || compare !== 0)) { exaggerate = false; compare = 0; remotePushSync(); } // hand the screen back whole
    app.terminate(null);
  }
}
function setEnabled(on) {
  cfg.enabled = on;
  if (!on) compare = 0;
  stateChanged();
  saveCfg(cfg);
}
function setCompare(c) {
  compare = c;
  if (c && !cfg.enabled) { cfg.enabled = true; saveCfg(cfg); }
  stateChanged();
}
function stateChanged() {
  remoteDirty = true;
  layout(); applyAll(); updateMenuState();
  if (panel) { ui.enabled.setState(cfg.enabled ? 1 : 0); ui.compare.setSelectedSegment(compare); }
}

// ---------- calibration panel ----------
function setBackground(i) {
  if (!bgWin) return;
  var v = BACKGROUNDS[i][1];
  if (v < 0) { bgWin.orderOut(null); return; }
  bgWin.setBackgroundColor($.NSColor.colorWithDisplayP3RedGreenBlueAlpha(v, v, v, 1));
  if (!bgWin.isVisible) bgWin.orderFrontRegardless;
}

function buildPanel() {
  var scr = panelScreen();
  bgWin = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(scr.frame, 0, 2, false);
  bgWin.setLevel(LEVEL_BG); bgWin.setOpaque(true); bgWin.setHasShadow(false);
  bgWin.setCollectionBehavior(1 | 16 | 64 | 256); bgWin.setReleasedWhenClosed(false);

  var PW = 550, PH = 770;
  panel = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, PW, PH), 1 | 2 | 4, 2, false);
  panel.setTitle('EdgeTint — Digital Edge De-Mura');
  panel.setLevel(LEVEL_PANEL); panel.setReleasedWhenClosed(false);
  panel.setCollectionBehavior(1 | 256);
  var scroller = $.NSScrollView.alloc.initWithFrame(panel.contentView.bounds);
  scroller.setHasVerticalScroller(true); scroller.setAutohidesScrollers(true);
  scroller.setDrawsBackground(false);
  var cv = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, PW, PH));
  scroller.setDocumentView(cv); panel.setContentView(scroller);
  var y = PH - 16;

  function addLabel(str, x, yy, w, h, opts) {
    opts = opts || {};
    var l = opts.wrap ? $.NSTextField.wrappingLabelWithString(str) : $.NSTextField.labelWithString(str);
    l.setFrame($.NSMakeRect(x, yy, w, h));
    if (opts.bold) l.setFont($.NSFont.boldSystemFontOfSize(13));
    else if (opts.small) { l.setFont($.NSFont.systemFontOfSize(11)); l.setTextColor($.NSColor.secondaryLabelColor); }
    cv.addSubview(l); return l;
  }
  function section(title) { y -= 26; addLabel(title, 20, y, PW - 40, 18, { bold: true }); }
  function sliderRow(key, title, min, max) {
    y -= 30;
    addLabel(title, 28, y + 2, 120, 18);
    var s = $.NSSlider.alloc.initWithFrame($.NSMakeRect(150, y, 300, 24));
    s.setMinValue(min); s.setMaxValue(max); s.setContinuous(true);
    cv.addSubview(s);
    ui[key] = s;
    ui[key + 'Out'] = addLabel('', 460, y + 2, 75, 18);
  }
  function segRow(key, title, labels) {
    y -= 34;
    addLabel(title, 20, y + 4, 125, 18, { bold: true });
    var sc = $.NSSegmentedControl.alloc.initWithFrame($.NSMakeRect(150, y, 380, 26));
    sc.setSegmentCount(labels.length); sc.setTrackingMode(0);
    labels.forEach(function (lb, i) { sc.setLabelForSegment(lb, i); });
    if (labels.length > 6) sc.setSegmentDistribution(3); // fill proportionally: equal widths would cut the longer labels
    else labels.forEach(function (lb, i) { sc.setWidthForSegment(Math.floor(372 / labels.length), i); });
    cv.addSubview(sc); ui[key] = sc;
  }
  function checkbox(key, title, x, yy) {
    var b = $.NSButton.alloc.initWithFrame($.NSMakeRect(x, yy, 230, 22));
    b.setButtonType(3); b.setTitle(title);
    cv.addSubview(b); ui[key] = b;
  }

  y -= 36;
  addLabel((remote ? 'These sliders set EdgeTint on ' + remoteName() + '. Look at that screen\'s edges' : 'Look at the screen edges') +
    ' and drag until the pink band matches the center. Pink means too much red + blue, so cut those.', 20, y, PW - 40, 34, { wrap: true });

  section('Strength & color removed at the edge');
  segRow('preset', 'Color preset', PRESETS.map(function (p) { return p[0]; }));
  sliderRow('strength', 'Overall strength', 0, 3);
  sliderRow('maxAlpha', 'Max opacity', 0.01, 0.35);
  sliderRow('r', 'Red cut', 0, 0.5);
  sliderRow('g', 'Green cut', 0, 0.5);
  sliderRow('b', 'Blue cut', 0, 0.5);

  section('Band & application');
  sliderRow('width', 'Width', 0.5, 6);
  sliderRow('curve', 'Falloff', 0.4, 3);
  sliderRow('corner', 'Corner balance', 0.5, 1.5);
  segRow('falloff', 'Falloff shape', FALLOFFS);
  segRow('method', 'Method', METHODS);

  section('Strength per edge');
  sliderRow('top', 'Top', 0, 2);
  sliderRow('bottom', 'Bottom', 0, 2);
  sliderRow('left', 'Left', 0, 2);
  sliderRow('right', 'Right', 0, 2);

  y -= 8;
  segRow('bg', 'Test background', BACKGROUNDS.map(function (b) { return b[0]; }));
  segRow('compare', 'Compare', COMPARE_LABELS);

  y -= 30;
  checkbox('enabled', 'Correction on (A/B compare)', 20, y);
  checkbox('exag', 'Exaggerate ×4 (sanity check)', 270, y);

  y -= 44;
  addLabel('Auto switches by app. Adaptive follows local brightness along each edge. Exact corrects individual edge pixels and leaves the center live. Adaptive and Exact need Screen Recording permission.', 20, y, PW - 40, 42, { wrap: true, small: true });


}

function matchingPreset(cut) {
  for (var i = 0; i < PRESETS.length; i++) {
    var p = PRESETS[i][1];
    if (Math.abs(cut.r - p.r) < 0.002 && Math.abs(cut.g - p.g) < 0.002 && Math.abs(cut.b - p.b) < 0.002) return i;
  }
  return -1;
}
function syncPanelFromState() {
  lastPreset = matchingPreset(cfg.cut);
  ui.preset.setSelectedSegment(lastPreset);
  ui.strength.setDoubleValue(cfg.strength);
  ui.maxAlpha.setDoubleValue(cfg.maxAlpha);
  ui.r.setDoubleValue(cfg.cut.r); ui.g.setDoubleValue(cfg.cut.g); ui.b.setDoubleValue(cfg.cut.b);
  ui.width.setDoubleValue(cfg.widthCm); ui.curve.setDoubleValue(cfg.curve);
  ui.corner.setDoubleValue(cfg.corner);
  ui.falloff.setSelectedSegment(cfg.falloff);
  ui.method.setSelectedSegment(cfg.method);
  EDGE_NAMES.forEach(function (n) { ui[n].setDoubleValue(cfg.edge[n]); });
  ui.bg.setSelectedSegment(BACKGROUNDS.length - 1); // Desktop: no test background until one is picked
  ui.compare.setSelectedSegment(compare);
  ui.enabled.setState(cfg.enabled ? 1 : 0);
  ui.exag.setState(0);
  updateReadouts();
}

function openPanel() {
  if (!remote && !target) { setRate(5); return; }
  if (remote) { var theirs = remoteFetch(); if (theirs) cfg = theirs; updateMenuState(); } // start from what the other Mac has now
  if (!panel) buildPanel();
  var visible = panelScreen().visibleFrame, doc = panel.contentView.documentView;
  panel.setContentSize($.NSMakeSize(doc.frame.size.width + 16, Math.min(doc.frame.size.height, visible.size.height - 48)));
  doc.scrollPoint($.NSMakePoint(0, doc.frame.size.height));
  var size = panel.frame.size;
  panel.setFrameOrigin($.NSMakePoint(visible.origin.x + Math.max(0, (visible.size.width - size.width) / 2),
    visible.origin.y + Math.max(0, (visible.size.height - size.height) / 2)));
  bgWin.setFrameDisplay(panelScreen().frame, true);
  syncPanelFromState();
  lastBg = -1; lastUIState = '';
  calibrating = true;
  panel.makeKeyAndOrderFront(null);
  app.setActivationPolicy(0);
  app.activateIgnoringOtherApps(true);
  setRate(30);
}

function r3(v) { return Math.round(v * 1000) / 1000; }
function readPanel() {
  var c = clone(cfg);
  c.strength = r3(ui.strength.doubleValue);
  c.maxAlpha = r3(ui.maxAlpha.doubleValue);
  c.cut.r = r3(ui.r.doubleValue); c.cut.g = r3(ui.g.doubleValue); c.cut.b = r3(ui.b.doubleValue);
  c.widthCm = r3(ui.width.doubleValue); c.curve = r3(ui.curve.doubleValue);
  c.corner = r3(ui.corner.doubleValue);
  c.falloff = Number(ui.falloff.selectedSegment);
  c.method = Number(ui.method.selectedSegment);
  EDGE_NAMES.forEach(function (n) { c.edge[n] = r3(ui[n].doubleValue); });
  c.enabled = Number(ui.enabled.state) === 1;
  return c;
}
function updateReadouts() {
  ui.strengthOut.setStringValue(Math.round(cfg.strength * 100) + '%');
  ui.maxAlphaOut.setStringValue(Math.round(cfg.maxAlpha * 100) + '%');
  ['r', 'g', 'b'].forEach(function (k) { ui[k + 'Out'].setStringValue('−' + (cfg.cut[k] * 100).toFixed(1) + '%'); });
  ui.widthOut.setStringValue(cfg.widthCm.toFixed(1) + ' cm');
  ui.curveOut.setStringValue(cfg.curve.toFixed(2));
  ui.cornerOut.setStringValue(Math.round(cfg.corner * 100) + '%');
  EDGE_NAMES.forEach(function (n) { ui[n + 'Out'].setStringValue(Math.round(cfg.edge[n] * 100) + '%'); });
}
function endCalibration() {
  calibrating = false;
  saveCfg(cfg);
  if (bgWin) bgWin.orderOut(null);
  exaggerate = false;
  remoteDirty = true;
  applyAll();
  app.setActivationPolicy(1);
  setRate(5);
}

var lastUIState = '', lastBg = -1, lastPreset = -1, dirtySince = 0;
function pollPanel() {
  if (!panel.isVisible) { endCalibration(); return; }
  var presetSel = Number(ui.preset.selectedSegment);
  if (presetSel >= 0 && presetSel < PRESETS.length && presetSel !== lastPreset) {
    lastPreset = presetSel;
    var pr = PRESETS[presetSel][1];
    ui.r.setDoubleValue(pr.r); ui.g.setDoubleValue(pr.g); ui.b.setDoubleValue(pr.b);
  }
  var c = readPanel();
  var mp = matchingPreset(c.cut);
  if (mp !== lastPreset) { lastPreset = mp; ui.preset.setSelectedSegment(mp); }
  var ex = Number(ui.exag.state) === 1;
  var cmp = Number(ui.compare.selectedSegment);
  var bgSel = Number(ui.bg.selectedSegment);
  if (bgSel !== lastBg) { lastBg = bgSel; setBackground(bgSel); }
  if (cmp > 0 && cmp !== compare && !c.enabled) { c.enabled = true; ui.enabled.setState(1); }   // picking a compare side turns correction on
  if (!c.enabled && cfg.enabled && cmp > 0) { cmp = 0; ui.compare.setSelectedSegment(0); }     // turning correction off ends compare
  var key = JSON.stringify(c) + '|' + ex + '|' + cmp;
  if (key === lastUIState) return void maybeSave();
  var relayout = c.widthCm !== cfg.widthCm || cmp !== compare;
  var menuChanged = c.enabled !== cfg.enabled || cmp !== compare || c.method !== cfg.method || c.strength !== cfg.strength;
  lastUIState = key; cfg = c; exaggerate = ex; compare = cmp;
  if (relayout) layout();
  applyAll(); updateReadouts();
  if (menuChanged) updateMenuState();
  dirtySince = Date.now();
  remoteDirty = true;
}
function maybeSave() { if (dirtySince && Date.now() - dirtySince > 600) { saveCfg(cfg); dirtySince = 0; } }

// ---------- handover to the DualScreen viewer (see header) ----------
function fileAge(path) { // seconds since the file was last written; Infinity when there is none
  var a = $.NSFileManager.defaultManager.attributesOfItemAtPathError(path, null);
  if (a.isNil()) return Infinity;
  var d = a.objectForKey('NSFileModificationDate');
  return d.isNil() ? Infinity : -Number(d.timeIntervalSinceNow);
}
function handoverWanted() {
  return !!target && $.NSScreen.screens.count === 1 && !remote && cfg.enabled && !calibrating && !exaggerate && compare === 0 && fileAge(HANDOVER_REQUEST) < 2.5;
}
function writeHandover() {
  var scr = target.screen, f = scr.frame;
  var o = { screen: [Number(f.size.width), Number(f.size.height)],
            widthPt: Math.max(2, Math.round(cfg.widthCm * ptPerCm(scr))),
            corner: cfg.corner, method: effectiveMethod(), maxAlpha: cfg.maxAlpha, edges: {} };
  EDGE_NAMES.forEach(function (n) { o.edges[n] = profile(cfg.edge[n]).map(function (p) { return [p.r, p.g, p.b]; }); });
  try { ensureDir(); $(JSON.stringify(o)).writeToFileAtomicallyEncodingError(HANDOVER_PATH, true, 4, null); }
  catch (e) { log('handover: ' + e); }
}
function endHandover() { $.NSFileManager.defaultManager.removeItemAtPathError(HANDOVER_PATH, null); }
function handoverTick() {
  var wanted = handoverWanted(), now = Date.now();
  if (wanted !== handedOver) {
    handedOver = wanted;
    log(wanted ? 'correction handed over to DualScreen' : 'correction taken back from DualScreen');
    if (!wanted) endHandover();
    applyAll();
  }
  if (handedOver && now - handoverWritten > 1000) { handoverWritten = now; writeHandover(); }
}

// ---------- main loop ----------
var lastHousekeeping = 0, errCount = 0;
function housekeeping() {
  refreshTarget(false);
  if (!target) return;
  if (EDGE_NAMES.some(function (n) { return needsRepair(edges[n]); })) applyAll();
}
function tick() {
  try {
    processClicks();
    if (calibrating) pollPanel();
    autoMethodTick();
    if (remote) remoteTick(); else { pollControl(); handoverTick(); exactTick(); }
    var now = Date.now();
    if (now - lastHousekeeping > 1000) { lastHousekeeping = now; housekeeping(); }
  } catch (e) {
    if (errCount++ < 20) log('tick error: ' + e);
  }
}
function setRate(hz) { // 30 Hz while the slider panel is open, 20 Hz while another Mac is adjusting, 5 Hz otherwise
  tickHz = hz;
  if (timer) timer.invalidate;
  timer = $.NSTimer.timerWithTimeIntervalRepeatsBlock(1 / hz, true, function () { tick(); });
  $.NSRunLoop.currentRunLoop.addTimerForMode(timer, $('kCFRunLoopCommonModes'));
}

// ---------- self-test (no settings are saved) ----------
function describeEdges() {
  return EDGE_NAMES.map(function (n) {
    var e = edges[n], fr = e.win.frame;
    return n + ' visible=' + e.win.isVisible + ' frame=' + [fr.origin.x, fr.origin.y, fr.size.width, fr.size.height].join(',') + ' repair=' + needsRepair(e);
  }).join('\n');
}
function selftest() {
  var out = [];
  var wait = function (s) { $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(s)); };
  out.push('status item: ' + (statusItem.button.image.isNil() ? 'title fallback' : 'symbol image'));
  var idx = Number(menu.indexOfItem(menuItems.cmpLeft));
  menu.performActionForItemAtIndex(idx);
  out.push('menu click captured: count=' + Number(clicks.count) + ' tag=' + (Number(clicks.count) ? Number(clicks.objectAtIndex(0).tag) : '-'));
  var saved = saveCfg; saveCfg = function () {};
  processClicks(); wait(0.3);
  out.push('== compare left: compare=' + compare + '\n' + describeEdges());
  setCompare(2); wait(0.3);
  out.push('== compare right\n' + describeEdges());
  setCompare(0); wait(0.3);
  out.push('== whole screen\n' + describeEdges());
  setEnabled(false); wait(0.2);
  out.push('== off\n' + describeEdges());
  setEnabled(true); wait(0.3);
  out.push('== on again\n' + describeEdges());
  out.push('agent plist preview:\n' + agentPlist());
  saveCfg = saved;
  return out.join('\n');
}

function anotherCopyRunning() {
  if (!IS_APP || BUNDLE.bundleIdentifier.isNil()) return false;
  return Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier(BUNDLE.bundleIdentifier).count) > 1;
}

function run(argv) {
  var firstRun = !$.NSFileManager.defaultManager.fileExistsAtPath(CFG_PATH);
  var mode = (argv && argv.length && argv[0]) || (firstRun ? 'calibrate' : 'run');
  if (mode === 'login-on') { setLoginEnabled(true); return 'start at login: on (' + AGENT_PATH + ')'; }
  if (mode === 'login-off') { setLoginEnabled(false); return 'start at login: off'; }
  if (mode === 'remote-get' || mode === 'remote-set') {
    if (!remote) return 'this copy controls no other Mac: add "remote" to ' + CFG_PATH + ' (see the top of edgetint.js)';
    var theirs = remoteFetch();
    if (!theirs) return remoteName() + ' is not reachable, or EdgeTint has never run there';
    if (mode === 'remote-get') return JSON.stringify(theirs, null, 2);
    var change;
    try { change = JSON.parse(argv[1]); } catch (e) { return 'usage: remote-set \'{"widthCm":3,"cut":{"r":0.06}}\'  (' + e + ')'; }
    cfg = sanitize(merge(theirs, change));
    exaggerate = change.exaggerate === true; compare = Number(change.compare) === 1 ? 1 : Number(change.compare) === 2 ? 2 : 0;
    if (!remotePushSync()) return 'could not write to ' + remoteName();
    return 'sent to ' + remoteName() + ': ' + JSON.stringify(cfg) + (exaggerate ? ' exaggerate' : '') + (compare ? ' compare=' + compare : '');
  }
  if (mode === 'displays') return JSON.stringify(displayList(true).map(function (d) {
    return { name: ObjC.unwrap(d.screen.localizedName), uuid: d.uuid, vendor: d.vendor, model: d.model, serial: d.serial,
      key: d.key, native5K: !!automaticDisplay([d]), selected: d.id === (selectTarget(displayList(), pairing) || {}).id };
  }));
  if (anotherCopyRunning()) { app.terminate(null); return; }
  if (remote) { var first = remoteFetch(); if (first) cfg = first; }
  else controlSeen = controlStamp(); // a control file from before this start is old news: the settings it carried are saved already
  if (loginEnabled()) setLoginEnabled(true); // keep the login item pointing at wherever this copy lives

  cfg.enabled = false; // starts with no colour on screen; the menu's toggle turns the correction on
  app.setActivationPolicy(1);
  EDGE_NAMES.forEach(makeEdge);
  if (!remote) {
    if (mode !== 'selftest' && !selectTarget(displayList(), pairing)) chooseDisplay(true);
    refreshTarget(true);
    screenObserver = $.NSNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock(
      $.NSApplicationDidChangeScreenParametersNotification, null, $.NSOperationQueue.mainQueue, function () { refreshTarget(false); });
  }
  EDGE_NAMES.forEach(function (n) { if (edgeActive(n)) edges[n].win.orderFrontRegardless; });
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.3));
  applyAll();
  buildStatusItem();
  log('started in ' + mode + ' mode' + (remote ? ', controlling ' + remoteName() + (remoteOK ? '' : ' (not reachable)') : ''));

  if (mode === 'selftest') return selftest();
  if (mode === 'calibrate') openPanel(); else setRate(5);
  if (firstRun) saveCfg(cfg);
  if (!IS_APP) app.run; // a stay-open applet already runs its own event loop
}
