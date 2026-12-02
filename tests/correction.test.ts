import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, StaffRole} from '../src/contracts.js';
import {caseCorrections, caseDetail, candidatePlans, listCorrections, workQueue} from '../src/planning.js';
import {exceptionDesk, stationActivity} from '../src/reporting.js';
import {custodyDesk} from '../src/custody.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';

const early = '2026-10-05T08:00:00.000Z';
const slotStart = '2026-10-05T09:00:00.000Z';
const expiry = '2026-10-05T09:15:00.000Z';
const slotEnd = '2026-10-05T09:30:00.000Z';
const target = '2026-10-05T12:00:00.000Z';
const dueAt = '2026-10-15T12:00:00.000Z';

const baseProfile = {
  kind: 'walker' as const,
  minWidthMm: 450,
  maxWidthMm: 520,
  loadKg: 100,
  requiredFeatures: ['brake'],
};
/** New report that the original 500mm-wide asset still satisfies. */
const compatibleChange = {
  kind: 'walker' as const,
  minWidthMm: 470,
  maxWidthMm: 540,
  loadKg: 120,
  requiredFeatures: ['brake'],
};
/** New door width the original 500mm asset cannot satisfy; a 620mm asset can. */
const wideChange = {
  kind: 'walker' as const,
  minWidthMm: 560,
  maxWidthMm: 640,
  loadKg: 150,
  requiredFeatures: ['brake'],
};
/** A later, stricter restriction only a 750mm asset satisfies. */
const widerChange = {
  kind: 'walker' as const,
  minWidthMm: 700,
  maxWidthMm: 760,
  loadKg: 200,
  requiredFeatures: ['brake'],
};

function actor(role: StaffRole, station = 'east', id = role as string): Actor {
  return {role, id, station};
}

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'correction-test-'));
  const path = join(folder, 'journal.json');
  let store = new JournalStore(path);
  let counter = 0;
  let at = early;
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  function command(role: StaffRole | Actor, action: string, input: Record<string, unknown>) {
    const caller = typeof role === 'string' ? actor(role) : role;
    return execute(store, caller, at, action, {requestId: 'q' + ++counter, ...input});
  }
  function open(id = 'case-1') {
    return command(actor('intake'), 'openCase', {
      id,
      applicant: {reference: 'person-' + id, contactChannel: 'front desk', district: 'river'},
      requestedKind: 'walker',
      priority: 'urgent',
      targetAt: target,
    });
  }
  function assess(id = 'case-1', profile = baseProfile, version = 1) {
    return command(actor('assessor'), 'assess', {
      caseId: id, caseVersion: version, profile, evidence: 'Measurements entered by the team',
    });
  }
  function asset(id: string, widthMm: number, loadKg = 190, features: string[] = ['brake']) {
    const stock = actor('stock');
    command(stock, 'registerAsset', {
      id, serial: 'serial-' + id, kind: 'walker', widthMm, loadKg, features,
    });
    return command(stock, 'inspect', {assetId: id, assetVersion: 1, passed: true, note: 'Frame and brakes checked'});
  }
  function slot(id = 'slot-1', specialist = 'assessor', starts = slotStart, ends = slotEnd) {
    return command(actor('supervisor'), 'addSlot', {
      id, specialist, kinds: ['walker'], startsAt: starts, endsAt: ends,
    });
  }
  /** open → assess → asset-1(500) → slot-1 → reserve; case ends at version 3. */
  function reserveBase() {
    open();
    assess();
    asset('asset-1', 500);
    slot();
    return command('intake', 'reserve', {
      caseId: 'case-1', caseVersion: 2, assetId: 'asset-1', assetVersion: 2,
      slotId: 'slot-1', slotVersion: 1,
    });
  }
  function fitOnce(satisfactory = true, evidence = 'Adjusted and accepted') {
    at = slotStart;
    return command('assessor', 'fit', {
      caseId: 'case-1', caseVersion: cv(), satisfactory, evidence,
    });
  }
  function handoverOnce(receipt = 'delivery-1', serial = 'serial-asset-1') {
    return command('dispatch', 'handover', {
      caseId: 'case-1', caseVersion: cv(), serial, receipt, dueAt,
    });
  }
  const view = () => store.read();
  const cv = (id = 'case-1') => view().cases.get(id)?.version ?? -1;
  const correction = (id = 'corr-1') => view().cases.get('case-1')?.corrections?.find(c => c.id === id);
  function reopen() {
    store.close();
    store = new JournalStore(path);
  }
  return {
    get store() {
      return store;
    },
    path, at: (value: string) => {
      at = value;
    },
    view, cv, correction, reopen, command, open, assess, asset, slot, reserveBase, fitOnce, handoverOnce,
  };
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status));
}

