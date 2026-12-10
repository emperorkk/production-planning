'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const src = (file) => fs.readFileSync(path.join(__dirname, '../public/src', file), 'utf8');
const machine = (id, averageSpeed) => ({ id, averageSpeed, setupTime: 10, waitTime: 5 });
const order = (extras) => ({ id: 'ORD-1', phase: '2000', linearMetres: 2400, ...extras });

function fixture(machines, idList = machines.map((m) => m.id)) {
  const box = {
    Date,
    confirm: () => { throw Error('unexpected confirmation'); },
    document: { readyState: 'loading', addEventListener() {} }
  };
  box.window = box;
  const env = vm.createContext(box);
  for (const file of ['work-time.js', 'data-service.js', 'scheduler-engine.js']) {
    vm.runInContext(src(file), env, { filename: file });
  }
  const weekStart = new Date();
  weekStart.setDate(weekStart.getDate() + 2);
  weekStart.setHours(0, 0, 0, 0);
  const localDate = [weekStart.getFullYear(), weekStart.getMonth() + 1, weekStart.getDate()].join('-');
  const shifts = machines.map((m) => ({
    machineId: m.id, date: localDate, startTime: '08:00', endTime: '16:00'
  }));
  box.WorkTime.build(shifts);
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 7);
  const opts = {
    orders: [], machines, phaseMachines: { '2000': idList, '1000': idList },
    weekStart, weekEnd, minStart: weekStart, workMinutes: box.DataService.computeWorkMinutes
  };
  return { box, env, opts, shifts };
}

test('reproduction: selects the 60 m/min machine for 55 minutes, not the zero-speed machine', () => {
  const { box, opts } = fixture([machine('zero', 0), machine('good', 60)]);
  const [picked] = box.SchedulerEngine.autoPlace([order()], opts);
  assert.equal(picked.machineId, 'good');
  assert.equal(picked.workMin, 55);
  assert.equal(+picked.plannedEnd - +picked.plannedStart, 55 * 60000);
});

test('missing, zero, negative and non-finite speeds are blocked for metre-based work', () => {
  for (const speed of [undefined, '', 0, -1, Infinity, NaN, 'not a speed']) {
    const { box, opts } = fixture([machine('bad', speed)]);
    const orders = [order()];
    assert.equal(box.SchedulerEngine.autoPlace(orders, opts).length, 0);
    assert.equal(box.SchedulerEngine.classifyAutoPlacement(orders, opts).blocked[0].reason, 'speed');
  }
  const { box, opts } = fixture([], ['missing-machine']);
  assert.equal(box.SchedulerEngine.classifyAutoPlacement([order()], opts).blocked[0].reason, 'machine');
});

test('locked machine and printing assignment do not fall back to a different machine', () => {
  const { box, opts } = fixture([machine('locked', 0), machine('good', 60)]);
  assert.equal(box.SchedulerEngine.autoPlace([order({ machineId: 'locked', machineLocked: true })], opts).length, 0);
  assert.equal(box.SchedulerEngine.autoPlace([order({ machineId: 'locked', phase: '1000' })], opts).length, 0);
});

test('an unscheduled successor in the batch stays unplaced if its predecessor is blocked', () => {
  const { box, opts } = fixture([machine('bad', 0), machine('good', 60)]);
  const pred = order({ id: 'pred', machineId: 'bad', machineLocked: true });
  const next = order({ id: 'next' });
  opts.chain = { predecessors: (o) => o.id === 'next' ? [pred] : [] };
  assert.equal(box.SchedulerEngine.autoPlace([next, pred], opts).length, 0);
  assert.equal(box.SchedulerEngine.classifyAutoPlacement([next, pred], opts).blocked[0].reason, 'predecessor');
});

test('zero-length work and same-material setup omission retain existing duration rules', () => {
  const { box, opts } = fixture([machine('zero', 0), machine('good', 60)]);
  const [picked] = box.SchedulerEngine.autoPlace([order({ linearMetres: 0 })], opts);
  assert.equal(picked.workMin, 15);
  assert.equal(box.DataService.computeWorkMinutes(order(), machine('good', 60), true), 45);
});

function startController(f) {
  const warnings = [], confirms = [];
  f.box.Soft1Bridge = { warn: (msg) => warnings.push(msg) };
  f.box.confirm = (msg) => { confirms.push(msg); return true; };
  f.box.DataService.calendar = f.box.DataService.getShifts = () => { throw Error('unexpected calendar access'); };
  // Run the real handler wired to the Auto-place button. Skip DOM boot/render and draft persistence.
  const ui = src('ui-controller.js');
  const anchor = "  if (document.readyState === 'loading')";
  assert.ok(ui.includes(anchor));
  vm.runInContext(ui.replace(anchor, `
  _rerender = function () {};
  _pushHistory = function () {};
  _markChanged = function () {};
  global.testUI = { state: state, autoPlace: _autoPlace, computeSpan: _computeSpan };
` + anchor), f.env, { filename: 'ui-controller.js' });
  Object.assign(f.box.testUI.state, {
    machines: f.opts.machines, phaseMachines: f.opts.phaseMachines, weekStart: f.opts.weekStart,
    shifts: f.shifts, calendarExists: true
  });
  return { ...f.box.testUI, warnings, confirms };
}

test('Auto-place handler explains blocked orders before any calendar work', async () => {
  const f = fixture([machine('zero', 0)]);
  const ui = startController(f);
  ui.state.calendarExists = false;
  ui.state.orders = [order()];
  await ui.autoPlace();
  assert.equal(ui.confirms.length, 0);
  assert.match(ui.warnings[0], /καμία επιλέξιμη μηχανή με έγκυρη ταχύτητα/);
  assert.equal(ui.state.orders[0].plannedStart, undefined);
});

test('Auto-place handler places valid work, reports blocked work and keeps a manual override', async () => {
  const f = fixture([machine('zero', 0), machine('good', 60)]);
  const ui = startController(f);
  const already = order({ id: 'manual', machineId: 'zero', _userOverridden: true, _workMin: 37,
    plannedStart: new Date(+f.opts.weekStart + 10 * 3600000), plannedEnd: new Date(+f.opts.weekStart + 11 * 3600000) });
  const valid = order({ id: 'valid' });
  const blocked = order({ id: 'blocked', machineId: 'zero', machineLocked: true });
  ui.state.orders = [valid, blocked, already];
  ui.state.orderById = { manual: already, valid, blocked };
  ui.state.machineById = { zero: f.opts.machines[0], good: f.opts.machines[1] };
  await ui.autoPlace();
  assert.match(ui.confirms[0], /Αυτόματη τοποθέτηση 1 παραγγελιών/);
  assert.match(ui.warnings[0], /Τοποθετήθηκαν 1 από 2/);
  assert.match(ui.warnings[0], /έγκυρη ταχύτητα/);
  assert.equal(valid.machineId, 'good');
  assert.equal(valid._workMin, 55);
  assert.equal(blocked.plannedStart, undefined);
  assert.equal(blocked.machineId, 'zero');
  assert.equal(already._workMin, 37);
  assert.equal(already._userOverridden, true);
  assert.equal(ui.computeSpan('manual', 'zero', already.plannedStart, true).workMin, 37);
});
