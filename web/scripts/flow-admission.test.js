'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { FlowAdmission, createAdmittedFlowCreator } = require('../lib/flowAdmission');
test('login and step-up allocation share a caller budget before any storage work', async () => {
    let now = 0, writes = 0;
    const create = createAdmittedFlowCreator(async () => { writes++; return 'opaque'; }, () => now);
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => create({ purpose: i % 2 ? 'stepup' : undefined }, '192.0.2.1')));
    assert.equal(results.filter(Boolean).length, 30); assert.equal(writes, 30);
    assert.equal(await create({}, '192.0.2.2'), 'opaque');
    now = 60000; assert.equal(await create({}, '192.0.2.1'), 'opaque');
});
test('spoofed caller changes cannot evade aggregate capacity', async () => {
    let writes = 0;
    const create = createAdmittedFlowCreator(async () => { writes++; return 'opaque'; }, () => 100);
    const results = await Promise.all(Array.from({ length: 1000 }, (_, i) => create({}, 'caller-' + i)));
    assert.equal(writes, 600); assert.equal(results.filter(Boolean).length, 600);
});
test('failed writes stay charged; unavailable identity and invalid time are conservative', async () => {
    let writes = 0;
    const create = createAdmittedFlowCreator(async () => { writes++; throw Error('synthetic'); }, () => 100);
    for (let i = 0; i < 30; i++) await assert.rejects(create({}, undefined));
    assert.equal(await create({}, ''), null); assert.equal(writes, 30);
    const gate = new FlowAdmission(); assert.equal(gate.allow('a', NaN), false); assert.equal(gate.allow('a', -1), false);
    for (let i = 0; i < 30; i++) assert.equal(gate.allow('a', 100), true);
    assert.equal(gate.allow('a', 99), false); assert.equal(gate.allow('a', 100), false); assert.equal(gate.allow('a', 60100), true);
});