test('a pending correction blocks fitting while the original appointment and basis are retained', t => {
  const f = fixture(t);
  f.reserveBase();
  assert.equal(f.cv(), 3);
  const recorded = f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 3,
    reason: 'Family reports a new 560mm doorway', profile: compatibleChange, source: 'family-call',
  });
  assert.equal(recorded.status, 'reserved');
  assert.equal((recorded as unknown as Record<string, unknown>).correctionStatus, 'pending');
  assert.equal(f.cv(), 4);

  const item = f.view().cases.get('case-1')!;
  assert.equal(item.corrections?.length, 1);
  assert.equal(item.corrections?.[0]?.status, 'pending');
  assert.equal(item.corrections?.[0]?.seq, 1);
  assert.equal(item.assessment?.revision, 1);
  assert.equal(item.hold?.assessmentRevision, 1);
  assert.equal(item.hold?.assetId, 'asset-1');
  assert.equal(f.view().assets.get('asset-1')?.status, 'held');
  assert.equal(f.view().assets.get('asset-1')?.caseId, 'case-1');
  assert.equal(f.view().slots.get('slot-1')?.status, 'held');

  const detail = caseDetail(f.view(), actor('intake'), 'case-1', early);
  assert.equal(detail.status, 'reserved');
  assert.equal(detail.currentBasis?.revision, 1);
  assert.equal(detail.currentBasis?.source, 'assessment');
  assert.equal(detail.guidance.blockingCode, 'correction_pending');
  assert.equal(detail.guidance.nextAction, 'await-correction-verification');
  assert.equal(detail.corrections[0]?.id, 'corr-1');
  const assessorDetail = caseDetail(f.view(), actor('assessor'), 'case-1', early);
  assert.equal(assessorDetail.guidance.nextAction, 'verify-correction');

  const desk = workQueue(f.view(), actor('assessor'), early).find(card => card.id === 'case-1');
  assert.equal(desk?.nextAction, 'verify-correction');
  assert.equal(desk?.correctionStatus, 'pending');
  assert.equal(caseCorrections(f.view(), actor('intake'), 'case-1').items[0]?.status, 'pending');
  assert.equal(listCorrections(f.view(), actor('supervisor'), {status: 'pending'}).items.length, 1);

  f.at(slotStart);
  rejects(() => f.command('assessor', 'fit', {
    caseId: 'case-1', caseVersion: f.cv(), satisfactory: true, evidence: 'old paperwork',
  }), 'correction_pending', 409);

  const withdrawn = f.command('assessor', 'withdrawCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4, reason: 'Report was a different building',
  });
  assert.equal(withdrawn.status, 'reserved');
  assert.equal((withdrawn as unknown as Record<string, unknown>).correctionStatus, 'withdrawn');
  assert.equal(f.correction()?.status, 'withdrawn');
  assert.equal(f.correction()?.withdrawnBy, 'assessor');

  const fitResult = f.fitOnce();
  assert.equal(fitResult.status, 'fitting');
  assert.equal(f.view().cases.get('case-1')?.assessment?.revision, 1);
});

