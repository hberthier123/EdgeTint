// Run with the fixture emitted by tests/adaptive.swift. No desktop capture required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('edgetint.js', 'utf8');
const frame = JSON.parse(fs.readFileSync(0, 'utf8'));
const g = { X: 0, W: 2560, H: 1440, w: 145, tx: 0, tw: 2560 };
const ctx = vm.createContext({
  cfg: { method: 5, falloff: 0, strength: 1, maxAlpha: 0.04, curve: 1.5, corner: 1,
    edge: { top: 1, bottom: 1, left: 1, right: 1 }, cut: { r: 0.1, g: 0, b: 0.06 } },
  compare: 0, exaggerate: false, screenGeom: g, lumaState: { ok: true }
});
for (const name of ['EDGE_NAMES', 'edgeTone']) {
  vm.runInContext(source.match(new RegExp('^var ' + name + ' = .*', 'm'))[0], ctx);
}
for (const name of ['clamp01', 'autoFallback', 'effectiveMethod', 'effectiveFalloff',
  'toneAt', 'updateZones', 'falloffValue', 'alphaCapScale', 'edgePixels']) {
  const start = source.indexOf('function ' + name + '(');
  assert(start >= 0);
  const end = source.indexOf('\nfunction ', start);
  vm.runInContext(source.slice(start, end), ctx);
}
const dirty = f => Object.keys(ctx.updateZones(f)).sort();
assert.equal(dirty(frame).length, 4);
assert.deepEqual(dirty(frame), []);
assert.equal(ctx.updateZones({ ...frame, left: [1] }), null);
assert.equal(ctx.toneAt([0, 1], 0.5), 0.5);
const pixel = (image, x, y) => {
  const i = (y * image.width + x) * 4;
  return Array.from(image.pixels.slice(i, i + 4));
};
const { top, bottom, left, right } = Object.fromEntries(ctx.EDGE_NAMES.map(n => [n, ctx.edgePixels(n)]));
const dark = [0, 0, 0, 10], bright = [0, 10, 4, 10];
assert.deepEqual(pixel(top, 64, 0), dark);
assert.deepEqual(pixel(top, 191, 0), bright);
assert.deepEqual(pixel(left, 0, 14), dark);
assert.deepEqual(pixel(left, 0, 49), bright);
assert.deepEqual(pixel(right, 47, 49), dark);
assert.deepEqual(pixel(bottom, 64, 15), bright);
assert.deepEqual(pixel(bottom, 191, 15), dark);
assert.deepEqual(pixel(top, 64, 15), [0, 0, 0, 0]);
for (const [side, x, col] of [[left, 0, 0], [right, 47, 255]]) {
  assert.deepEqual(pixel(top, col, 15), pixel(side, x, 0));
  assert.deepEqual(pixel(bottom, col, 0), pixel(side, x, 63));
}
g.tw = g.W / 2;
for (ctx.compare of [1, 2]) {
  g.tx = (ctx.compare - 1) * g.tw;
  assert.deepEqual(pixel(ctx.edgePixels('top'), 128, 0), ctx.compare === 1 ? dark : bright);
}
frame.left[4] += 0.01;
assert.deepEqual(dirty(frame), []);
frame.left[4] += 0.04;
assert.deepEqual(dirty(frame), ['left']);
frame.left[1] = 0.8;
assert.deepEqual(dirty(frame), ['left', 'top']);
ctx.cfg.method = 0;
assert.equal(ctx.edgePixels('left').height, 1);
assert.deepEqual(pixel(ctx.edgePixels('left'), 0, 0), bright);
console.log('Adaptive sampling, interpolation, seams, comparison, dirty strips and Tint passed');
