import test from 'node:test';
import assert from 'node:assert/strict';
import { addEntry, groupUrl, hostPermission, inactiveDue, inGroup, matchesPattern, matchesRule, normalizedText, trackInactivity, validateRule, type RecordEntry } from '../src/core';

test('URL rules and safe group boundaries for a reusable PR rule', () => {
  const pattern = 'https://github.com/**/pull/**';
  assert.equal(matchesPattern(pattern, 'https://github.com/owner/repo/pull/118/commits?diff=1#top'), true);
  for (const url of ['https://other.com/owner/repo/pull/118', 'https://github.com.evil.test/owner/repo/pull/118', 'http://github.com/owner/repo/pull/118', 'chrome://extensions']) assert.equal(matchesPattern(pattern, url), false);
  assert.equal(matchesPattern('https://example.com/a/*', 'https://example.com/a/b/c'), false);
  assert.equal(matchesPattern('https://example.com/a.b/**', 'https://example.com/axb/1'), false);
  assert.equal(hostPermission('https://example.com:8443/**'), 'https://example.com/*');
  const base = groupUrl('https://github.com/owner/repo/pull/118/commits?q=1#top', 4)!;
  assert.equal(base, 'https://github.com/owner/repo/pull/118');
  assert.equal(groupUrl('https://github.com/owner', 4), null);
  for (const suffix of ['', '/', '/commits', '/changes?x=1', '?x=1#top']) assert.equal(inGroup(base + suffix, base), true);
  for (const url of [base + '0', base.replace('/owner/', '/other/'), base.replace('github.com', 'elsewhere.test'), base.replace('/118', '/119')]) assert.equal(inGroup(url, base), false);
  assert.equal(normalizedText('  Merged\n  now '), 'Merged now');
  assert.throws(() => validateRule({}));
});

test('rule types: legacy rules close; keep-duplicates rules need only a name and pattern', () => {
  const legacy = { id: 'a', name: 'PRs', pattern: 'https://github.com/**', selector: '#s', text: 'Merged', baseDepth: 4, closeRelated: true, enabled: true };
  assert.equal(validateRule(legacy).type, 'close');
  assert.deepEqual(validateRule({ id: 'b', type: 'keepDuplicates', name: ' Docs ', pattern: 'https://example.com/**', enabled: true, selector: 'x' }),
    { id: 'b', type: 'keepDuplicates', name: 'Docs', pattern: 'https://example.com/**', selector: '', text: '', baseDepth: 0, closeRelated: false, enabled: true });
  assert.throws(() => validateRule({ id: 'c', type: 'keepDuplicates', name: 'Bad', pattern: 'example.com', enabled: true }));
  assert.throws(() => validateRule({ ...legacy, type: 'other' }));
});

test('close record keeps the last 200 entries and lists a repeated problem once', () => {
  let record: RecordEntry[] = [];
  for (let time = 1; time <= 205; time++) record = addEntry(record, { time, type: 'duplicate' });
  assert.equal(record.length, 200);
  assert.deepEqual([record[0].time, record[199].time], [6, 205]);
  const failed = { type: 'inactive', ruleId: 'a', failed: true } as const;
  record = addEntry(addEntry(record, { time: 206, ...failed }), { time: 207, ...failed });
  assert.equal(record.at(-1)!.time, 206);
  record = addEntry(record, { time: 208, ...failed, ruleId: 'b' });
  record = addEntry(addEntry(record, { time: 209, type: 'invalidSettings' }), { time: 210, type: 'invalidSettings' });
  assert.deepEqual(record.slice(-3).map(e => e.time), [206, 208, 209]);
  assert.equal(record.length, 200);
});

test('inactivity requires explicit scope and a positive duration', () => {
  const input = { id: 'i', type: 'inactive', name: 'Old tabs', pattern: '', allSites: true, amount: 2, unit: 'hours', enabled: true };
  for (const amount of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, '3', undefined])
    assert.throws(() => validateRule({ ...input, amount }));
  for (const unit of ['seconds', 'constructor', ['days'], undefined]) assert.throws(() => validateRule({ ...input, unit }));
  for (const allSites of [undefined, false, 'true']) assert.throws(() => validateRule({ ...input, allSites }));
  const pattern = 'https://example.com/docs/**';
  assert.throws(() => validateRule({ ...input, pattern }));
  const scoped = validateRule({ ...input, pattern, allSites: false });
  assert.ok(matchesRule(scoped, 'https://example.com/docs/page'));
  assert.ok(!matchesRule(scoped, 'https://example.com/other'));
  const global = validateRule(input);
  for (const url of ['http://example.org/', 'https://example.com/other']) assert.ok(matchesRule(global, url));
  for (const url of ['file:///notes', 'file:///C:/My%20Files/page.html#section', 'chrome://newtab/']) {
    assert.ok(matchesRule(global, url));
    assert.ok(!matchesRule(scoped, url));
    assert.throws(() => hostPermission(url));
  }
  for (const url of ['chrome://settings/', 'chrome://newtab/other', 'chrome://newtab/?q=test', 'chrome-extension://abc/newtab.html',
    'about:blank', 'file://server/share', 'file:////server/share', 'https://user:pass@example.com', 'bad'])
    assert.ok(!matchesRule(global, url), url);
  for (const [unit, ms] of [['minutes', 60_000], ['hours', 3_600_000], ['days', 86_400_000]] as const) {
    const rule = validateRule({ ...input, unit });
    assert.ok(rule.type === 'inactive');
    const url = 'https://example.org/';
    assert.ok(!inactiveDue(rule, url, 100, 99 + ms * 2));
    assert.ok(inactiveDue(rule, url, 100, 100 + ms * 2));
    assert.ok(!inactiveDue({ ...rule, enabled: false }, url, 100, 100 + ms * 2));
  }
});

test('inactivity starts on deselection, not selection, and resets independently per tab', () => {
  const times: Record<number, number> = {};
  const tab = { id: 1, active: false, lastAccessed: 1 };
  trackInactivity(times, [tab, { id: 2, active: false }], 100_000);
  assert.deepEqual(times, { 1: 100_000, 2: 100_000 });
  assert.equal(trackInactivity(times, [tab], 150_000), false);
  trackInactivity(times, [{ ...tab, active: true }], 155_000);
  assert.deepEqual(times, { 2: 100_000 });
  trackInactivity(times, [tab], 200_000);
  assert.deepEqual(times, { 1: 200_000, 2: 100_000 });
  // The user briefly selected and left again before the worker queried tabs.
  trackInactivity(times, [{ ...tab, lastAccessed: 201_000 }], 202_000);
  assert.deepEqual(times, { 1: 202_000, 2: 100_000 });
});