test('a confirmed compatible correction keeps the original arrangement with a traceable new basis', t => {
  const f = fixture(t);
  f.reserveBase();
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 3,
    reason: 'Door frame measured 470-540', profile: compatibleChange,
  });
  const confirmed = f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4,
    verificationNote: 'Re-measured at the desk',
  });
  assert.equal(confirmed.status, 'reserved');
  assert.equal((confirmed as unknown as Record<string, unknown>).decision, 'retain-original');

  const item = f.view().cases.get('case-1')!;
  assert.equal(f.cv(), 5);
  assert.equal(f.correction()?.status, 'confirmed');
  assert.equal(f.correction()?.decision, 'retain-original');
  assert.equal(f.correction()?.assessmentRevision, 2);
  assert.equal(item.assessment?.revision, 2);
  assert.equal(item.assessment?.minWidthMm, 470);
  assert.equal(item.assessment?.assessor, 'assessor');
  assert.equal(item.assessmentHistory?.length, 1);
  assert.equal(item.assessmentHistory?.[0]?.revision, 1);
  assert.equal(item.hold?.assessmentRevision, 2);
  assert.equal(item.hold?.assetId, 'asset-1');
  // Original occupancy records are untouched in version and state.
  assert.equal(f.view().assets.get('asset-1')?.version, 3);
  assert.equal(f.view().slots.get('slot-1')?.version, 2);
  const detail = caseDetail(f.view(), actor('assessor'), 'case-1', early);
  assert.equal(detail.currentBasis?.source, 'correction:corr-1');
  assert.equal(detail.guidance.nextAction, 'record-fitting-or-release');

  f.at(slotStart);
  const fit = f.fitOnce(true, 'Fitting under corrected basis');
  assert.equal(fit.status, 'fitting');
  const fitted = f.view().cases.get('case-1')!;
  assert.equal(fitted.fitting?.assessmentRevision, 2);
  assert.equal(f.view().slots.get('slot-1')?.status, 'used');

  const handover = f.handoverOnce('delivery-c1');
  assert.equal(handover.status, 'on-loan');
  assert.equal(f.view().assets.get('asset-1')?.status, 'on-loan');
});

test('confirmed mismatch retains the slot, releases the old asset and binds a current replacement', t => {
  const f = fixture(t);
  f.reserveBase();
  f.asset('asset-2', 620, 220);
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 3,
    reason: 'New clear doorway is 560mm', profile: wideChange,
  });
  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4, note: 'Verified 560-640',
  });

  const item = f.view().cases.get('case-1')!;
  assert.equal(item.status, 'awaiting-replacement');
  assert.equal(item.assessment?.revision, 2);
  assert.equal(item.hold?.assetId, undefined);
  assert.equal(item.hold?.slotId, 'slot-1');
  assert.equal(item.hold?.assessmentRevision, 2);
  const oldAsset = f.view().assets.get('asset-1')!;
  assert.equal(oldAsset.status, 'available');
  assert.equal(oldAsset.caseId, undefined);
  assert.equal(oldAsset.version, 4);
  const retainedSlot = f.view().slots.get('slot-1')!;
  assert.equal(retainedSlot.status, 'held');
  assert.equal(retainedSlot.caseId, 'case-1');
  assert.equal(retainedSlot.version, 2);

  const plans = candidatePlans(f.view(), actor('intake'), 'case-1', early, 12);
  assert.equal(plans.retained?.slotId, 'slot-1');
  assert.equal(plans.retained?.commitmentExpired, false);
  assert.deepEqual(plans.retainedCandidates.map(c => c.assetId), ['asset-2']);
  assert.deepEqual(plans.candidates, []);
  assert.equal(plans.appointmentIssues['held'], 1);

  const detail = caseDetail(f.view(), actor('intake'), 'case-1', early);
  assert.equal(detail.guidance.nextAction, 'bind-replacement-or-choose-plan');
  assert.equal(detail.retainedSlot?.slotId, 'slot-1');
  const exceptions = exceptionDesk(f.view(), actor('intake'), early);
  assert.equal(exceptions.awaitingReplacement[0]?.id, 'case-1');
  assert.equal(exceptions.pendingCorrections.length, 0);

  // The old asset cannot be bound against the stricter verified basis.
  const sequenceBeforeReject = f.view().sequence;
  rejects(() => f.command('intake', 'bindReplacement', {
    caseId: 'case-1', caseVersion: f.cv(), correctionId: 'corr-1',
    assetId: 'asset-1', assetVersion: 4,
  }), 'equipment_mismatch', 422);
  assert.equal(f.view().sequence, sequenceBeforeReject);

  const bound = f.command('intake', 'bindReplacement', {
    caseId: 'case-1', caseVersion: f.cv(), correctionId: 'corr-1',
    assetId: 'asset-2', assetVersion: 2,
  });
  assert.equal(bound.status, 'reserved');
  const after = f.view().cases.get('case-1')!;
  assert.equal(after.status, 'reserved');
  assert.equal(after.hold?.assetId, 'asset-2');
  assert.equal(after.hold?.slotId, 'slot-1');
  assert.equal(f.view().assets.get('asset-2')?.status, 'held');
  assert.equal(f.view().assets.get('asset-2')?.caseId, 'case-1');
  assert.equal(f.view().slots.get('slot-1')?.version, 2);

  f.at(slotStart);
  assert.equal(f.fitOnce(true, 'Wide walker accepted').status, 'fitting');
  assert.equal(f.handoverOnce('delivery-c2', 'serial-asset-2').status, 'on-loan');
  assert.equal(f.view().assets.get('asset-2')?.status, 'on-loan');
});

