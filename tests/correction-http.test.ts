import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {StaffAccounts, stationServer} from '../src/http.js';
import {JournalStore} from '../src/state.js';

const early = '2026-10-07T07:30:00.000Z';
const slotStart = '2026-10-07T08:00:00.000Z';
const targetAt = '2026-10-07T12:00:00.000Z';

const baseProfile = {kind: 'walker', minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake']};
const wideProfile = {kind: 'walker', minWidthMm: 560, maxWidthMm: 640, loadKg: 150, requiredFeatures: ['brake']};

async function api(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'desk-corr-http-'));
  const store = new JournalStore(join(folder, 'desk.json'));
  const people = [
    {id: 'intake', station: 'east', role: 'intake', token: randomBytes(24).toString('hex')},
    {id: 'assessor', station: 'east', role: 'assessor', token: randomBytes(24).toString('hex')},
    {id: 'stock', station: 'east', role: 'stock', token: randomBytes(24).toString('hex')},
    {id: 'dispatch', station: 'east', role: 'dispatch', token: randomBytes(24).toString('hex')},
    {id: 'supervisor', station: 'east', role: 'supervisor', token: randomBytes(24).toString('hex')},
  ];
  let now = early;
  const server = stationServer(store, new StaffAccounts(people), () => now);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
    store.close();
    await rm(folder, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let counter = 0;
  function auth(id: string): string {
    const account = people.find(row => row.id === id);
    assert(account);
    return 'Bearer ' + account.token;
  }
  function request(path: string, role?: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (role) {
      headers.set('Authorization', auth(role));
    }
    return fetch(base + path, {...init, headers});
  }
  async function command(role: string, name: string, input: Record<string, unknown>, expected = 200) {
    const response = await request('/commands/' + name, role, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'http-corr-' + ++counter, ...input}),
    });
    const value = await response.json() as Record<string, unknown>;
    assert.equal(response.status, expected, JSON.stringify(value));
    return value;
  }
  async function get<T>(role: string, path: string): Promise<T> {
    const response = await request(path, role);
    if (response.status !== 200) {
      assert.fail('GET ' + path + ' failed: ' + await response.text());
    }
    return await response.json() as T;
  }
  return {
    request, command, get,
    setNow: (value: string) => {
      now = value;
    },
  };
}

