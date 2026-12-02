import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';
import type {StaffRole} from './contracts.js';
import {JournalStore} from './state.js';
import {StaffAccounts, stationServer} from './http.js';

interface Verification {
  readonly name: string;
  readonly observed: string;
}

interface BasicResponse {
  readonly id?: string;
  readonly status?: string;
  readonly version?: number;
  readonly error?: string;
}

async function accept(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'equipment-desk-'));
  const roles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
  const staff = roles.map(role => ({id: role, role, station: 'east', token: randomBytes(24).toString('hex')}));
  const checks: Verification[] = [];
  let now = '2026-10-05T08:00:00.000Z';
  const journal = join(directory, 'station.json');
  const accounts = new StaffAccounts(staff);
  let store = new JournalStore(journal);
  let server: Server | undefined;
  let base = '';
  let requestId = 0;
  async function listen(): Promise<Server> {
    const next = stationServer(store, accounts, () => now);
    next.listen(0, '127.0.0.1');
    await once(next, 'listening');
    const address = next.address() as AddressInfo;
    base = 'http://127.0.0.1:' + address.port;
    return next;
  }
  async function close(): Promise<void> {
    if (server) {
      server.close();
      server.closeIdleConnections();
      await once(server, 'close');
      server = undefined;
    }
    store.close();
  }
  function credentials(role: StaffRole) {
    const account = staff.find(value => value.role === role);
    assert(account);
    return {Authorization: 'Bearer ' + account.token};
  }
  async function command(
    role: StaffRole,
    name: string,
    data: Record<string, unknown>,
    expectedStatus = 200,
  ): Promise<BasicResponse> {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {...credentials(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'receipt-' + ++requestId, ...data}),
    });
    const value = await response.json() as BasicResponse;
    assert.equal(response.status, expectedStatus, JSON.stringify(value));
    return value;
  }
  async function get<T>(role: StaffRole, path: string): Promise<T> {
    const response = await fetch(base + path, {headers: credentials(role)});
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  }
  try {
    server = await listen();
    await command('stock', 'registerAsset', {
      id: 'chair-19', serial: 'sample-19', kind: 'wheelchair', widthMm: 520,
      loadKg: 200, features: ['foldable'],
    });
    assert.equal((await command('stock', 'inspect', {
      assetId: 'chair-19', assetVersion: 1, passed: true, note: 'Brakes and latches checked',
    })).status, 'available');
    await command('assessor', 'addSlot', {
      id: 'slot-11', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z',
    });
    const opened = {
      requestId: 'first-open', id: 'sample-case',
      applicant: {reference: 'local-22', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'urgent', targetAt: '2026-10-05T12:00:00.000Z',
    };
    const receipt = await command('intake', 'openCase', opened);
    await command('assessor', 'assess', {
      caseId: 'sample-case', caseVersion: 1, evidence: 'Measured fit at the desk',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    const plans = await get<{candidates: {assetId: string; slotId: string}[]}>('intake', '/cases/sample-case/plans');
    assert.deepEqual(plans.candidates.map(({assetId, slotId}) => [assetId, slotId]), [['chair-19', 'slot-11']]);
    await command('intake', 'reserve', {
      caseId: 'sample-case', caseVersion: 2, assetId: 'chair-19', assetVersion: 2,
      slotId: 'slot-11', slotVersion: 1,
    });
    const stock = await get<{items: {status: string; caseId: string}[]}>('stock', '/stock');
    assert.equal(stock.items[0]?.status, 'held');
    assert.equal(stock.items[0]?.caseId, 'sample-case');
    checks.push({name: 'allocation', observed: 'Matching assessment, cleared stock and an eligible slot were reserved together'});
    now = '2026-10-05T09:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'sample-case', caseVersion: 3, satisfactory: true, evidence: 'Fitting accepted',
    });
    assert.equal((await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-typo',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    }, 409)).error, 'handover_mismatch');
    await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-19',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    });
    now = '2026-10-06T09:03:00.000Z';
    await command('supervisor', 'withdrawAsset', {
      assetId: 'chair-19', assetVersion: 4, notice: 'notice-gear', reason: 'Check attachment straps',
    });
    await command('dispatch', 'acceptReturn', {
      caseId: 'sample-case', caseVersion: 5, serial: 'sample-19', receipt: 'return-41', condition: 'unknown',
    });
    await command('stock', 'clearReturn', {
      caseId: 'sample-case', caseVersion: 6, passed: true, note: 'Loan returned to station',
    });
    const returns = await get<{items: {status: string}[]}>('stock', '/stock');
    assert.equal(returns.items[0]?.status, 'maintenance');
    checks.push({name: 'return', observed: 'Returned stock stayed out of circulation while a withdrawal notice was open'});

    // --- Assessment correction: new door-width requirement on a booked case ---
    now = '2026-10-07T07:30:00.000Z';
    await command('stock', 'registerAsset', {
      id: 'base-walker', serial: 'base-serial-corr', kind: 'walker', widthMm: 500,
      loadKg: 190, features: ['brake'],
    });
    await command('stock', 'inspect', {
      assetId: 'base-walker', assetVersion: 1, passed: true, note: 'Base walker checked',
    });
    await command('stock', 'registerAsset', {
      id: 'wide-walker', serial: 'wide-serial-corr', kind: 'walker', widthMm: 620,
      loadKg: 220, features: ['brake'],
    });
    await command('stock', 'inspect', {
      assetId: 'wide-walker', assetVersion: 1, passed: true, note: 'Wide walker checked',
    });
    await command('assessor', 'addSlot', {
      id: 'slot-corr-1', specialist: 'assessor', kinds: ['walker'],
      startsAt: '2026-10-07T08:00:00.000Z', endsAt: '2026-10-07T08:30:00.000Z',
    });
    await command('intake', 'openCase', {
      id: 'correction-case',
      applicant: {reference: 'door-9', contactChannel: 'family phone', district: 'north-village'},
      requestedKind: 'walker', priority: 'routine', targetAt: '2026-10-07T12:00:00.000Z',
    });
    await command('assessor', 'assess', {
      caseId: 'correction-case', caseVersion: 1, evidence: 'Original doorway measure',
      profile: {kind: 'walker', minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake']},
    });
    await command('intake', 'reserve', {
      caseId: 'correction-case', caseVersion: 2, assetId: 'base-walker', assetVersion: 2,
      slotId: 'slot-corr-1', slotVersion: 1,
    });
    const recordedCorrection = await command('intake', 'recordCorrection', {
      correctionId: 'corr-1', caseId: 'correction-case', caseVersion: 3,
      reason: 'Family reports the doorway is now only 560mm clear',
      profile: {kind: 'walker', minWidthMm: 560, maxWidthMm: 640, loadKg: 150, requiredFeatures: ['brake']},
      source: 'family-call',
    });
    assert.equal(recordedCorrection.status, 'reserved');
    now = '2026-10-07T08:02:00.000Z';
    const blockedFit = await command('assessor', 'fit', {
      caseId: 'correction-case', caseVersion: 4, satisfactory: true, evidence: 'Old basis attempt',
    }, 409);
    assert.equal(blockedFit.error, 'correction_pending');
    const confirmedCorrection = await command('assessor', 'confirmCorrection', {
      correctionId: 'corr-1', caseId: 'correction-case', caseVersion: 4,
      note: 'Re-measured doorway 560-640mm',
    });
    assert.equal(confirmedCorrection.status, 'awaiting-replacement');
    const correctionDetail = await get<{
      status: string;
      hold?: {assetId?: string; slotId: string};
      corrections: {status: string; decision: string}[];
    }>('intake', '/cases/correction-case');
    assert.equal(correctionDetail.status, 'awaiting-replacement');
    assert.equal(correctionDetail.hold?.assetId, undefined);
    assert.equal(correctionDetail.hold?.slotId, 'slot-corr-1');
    assert.equal(correctionDetail.corrections[0]?.decision, 'await-replacement');
    const correctionPlans = await get<{retainedCandidates: {assetId: string}[]}>('intake',
      '/cases/correction-case/plans');
    assert.deepEqual(correctionPlans.retainedCandidates.map(candidate => candidate.assetId), ['wide-walker']);
    await command('intake', 'bindReplacement', {
      caseId: 'correction-case', caseVersion: 5, correctionId: 'corr-1',
      assetId: 'wide-walker', assetVersion: 2,
    });
    now = '2026-10-07T08:05:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'correction-case', caseVersion: 6, satisfactory: true, evidence: 'Wide walker accepted at the new doorway',
    });
    await command('dispatch', 'handover', {
      caseId: 'correction-case', caseVersion: 7, serial: 'wide-serial-corr',
      dueAt: '2026-10-21T00:00:00.000Z', receipt: 'delivery-corr-1',
    });
    const deliveredCorrection = await get<{status: string; corrections: {status: string}[]}>('dispatch',
      '/cases/correction-case');
    assert.equal(deliveredCorrection.status, 'on-loan');
    assert.equal(deliveredCorrection.corrections[0]?.status, 'confirmed');
    checks.push({
      name: 'correction',
      observed: 'Pending correction gated fitting; confirmation kept the specialist slot, swapped to a current matching asset and left a traceable basis',
    });

    await close();
    store = new JournalStore(journal);
    server = await listen();
    assert.deepEqual(await command('intake', 'openCase', opened), receipt);
    const item = await get<{status: string}>('dispatch', '/cases/sample-case');
    assert.equal(item.status, 'closed');
    const history = await get<{items: {action: string}[]}>('supervisor', '/cases/sample-case/history');
    assert.equal(history.items.filter(row => row.action === 'case-opened').length, 1);
    checks.push({name: 'restart', observed: 'Closed case, recall and the original command receipt survived reopening'});
    process.stdout.write(JSON.stringify({checks}, null, 2) + '\n');
  } finally {
    await close();
    await rm(directory, {recursive: true, force: true});
  }
}

try {
  await accept();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