test('a later restriction while waiting is re-verified and does not inherit the prior confirmation', t => {
  const f = fixture(t);
  f.reserveBase();
  f.asset('asset-2', 620, 220);
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 3, reason: 'First new width', profile: wideChange,
  });
  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4,
  });
  assert.equal(f.cv(), 5);

  // Family finds yet another restriction before arrival.
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-2', caseId: 'case-1', caseVersion: 5,
    reason: 'Another doorway section is only 700mm', profile: widerChange, source: 'pre-arrival',
  });
  assert.equal(f.correction('corr-2')?.status, 'pending');
  rejects(() => f.command('intake', 'bindReplacement', {
    caseId: 'case-1', caseVersion: 6, assetId: 'asset-2', assetVersion: 2,
  }), 'correction_pending', 409);

  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-2', caseId: 'case-1', caseVersion: 6, note: 'Verified the second section',
  });
  const item = f.view().cases.get('case-1')!;
  assert.equal(item.assessment?.revision, 3);
  assert.equal(item.assessment?.minWidthMm, 700);
  assert.equal(item.hold?.assessmentRevision, 3);
  assert.equal(f.correction('corr-1')?.decision, 'await-replacement');
  assert.equal(f.correction('corr-2')?.decision, 'await-replacement');

  rejects(() => f.command('intake', 'bindReplacement', {
    caseId: 'case-1', caseVersion: 7, assetId: 'asset-2', assetVersion: 2,
  }), 'equipment_mismatch', 422);

  f.asset('asset-3', 750, 250);
  const bound = f.command('intake', 'bindReplacement', {
    caseId: 'case-1', caseVersion: 7, assetId: 'asset-3', assetVersion: 2,
  });
  assert.equal(bound.status, 'reserved');
  assert.equal(f.view().cases.get('case-1')?.hold?.assetId, 'asset-3');
  assert.equal(caseDetail(f.view(), actor('intake'), 'case-1', early).currentBasis?.source, 'correction:corr-2');

  f.reopen();
  const restored = f.view().cases.get('case-1')!;
  assert.equal(restored.corrections?.length, 2);
  assert.equal(restored.status, 'reserved');
  assert.equal(restored.hold?.assetId, 'asset-3');
  assert.equal(f.view().assets.get('asset-3')?.status, 'held');
});