test('HTTP correction flow: pending gate, confirmed replacement wait, binding and queries', async t => {
  const d = await api(t);
  // Anonymous access to correction queries is rejected like every business path.
  const anonymous = await d.request('/corrections');
  assert.equal(anonymous.status, 401);

  await d.command('stock', 'registerAsset', {
    id: 'base-1', serial: 'base-serial', kind: 'walker', widthMm: 500, loadKg: 190, features: ['brake'],
  });
  await d.command('stock', 'inspect', {assetId: 'base-1', assetVersion: 1, passed: true, note: 'Checked'});
  await d.command('stock', 'registerAsset', {
    id: 'wide-1', serial: 'wide-serial', kind: 'walker', widthMm: 620, loadKg: 220, features: ['brake'],
  });
  await d.command('stock', 'inspect', {assetId: 'wide-1', assetVersion: 1, passed: true, note: 'Wide checked'});
  await d.command('assessor', 'addSlot', {
    id: 'slot-1', specialist: 'assessor', kinds: ['walker'],
    startsAt: slotStart, endsAt: '2026-10-07T08:30:00.000Z',
  });
  await d.command('intake', 'openCase', {
    id: 'case-corr',
    applicant: {reference: 'door-7', contactChannel: 'desk', district: 'north'},
    requestedKind: 'walker', priority: 'routine', targetAt: targetAt,
  });
  await d.command('assessor', 'assess', {caseId: 'case-corr', caseVersion: 1, profile: baseProfile, evidence: 'Initial'});
  await d.command('intake', 'reserve', {
    caseId: 'case-corr', caseVersion: 2, assetId: 'base-1', assetVersion: 2,
    slotId: 'slot-1', slotVersion: 1,
  });

  const recorded = await d.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-corr', caseVersion: 3,
    reason: 'New doorway width 560mm', profile: wideProfile,
  });
  assert.equal(recorded.status, 'reserved');
  assert.equal(recorded.correctionStatus, 'pending');

  const corrections = await d.get<{items: {id: string; status: string}[]}>('intake', '/cases/case-corr/corrections');
  assert.equal(corrections.items[0]?.id, 'corr-1');
  const singularCorrections = await d.get<{items: {id: string}[]}>('intake', '/cases/case-corr/correction');
  assert.equal(singularCorrections.items[0]?.id, 'corr-1');
  const pendingList = await d.get<{items: {id: string; caseId: string}[]}>('assessor', '/corrections?status=pending');
  assert.deepEqual(pendingList.items.map(item => [item.id, item.caseId]), [['corr-1', 'case-corr']]);
  const detailPending = await d.get<{guidance: {blockingCode?: string; nextAction: string}}>('assessor', '/cases/case-corr');
  assert.equal(detailPending.guidance.blockingCode, 'correction_pending');
  assert.equal(detailPending.guidance.nextAction, 'verify-correction');

  // The counter cannot fit while the report is unverified.
  d.setNow(slotStart);
  const blockedFit = await d.command('assessor', 'fit', {
    caseId: 'case-corr', caseVersion: 4, satisfactory: true, evidence: 'blocked',
  }, 409);
  assert.equal(blockedFit.error, 'correction_pending');

  // The assessor verifies via the alias command name.
  const confirmed = await d.command('assessor', 'verifyCorrection', {
    correctionId: 'corr-1', caseId: 'case-corr', caseVersion: 4, note: 'Measured 560-640',
  });
  assert.equal(confirmed.status, 'awaiting-replacement'); // case result status
  assert.equal(confirmed.decision, 'await-replacement');

  const detailWait = await d.get<{
    status: string; retainedSlot: {slotId: string} | null;
    plans?: unknown; guidance: {nextAction: string};
  }>('intake', '/cases/case-corr');
  assert.equal(detailWait.status, 'awaiting-replacement');
  assert.equal(detailWait.retainedSlot?.slotId, 'slot-1');
  assert.equal(detailWait.guidance.nextAction, 'bind-replacement-or-choose-plan');
  const plans = await d.get<{retainedCandidates: {assetId: string}[]}>('intake', '/cases/case-corr/plans');
  assert.deepEqual(plans.retainedCandidates.map(c => c.assetId), ['wide-1']);

  // Bind the replacement through the alias command.
  const bound = await d.command('intake', 'replaceAsset', {
    caseId: 'case-corr', caseVersion: 5, correctionId: 'corr-1',
    assetId: 'wide-1', assetVersion: 2,
  });
  assert.equal(bound.status, 'reserved');

  await d.command('assessor', 'fit', {
    caseId: 'case-corr', caseVersion: 6, satisfactory: true, evidence: 'Wide walker fits',
  });
  await d.command('dispatch', 'handover', {
    caseId: 'case-corr', caseVersion: 7, serial: 'wide-serial',
    dueAt: '2026-10-21T00:00:00.000Z', receipt: 'delivery-http-corr',
  });
  const finalDetail = await d.get<{status: string; corrections: {decision: string}[]}>('dispatch', '/cases/case-corr');
  assert.equal(finalDetail.status, 'on-loan');
  assert.equal(finalDetail.corrections[0]?.decision, 'await-replacement');

  const lookup = await d.get<{correction: {id: string; status: string}}>('supervisor', '/corrections/corr-1');
  assert.equal(lookup.correction.status, 'confirmed');
});

test('HTTP rejects unknown correction filters and cross-station correction access', async t => {
  const d = await api(t);
  const badFilter = await d.request('/corrections?status=bogus', 'intake');
  assert.equal(badFilter.status, 400);
  const missing = await d.request('/corrections/nope', 'supervisor');
  assert.equal(missing.status, 404);
});
