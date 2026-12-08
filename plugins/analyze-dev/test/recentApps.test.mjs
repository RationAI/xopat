// Run: node --test plugins/analyze-dev/test/recentApps.test.mjs
// jobHistory.mjs is a plugin include (shared global scope, no exports), so it is
// evaluated in a vm context with a minimal `van` stub and the class is read back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../jobHistory.mjs', import.meta.url), 'utf8');
const context = vm.createContext({
    van: { tags: new Proxy({}, { get: () => () => null }), state: v => ({ val: v }), derive: () => {} },
    UI: { BaseComponent: class {} },
    window: {},
});
context.globalThis = context;
const JobHistory = vm.runInContext(`${src}\n;JobHistory`, context);

const h = [
    { jobId: 'j4', appId: 'A', appName: 'Alpha', timestamp: 400 },
    { jobId: 'j3', appId: 'B', appName: 'Beta', timestamp: 300 },
    { jobId: 'j2', appId: 'A', appName: 'Alpha', timestamp: 200 },
    { jobId: 'j1', appName: 'NoId', timestamp: 100 },
];

const plain = v => JSON.parse(JSON.stringify(v));

test('dedupes by app, newest entry wins', () =>
    assert.deepEqual(plain(JobHistory.recentApps(h).map(r => [r.appId, r.entry.jobId])), [['A', 'j4'], ['B', 'j3']]));

test('orders by timestamp, not array order', () =>
    assert.deepEqual(plain(JobHistory.recentApps([...h].reverse()).map(r => r.appId)), ['A', 'B']));

test('skips entries without appId', () =>
    assert.ok(!JobHistory.recentApps(h).some(r => r.appName === 'NoId')));

test('excludes hidden apps', () =>
    assert.deepEqual(plain(JobHistory.recentApps(h, { hiddenAppIds: ['A'] }).map(r => r.appId)), ['B']));

test('caps at limit (default 5)', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ jobId: `j${i}`, appId: `app${i}`, timestamp: i }));
    assert.equal(JobHistory.recentApps(many).length, 5);
    assert.equal(JobHistory.recentApps(many, { limit: 2 }).length, 2);
});

test('falls back to short appId for name', () =>
    assert.equal(JobHistory.recentApps([{ appId: '1234567890ab', timestamp: 1 }])[0].appName, '12345678'));

test('empty history', () => assert.equal(JobHistory.recentApps([]).length, 0));