test('choosePlan can move the family to a different free slot and releases the retained one', t => {
  const f = fixture(t);
  f.reserveBase();
  f.asset('asset-2', 620, 220);
  f.slot('slot-2', 'second', '2026-10-05T10:00:00.000Z', '2026-10-05T10:30:00.000Z');
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 3, reason: 'Wider needs', profile: wideChange,
  });
  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4,
  });
  const plans = candidatePlans(f.view(), actor('intake'), 'case-1', early, 12);
  assert.deepEqual(plans.candidates.map(c => [c.assetId, c.slotId]), [['asset-2', 'slot-2']]);

  const chosen = f.command('intake', 'choosePlan', {
    caseId: 'case-1', caseVersion: 5, correctionId: 'corr-1',
    assetId: 'asset-2', assetVersion: 2, slotId: 'slot-2', slotVersion: 1,
  });
  assert.equal(chosen.status, 'reserved');
  const item = f.view().cases.get('case-1')!;
  assert.equal(item.hold?.slotId, 'slot-2');
  assert.equal(item.hold?.assetId, 'asset-2');
  assert.equal(item.hold?.expiresAt, '2026-10-05T10:15:00.000Z');
  assert.equal(f.view().slots.get('slot-1')?.status, 'available');
  assert.equal(f.view().slots.get('slot-1')?.caseId, undefined);
  assert.equal(f.view().slots.get('slot-1')?.version, 3);
  assert.equal(f.view().slots.get('slot-2')?.status, 'held');
  assert.equal(f.view().slots.get('slot-2')?.caseId, 'case-1');
  assert.equal(f.view().assets.get('asset-2')?.status, 'held');

  f.at('2026-10-05T10:00:00.000Z');
  rejects(() => f.command('assessor', 'fit', {
    caseId: 'case-1', caseVersion: f.cv(), satisfactory: true, evidence: 'wrong specialist',
  }), 'forbidden', 403);
  const refit = f.command(actor('assessor', 'east', 'second'), 'fit', {
    caseId: 'case-1', caseVersion: f.cv(), satisfactory: true, evidence: 'Fitted in the reselected slot',
  });
  assert.equal(refit.status, 'fitting');
});

test('the retained commitment can expire and an early release returns the slot to the pool', t => {
  const f = fixture(t);
  f.reserveBase();
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 3, reason: 'Wider needs', profile: wideChange,
  });
  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4,
  });
  assert.equal(f.view().cases.get('case-1')?.status, 'awaiting-replacement');

  f.at(expiry);
  const due = exceptionDesk(f.view(), actor('intake'), expiry);
  assert.equal(due.expiredReservations[0]?.id, 'case-1');
  assert.equal(due.expiredReservations[0]?.awaitingReplacement, true);
  const expired = f.command('intake', 'expire', {caseId: 'case-1', caseVersion: 5});
  assert.equal(expired.status, 'assessed');
  const item = f.view().cases.get('case-1')!;
  assert.equal(item.hold, undefined);
  assert.equal(item.assessment?.revision, 2);
  assert.equal(item.corrections?.length, 1);
  assert.equal(f.view().slots.get('slot-1')?.status, 'cancelled');
  rejects(() => f.command('intake', 'expire', {caseId: 'case-1', caseVersion: 5}), 'stale_version');

  // A fresh retained wait can also be released voluntarily before the start.
  const g = fixture(t);
  g.reserveBase();
  g.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 3, reason: 'Wider', profile: wideChange,
  });
  g.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4,
  });
  const released = g.command('intake', 'release', {caseId: 'case-1', caseVersion: 5, reason: 'Family chose another station'});
  assert.equal(released.status, 'assessed');
  assert.equal(g.view().slots.get('slot-1')?.status, 'available');
  assert.equal(g.view().cases.get('case-1')?.hold, undefined);
});

