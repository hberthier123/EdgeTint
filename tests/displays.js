// node tests/displays.js — exercise the actual JXA routing with synthetic displays.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('edgetint.js', 'utf8');
const pin = { uuid: 'paired', vendor: 1, model: 2, serial: 0 };
const imac = { ...pin, active: true, id: 8, key: '8', screen: { frame: {
  origin: { x: -2560, y: 130 }, size: { width: 2560, height: 1440 }
} } };
const other = { ...imac, id: 4, model: 3, uuid: 'other' };
const ctx = vm.createContext({ remote: null, cfg: { enabled: true, widthCm: 3 },
  compare: 0, handedOver: false, calibrating: false, exactTask: null, bgWin: null,
  EDGE_NAMES: ['top','bottom','left','right'], edges: {}, ptPerCm: () => 40,
  $: { NSMakeRect: (...r) => r }, pairing: pin, target: null, displayList: () => ctx.list,
  applyAll() {}, updateMenuState() {}, stopExactHelper() {}, stopLumaHelper() {}, log() {} });
for (const n of ctx.EDGE_NAMES) ctx.edges[n] = { ev: {}, win: {
  setFrameDisplay(r) { this.rect = r; }, orderOut() { this.rect = null; }
} };
for (const name of ['displayPin','automaticDisplay','selectTarget','refreshTarget','layout','edgeActive','exactWanted','exactActive']) {
  const start = source.indexOf('function ' + name + '(');
  assert(start >= 0);
  vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), ctx);
}
for (const list of [[], [other], [{ ...imac, mirrored: true }], [{ ...imac, internal: true }],
                    [{ ...imac, active: false }], [{ ...imac, uuid: 'new' }],
                    [imac, { ...imac, uuid: 'clone' }]]) assert.equal(ctx.selectTarget(list, pin), null);
assert.equal(ctx.selectTarget([imac], null), null);
const five = { ...imac, nativeMode: true, pw: 5120, ph: 2880 };
const laptop = { ...other, internal: true, pw: 3024, ph: 1964, nativeMode: true };
assert.equal(ctx.automaticDisplay([laptop, five]), five);
assert.equal(ctx.automaticDisplay([laptop, other]), null);
assert.equal(ctx.automaticDisplay([five, { ...five, uuid: 'second' }]), null);
assert.equal(ctx.automaticDisplay([{ ...five, nativeMode: false }]), null);
assert.equal(ctx.selectTarget([laptop, five], ctx.displayPin(laptop)), laptop);
assert.equal(ctx.selectTarget([other, five], ctx.displayPin(other)), other);
assert.equal(ctx.selectTarget([five], ctx.displayPin(other)), null);
for (let method = 0; method <= 6; method++) {
  ctx.cfg.method = method;
  ctx.list = [other, imac]; ctx.refreshTarget(false);
  assert.equal(ctx.target.id, 8);
  assert.equal(ctx.exactWanted(), method === 6);
  for (const n of ctx.EDGE_NAMES) {
    assert(ctx.edgeActive(n));
    const [x,y,w,h] = ctx.edges[n].win.rect;
    assert(x >= -2560 && x+w <= 0 && y >= 130 && y+h <= 1570);
  }
  ctx.list = [other]; ctx.refreshTarget(false);
  assert(!ctx.exactWanted());
  for (const n of ctx.EDGE_NAMES) { assert(!ctx.edgeActive(n)); assert.equal(ctx.edges[n].win.rect, null); }
}
console.log('PASS: display identity, ambiguity, mirroring, secondary geometry, removal and reconnect in modes 0–6');