test('a correction on a completed fitting requires an effective refit and preserves the old record', t => {
  const f = fixture(t);
  f.reserveBase();
  f.fitOnce(true, 'Original satisfactory fitting');
  assert.equal(f.cv(), 4);

  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4,
    reason: 'Load rating needed for new doorway ramp', profile: compatibleChange,
  });
  rejects(() => f.handoverOnce('delivery-blocked'), 'correction_pending', 409);

  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 5, note: 'Changed load and width',
  });
  const item = f.view().cases.get('case-1')!;
  assert.equal(item.status, 'fitting');
  assert.equal(item.pendingRefitCorrectionId, 'corr-1');
  assert.equal(f.correction()?.decision, 'refit-required');
  assert.equal(f.correction()?.refitRequired, true);
  assert.equal(item.fitting?.evidence, 'Original satisfactory fitting');
  assert.equal(item.fittingHistory?.length ?? 0, 0);
  rejects(() => f.handoverOnce('delivery-blocked'), 'refit_required', 409);

  f.at('2026-10-05T09:12:00.000Z');
  const refit = f.command('assessor', 'fit', {
    caseId: 'case-1', caseVersion: f.cv(), satisfactory: true, evidence: 'Effective re-fitting after correction',
  });
  assert.equal(refit.status, 'fitting');
  const refitted = f.view().cases.get('case-1')!;
  assert.equal(refitted.pendingRefitCorrectionId, undefined);
  assert.equal(refitted.fitting?.evidence, 'Effective re-fitting after correction');
  assert.equal(refitted.fittingHistory?.[0]?.evidence, 'Original satisfactory fitting');
  assert.equal(f.correction()?.refitAt, '2026-10-05T09:12:00.000Z');
  assert.equal(f.correction()?.refitSatisfactory, true);

  const handover = f.handoverOnce('delivery-refit');
  assert.equal(handover.status, 'on-loan');
  assert.equal(f.view().cases.get('case-1')?.handover?.receipt, 'delivery-refit');
});

test('an unsatisfactory effective refit returns the case to assessment with history preserved', t => {
  const f = fixture(t);
  f.reserveBase();
  f.fitOnce(true, 'Original fitting');
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4, reason: 'New requirement', profile: compatibleChange,
  });
  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 5,
  });
  f.at('2026-10-05T09:12:00.000Z');
  const refit = f.command('assessor', 'fit', {
    caseId: 'case-1', caseVersion: 6, satisfactory: false, evidence: 'Re-fit did not satisfy',
  });
  assert.equal(refit.status, 'assessed');
  const item = f.view().cases.get('case-1')!;
  assert.equal(item.hold, undefined);
  assert.equal(item.pendingRefitCorrectionId, undefined);
  assert.equal(item.fitting?.satisfactory, false);
  assert.equal(item.fittingHistory?.[0]?.satisfactory, true);
  assert.equal(f.view().assets.get('asset-1')?.status, 'inspection');
  rejects(() => f.handoverOnce(), 'case_state', 409);
});

test('the assessor can certify the existing fitting remains valid and handover proceeds', t => {
  const f = fixture(t);
  f.reserveBase();
  f.fitOnce(true, 'Fitting that still matches');
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4,
    reason: 'Clarified door width note', profile: compatibleChange,
  });
  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 5,
    fittingStillValid: true, verificationNote: 'No fitted item changes; remaining handling may continue',
  });
  const item = f.view().cases.get('case-1')!;
  assert.equal(f.correction()?.decision, 'fitting-retained');
  assert.equal(item.pendingRefitCorrectionId, undefined);
  assert.equal(item.fitting?.evidence, 'Fitting that still matches');
  const handover = f.handoverOnce('delivery-continue');
  assert.equal(handover.status, 'on-loan');

  // Without an explicit flag, an unchanged verified basis is judged non-impacting.
  const g = fixture(t);
  g.reserveBase();
  g.fitOnce(true, 'Same fit');
  g.command('intake', 'recordCorrection', {
    correctionId: 'corr-0', caseId: 'case-1', caseVersion: 4, reason: 'Same measurements re-reported',
    profile: {...baseProfile},
  });
  g.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-0', caseId: 'case-1', caseVersion: 5,
  });
  assert.equal(g.correction('corr-0')?.decision, 'fitting-retained');
  assert.equal(g.view().cases.get('case-1')?.pendingRefitCorrectionId, undefined);
  assert.equal(g.handoverOnce('delivery-same').status, 'on-loan');
});

test('a correction after signed handover is follow-up only and never rewrites the receipt', t => {
  const f = fixture(t);
  f.reserveBase();
  f.fitOnce(true, 'Delivered fitting');
  f.handoverOnce('delivery-signed');
  assert.equal(f.cv(), 5);
  const signedReceipt = f.view().cases.get('case-1')?.handover?.receipt;

  f.at('2026-10-08T09:00:00.000Z');
  const recorded = f.command('dispatch', 'recordCorrection', {
    correctionId: 'follow-1', caseId: 'case-1', caseVersion: 5,
    reason: 'Family reports post-delivery doorway change for follow-up', profile: wideChange, source: 'follow-up',
  });
  assert.equal(recorded.status, 'on-loan');
  const item = f.view().cases.get('case-1')!;
  assert.equal(item.corrections?.[0]?.scope, 'follow-up');
  assert.equal(item.assessment?.revision, 1);
  assert.equal(item.handover?.receipt, signedReceipt);

  const custody = custodyDesk(f.view(), actor('dispatch'), '2026-10-08T09:00:00.000Z');
  assert.equal(custody.items[0]?.followUpPending, true);
  const exceptions = exceptionDesk(f.view(), actor('dispatch'), '2026-10-08T09:00:00.000Z');
  assert.equal(exceptions.followUpCorrections[0]?.correctionId, 'follow-1');
  assert.equal(exceptions.pendingCorrections.length, 0);

  f.command('assessor', 'confirmCorrection', {
    correctionId: 'follow-1', caseId: 'case-1', caseVersion: 6, note: 'Schedule home follow-up check',
  });
  const after = f.view().cases.get('case-1')!;
  assert.equal(f.correction('follow-1')?.decision, 'follow-up');
  assert.equal(after.assessment?.revision, 1);
  assert.equal(after.handover?.receipt, 'delivery-signed');
  assert.equal(listCorrections(f.view(), actor('supervisor'), {scope: 'follow-up'}).items[0]?.id, 'follow-1');

  f.at('2026-10-16T09:00:00.000Z');
  const returned = f.command('dispatch', 'acceptReturn', {
    caseId: 'case-1', caseVersion: f.cv(), serial: 'serial-asset-1', receipt: 'return-follow', condition: 'clear',
  });
  assert.equal(returned.status, 'returning');
  const cleared = f.command('stock', 'clearReturn', {
    caseId: 'case-1', caseVersion: f.cv(), passed: true, note: 'Received after follow-up',
  });
  assert.equal(cleared.status, 'closed');
  assert.equal(f.view().cases.get('case-1')?.handover?.receipt, 'delivery-signed');
});

test('correction commands enforce roles, versions and request receipts', t => {
  const f = fixture(t);
  f.reserveBase();
  rejects(() => f.command('stock', 'recordCorrection', {
    correctionId: 'c-x', caseId: 'case-1', caseVersion: 3, reason: 'x', profile: baseProfile,
  }), 'forbidden', 403);
  f.command('intake', 'recordCorrection', {
    correctionId: 'c-role', caseId: 'case-1', caseVersion: 3, reason: 'x', profile: compatibleChange,
  });
  rejects(() => f.command('intake', 'confirmCorrection', {
    correctionId: 'c-role', caseId: 'case-1', caseVersion: 4,
  }), 'forbidden', 403);
  const seqBeforeStale = f.view().sequence;
  rejects(() => f.command('assessor', 'recordCorrection', {
    correctionId: 'c-stale', caseId: 'case-1', caseVersion: 99, reason: 'x', profile: baseProfile,
  }), 'stale_version');
  assert.equal(f.view().sequence, seqBeforeStale);

  // The assessor resolves the first report, so another correction can be recorded.
  f.command('assessor', 'confirmCorrection', {
    correctionId: 'c-role', caseId: 'case-1', caseVersion: 4,
  });
  assert.equal(f.correction('c-role')?.decision, 'retain-original');

  // Alias command names route to the same workflow.
  const aliasRecord = execute(f.store, actor('intake'), early, 'reportCorrection', {
    requestId: 'alias-request-1', correctionId: 'c-alias', caseId: 'case-1',
    caseVersion: f.cv(), reason: 'Alias report', profile: compatibleChange,
  });
  assert.equal(aliasRecord.status, 'reserved');
  const aliasConfirm = execute(f.store, actor('assessor'), early, 'verifyCorrection', {
    requestId: 'alias-request-2', correctionId: 'c-alias', caseId: 'case-1', caseVersion: f.cv(),
  });
  assert.equal(aliasConfirm.status, 'reserved');
  assert.equal(f.correction('c-alias')?.decision, 'retain-original');

  // Same requestId + payload returns the original receipt without a second commit.
  const payload = {
    requestId: 'idempotent-corr', correctionId: 'c-idem', caseId: 'case-1',
    caseVersion: f.cv(), reason: 'Idempotent', profile: compatibleChange,
  };
  const first = execute(f.store, actor('intake'), early, 'recordCorrection', payload);
  const sequenceAfterFirst = f.view().sequence;
  const retry = execute(f.store, actor('intake'), early, 'recordCorrection', payload);
  assert.deepEqual(retry, first);
  assert.equal(f.view().sequence, sequenceAfterFirst);
});

test('withdrawal of a retained original asset during the wait is handled by the asset workflow', t => {
  const f = fixture(t);
  f.reserveBase();
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 3, reason: 'Wider', profile: wideChange,
  });
  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4,
  });
  // The original asset was released to the pool; a withdrawal notice lands on it.
  const withdrawn = f.command('supervisor', 'withdrawAsset', {
    assetId: 'asset-1', assetVersion: 4, notice: 'NB-9', reason: 'Related batch notice',
  });
  assert.equal(withdrawn.status, 'maintenance');
  assert.equal(f.view().assets.get('asset-1')?.withdrawal?.code, 'NB-9');
  // The correction wait for the case is unaffected and the withdrawn asset is
  // excluded from replacement candidates by the current inventory state.
  const plans = candidatePlans(f.view(), actor('intake'), 'case-1', early, 12);
  assert.ok(!plans.retainedCandidates.some(candidate => candidate.assetId === 'asset-1'));
  assert.equal(f.view().cases.get('case-1')?.status, 'awaiting-replacement');
});

test('activity report includes correction actions without breaking kind totals', t => {
  const f = fixture(t);
  f.reserveBase();
  f.command('intake', 'recordCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 3,
    reason: 'New width', profile: compatibleChange,
  });
  f.command('assessor', 'confirmCorrection', {
    correctionId: 'corr-1', caseId: 'case-1', caseVersion: 4,
  });
  const range = {from: early, until: '2026-12-31T00:00:00.000Z'};
  const activity = stationActivity(f.view(), actor('supervisor'), range, sequence => f.store.readAt(sequence));
  assert.equal(activity.actions['correction-recorded'], 1);
  assert.equal(activity.actions['correction-confirmed'], 1);
  assert.equal(activity.kinds[0]?.kind, 'walker');
  assert.equal(activity.kinds[0]?.opened, 1);
  // Assessor role is not allowed to read the supervisor activity report.
  assert.throws(() => stationActivity(f.view(), actor('assessor'), range, sequence => f.store.readAt(sequence)),
    value => value instanceof DeskError && value.code === 'forbidden');
});
