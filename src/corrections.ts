import type {
  Asset,
  CaseRecord,
  Change,
  CommandContext,
  Correction,
  CorrectionStatus,
  EventMeta,
  FitProfile,
  JsonObject,
  Result,
  Slot,
} from './contracts.js';
import {
  addMinutes,
  assertRole,
  assertVersion,
  fail,
  integer,
  key,
  object,
  present,
  text,
} from './contracts.js';
import {assetAt, caseAt, slotAt} from './state.js';
import type {Pending, View} from './state.js';
import {mismatch, profile} from './station.js';

const correctionSources = ['family-desk', 'family-call', 'pre-arrival', 'follow-up'] as const;

function optionalField(row: JsonObject, fields: readonly string[], max = 500): string | undefined {
  for (const field of fields) {
    const value = row[field];
    if (value !== undefined && value !== null) {
      return text(row, field, max);
    }
  }
  return undefined;
}

/** Statuses in which a reported change still gates the appointment workflow. */
const appointmentStages: readonly CaseRecord['status'][] = [
  'reserved',
  'awaiting-replacement',
  'fitting',
];

/** Statuses where the signed handover already exists; corrections are follow-up only. */
const deliveredStages: readonly CaseRecord['status'][] = ['on-loan', 'returning', 'closed'];

export function correctionsOf(item: CaseRecord): readonly Correction[] {
  return item.corrections ?? [];
}

export function pendingCorrection(item: CaseRecord): Correction | undefined {
  return correctionsOf(item).find(correction => correction.status === 'pending');
}

export function latestCorrection(item: CaseRecord): Correction | undefined {
  const list = correctionsOf(item);
  return list[list.length - 1];
}

export function findCorrection(item: CaseRecord, id: string): Correction {
  return present(correctionsOf(item).find(correction => correction.id === id), 'Correction');
}

export function profilesEqual(left: FitProfile, right: FitProfile): boolean {
  return left.kind === right.kind &&
    left.minWidthMm === right.minWidthMm &&
    left.maxWidthMm === right.maxWidthMm &&
    left.loadKg === right.loadKg &&
    left.requiredFeatures.length === right.requiredFeatures.length &&
    left.requiredFeatures.every((feature, index) => feature === right.requiredFeatures[index]);
}

/**
 * Whether the verified requirements move beyond the basis under which the
 * current fitting was recorded. Feature lists are stored sorted by `profile()`.
 */
export function fittingAffectedByChange(basis: FitProfile | undefined, verified: FitProfile): boolean {
  return !basis || !profilesEqual(basis, verified);
}

function correctionId(row: JsonObject): string {
  const value = row.correctionId ?? row.id ?? row.changeId;
  return key({correctionId: value} as JsonObject, 'correctionId');
}

function loadCase(view: View, cx: CommandContext, row: JsonObject): CaseRecord {
  const item = caseAt(view, key(row, 'caseId'), cx.actor);
  assertVersion(item, integer(row, 'caseVersion', 1, Number.MAX_SAFE_INTEGER));
  return item;
}

function loadAsset(view: View, cx: CommandContext, row: JsonObject): Asset {
  const item = assetAt(view, key(row, 'assetId'), cx.actor);
  assertVersion(item, integer(row, 'assetVersion', 1, Number.MAX_SAFE_INTEGER));
  return item;
}

function loadSlot(view: View, cx: CommandContext, row: JsonObject): Slot {
  const item = slotAt(view, key(row, 'slotId'), cx.actor);
  assertVersion(item, integer(row, 'slotVersion', 1, Number.MAX_SAFE_INTEGER));
  return item;
}

function commitCase(
  cx: CommandContext,
  action: string,
  item: CaseRecord,
  metadata: EventMeta,
  changes: readonly Change[],
  extra?: {correctionId?: string; correctionStatus?: CorrectionStatus; decision?: string},
): Pending {
  const result: Result = {id: item.id, version: item.version, status: item.status};
  const pending: Pending = {
    result: extra ? {...result, ...extra} : result,
    changes: [...changes],
    audits: [{
      action, actor: cx.actor.id, station: cx.actor.station, at: cx.now, metadata,
    }],
  };
  return pending;
}

function withCorrection(item: CaseRecord, updated: Correction): CaseRecord {
  return {
    ...item,
    corrections: correctionsOf(item).map(existing => existing.id === updated.id ? updated : existing),
  };
}

export function markRefitOutcome(item: CaseRecord, correctionId: string, at: string, satisfactory: boolean): CaseRecord {
  return {
    ...item,
    corrections: correctionsOf(item).map(existing => existing.id === correctionId
      ? {...existing, refitAt: at, refitSatisfactory: satisfactory}
      : existing),
  };
}

function readReportedProfile(row: JsonObject): FitProfile {
  const raw = row.profile ?? row.measurements ?? row.requirements ?? row.newProfile;
  if (raw === undefined) {
    return fail('invalid_field', 'A correction must carry the reported profile', 400);
  }
  const measurements = profile(object(raw));
  return measurements;
}

function readVerifiedProfile(row: JsonObject, fallback: FitProfile, requestedKind: FitProfile['kind']): FitProfile {
  const raw = row.profile ?? row.verifiedProfile ?? row.measurements;
  if (raw === undefined) {
    return fallback;
  }
  const verified = profile(object(raw));
  if (verified.kind !== requestedKind) {
    return fail('kind_conflict', 'Assessment must describe the equipment requested by this case', 422);
  }
  return verified;
}

/** Record a family-reported requirement change as a pending verification correction. */
export function recordCorrection(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'assessor', 'dispatch', 'supervisor');
  const item = loadCase(view, cx, row);
  const id = correctionId(row);
  if (![...appointmentStages, ...deliveredStages].includes(item.status)) {
    fail('case_state', 'Corrections are recorded for booked appointments or completed handovers');
  }
  if (correctionsOf(item).some(existing => existing.id === id)) {
    fail('duplicate_id', 'Correction identifier already exists on this case');
  }
  for (const other of view.cases.values()) {
    if (other.station !== cx.actor.station) {
      continue;
    }
    if (correctionsOf(other).some(existing => existing.id === id)) {
      fail('duplicate_id', 'Correction identifier already exists at this station');
    }
  }
  if (pendingCorrection(item)) {
    fail('correction_pending', 'This case already has a correction awaiting verification');
  }
  const measurements = readReportedProfile(row);
  if (measurements.kind !== item.requestedKind) {
    fail('kind_conflict', 'Correction must describe the equipment requested by this case', 422);
  }
  const reason = optionalField(row, ['reason', 'description', 'report']) ?? 'Family reported new fitting requirements';
  const evidence = optionalField(row, ['evidence', 'detail']);
  const sourceValue = row.source;
  const source = typeof sourceValue === 'string' && (correctionSources as readonly string[]).includes(sourceValue)
    ? sourceValue
    : 'family-desk';
  const scope: Correction['scope'] = deliveredStages.includes(item.status) ? 'follow-up' : 'appointment';
  const seq = correctionsOf(item).reduce((maximum, existing) => Math.max(maximum, existing.seq), 0) + 1;
  const correction: Correction = {
    id,
    caseId: item.id,
    station: cx.actor.station,
    seq,
    status: 'pending',
    scope,
    reason,
    source,
    profile: measurements,
    evidence,
    reportedAt: cx.now,
    reportedBy: cx.actor.id,
    reportedByRole: cx.actor.role,
    basisRevision: item.assessment?.revision,
  };
  const revised: CaseRecord = {
    ...item,
    version: item.version + 1,
    corrections: [...correctionsOf(item), correction],
  };
  return commitCase(cx, 'correction-recorded', revised, {caseId: item.id, correctionId: id, reason}, [
    {kind: 'case', value: revised},
  ], {correctionId: id, correctionStatus: 'pending'});
}

/** Assessor verifies a reported correction and applies the resulting basis/arrangement decision. */
export function confirmCorrection(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'assessor', 'supervisor');
  const item = loadCase(view, cx, row);
  const id = correctionId(row);
  const current = findCorrection(item, id);
  if (current.status !== 'pending') {
    fail('correction_state', 'Only a pending correction can be confirmed');
  }
  const note = optionalField(row, ['verificationNote', 'note', 'comment']);
  const verified = readVerifiedProfile(row, current.profile, item.requestedKind);
  const delivered = deliveredStages.includes(item.status) || current.scope === 'follow-up';

  if (delivered) {
    const done: Correction = {
      ...current,
      status: 'confirmed',
      decision: 'follow-up',
      verifiedAt: cx.now,
      verifiedBy: cx.actor.id,
      verificationNote: note,
      verifiedProfile: verified,
      assessmentRevision: item.assessment?.revision,
    };
    const revised = withCorrection({...item, version: item.version + 1}, done);
    return commitCase(cx, 'correction-confirmed', revised, {caseId: item.id, correctionId: id, reason: done.decision}, [
      {kind: 'case', value: revised},
    ], {correctionId: id, correctionStatus: 'confirmed', decision: done.decision});
  }

  const oldAssessment = item.assessment;
  const newRevision = (oldAssessment?.revision ?? 0) + 1;
  const assessment = {
    ...verified,
    revision: newRevision,
    at: cx.now,
    assessor: cx.actor.id,
    evidence: note ?? current.evidence ?? `Verified correction ${id}`,
  };
  const assessmentHistory = oldAssessment
    ? [...(item.assessmentHistory ?? []), oldAssessment]
    : (item.assessmentHistory ?? []);

  // A correction can land on an assessed case when the original allocation was
  // released while the report was pending; verification still establishes the basis.
  if (item.status === 'assessed' || item.status === 'open' || !item.hold) {
    const done: Correction = {
      ...current,
      status: 'confirmed',
      decision: 'basis-updated',
      verifiedAt: cx.now,
      verifiedBy: cx.actor.id,
      verificationNote: note,
      verifiedProfile: verified,
      assessmentRevision: newRevision,
    };
    const revised: CaseRecord = withCorrection({
      ...item,
      version: item.version + 1,
      status: 'assessed',
      assessment,
      assessmentHistory,
    }, done);
    return commitCase(cx, 'correction-confirmed', revised, {caseId: item.id, correctionId: id, reason: done.decision}, [
      {kind: 'case', value: revised},
    ], {correctionId: id, correctionStatus: 'confirmed', decision: done.decision});
  }

  const hold = present(item.hold, 'Allocation');

  if (item.status === 'awaiting-replacement') {
    // A later restriction reported while waiting is verified against the
    // retained slot; the previous confirmation never carries over by itself.
    const done: Correction = {
      ...current,
      status: 'confirmed',
      decision: 'await-replacement',
      verifiedAt: cx.now,
      verifiedBy: cx.actor.id,
      verificationNote: note,
      verifiedProfile: verified,
      assessmentRevision: newRevision,
    };
    const revised: CaseRecord = withCorrection({
      ...item,
      version: item.version + 1,
      assessment,
      assessmentHistory,
      hold: {...hold, assessmentRevision: newRevision},
    }, done);
    return commitCase(cx, 'correction-confirmed', revised, {
      caseId: item.id, correctionId: id, slotId: hold.slotId, reason: done.decision,
    }, [{kind: 'case', value: revised}], {
      correctionId: id, correctionStatus: 'confirmed', decision: done.decision,
    });
  }

  if (item.status === 'fitting') {
    const asset = present(hold.assetId ? assetAt(view, hold.assetId, cx.actor) : undefined, 'Linked asset');
    const slot = slotAt(view, hold.slotId, cx.actor);
    const affects = fittingAffectedByChange(item.assessment, verified);
    const explicitRetain = row.fittingStillValid === true || row.refitRequired === false;
    const explicitRefit = row.refitRequired === true || row.fittingStillValid === false;
    if (explicitRetain && explicitRefit) {
      fail('invalid_field', 'Choose either re-fitting or retaining the recorded fitting', 400);
    }
    const needsRefit = explicitRefit ? true : explicitRetain ? false : affects;
    const decision = needsRefit ? 'refit-required' : 'fitting-retained';
    const done: Correction = {
      ...current,
      status: 'confirmed',
      decision,
      verifiedAt: cx.now,
      verifiedBy: cx.actor.id,
      verificationNote: note,
      verifiedProfile: verified,
      assessmentRevision: newRevision,
      refitRequired: needsRefit,
      fittingStillValid: !needsRefit,
    };
    const revised: CaseRecord = withCorrection({
      ...item,
      version: item.version + 1,
      assessment,
      assessmentHistory,
      hold: {...hold, assessmentRevision: newRevision},
      pendingRefitCorrectionId: needsRefit ? id : undefined,
    }, done);
    return commitCase(cx, 'correction-confirmed', revised, {
      caseId: item.id, correctionId: id, assetId: asset.id, slotId: slot.id, reason: decision,
    }, [{kind: 'case', value: revised}], {
      correctionId: id, correctionStatus: 'confirmed', decision,
    });
  }

  // status === 'reserved': the original full allocation is still intact.
  const asset = present(hold.assetId ? assetAt(view, hold.assetId, cx.actor) : undefined, 'Linked asset');
  const slot = slotAt(view, hold.slotId, cx.actor);
  const issues = mismatch(asset, verified);
  const slotSupportsKind = slot.kinds.includes(verified.kind);
  if (issues.length === 0 && slotSupportsKind) {
    const done: Correction = {
      ...current,
      status: 'confirmed',
      decision: 'retain-original',
      verifiedAt: cx.now,
      verifiedBy: cx.actor.id,
      verificationNote: note,
      verifiedProfile: verified,
      assessmentRevision: newRevision,
      refitRequired: false,
      fittingStillValid: false,
    };
    const revised: CaseRecord = withCorrection({
      ...item,
      version: item.version + 1,
      assessment,
      assessmentHistory,
      hold: {...hold, assessmentRevision: newRevision},
    }, done);
    return commitCase(cx, 'correction-confirmed', revised, {
      caseId: item.id, correctionId: id, assetId: asset.id, slotId: slot.id, reason: done.decision,
    }, [{kind: 'case', value: revised}], {
      correctionId: id, correctionStatus: 'confirmed', decision: done.decision,
    });
  }

  // The original equipment no longer meets the verified needs: release it back
  // to the pool and keep the specialist slot for a replacement.
  const done: Correction = {
    ...current,
    status: 'confirmed',
    decision: 'await-replacement',
    verifiedAt: cx.now,
    verifiedBy: cx.actor.id,
    verificationNote: note,
    verifiedProfile: verified,
    assessmentRevision: newRevision,
  };
  const releasedAsset: Asset = {...asset, version: asset.version + 1, status: 'available', caseId: undefined};
  const retainedHold = {
    slotId: hold.slotId,
    assessmentRevision: newRevision,
    expiresAt: hold.expiresAt,
    madeAt: hold.madeAt,
  };
  const revised: CaseRecord = withCorrection({
    ...item,
    version: item.version + 1,
    status: 'awaiting-replacement',
    assessment,
    assessmentHistory,
    hold: retainedHold,
    pendingRefitCorrectionId: undefined,
  }, done);
  return commitCase(cx, 'correction-confirmed', revised, {
    caseId: item.id, correctionId: id, assetId: asset.id, slotId: hold.slotId,
    reason: 'mismatch:' + issues.join(','),
  }, [
    {kind: 'case', value: revised},
    {kind: 'asset', value: releasedAsset},
  ], {
    correctionId: id, correctionStatus: 'confirmed', decision: done.decision,
  });
}

/** Withdraw a pending report (family retraction or assessor rejection). */
export function withdrawCorrection(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'assessor', 'dispatch', 'supervisor');
  const item = loadCase(view, cx, row);
  const id = correctionId(row);
  const current = findCorrection(item, id);
  if (current.status !== 'pending') {
    fail('correction_state', 'Only a pending correction can be withdrawn');
  }
  const reason = optionalField(row, ['reason', 'withdrawReason']) ?? 'Report withdrawn before verification';
  const done: Correction = {
    ...current,
    status: 'withdrawn',
    withdrawnAt: cx.now,
    withdrawnBy: cx.actor.id,
    withdrawnReason: reason,
  };
  const revised = withCorrection({...item, version: item.version + 1}, done);
  return commitCase(cx, 'correction-withdrawn', revised, {caseId: item.id, correctionId: id, reason}, [
    {kind: 'case', value: revised},
  ], {correctionId: id, correctionStatus: 'withdrawn'});
}

/** Core binding of a currently available asset to the retained slot. */
function bindToRetainedSlot(
  view: View,
  cx: CommandContext,
  item: CaseRecord,
  asset: Asset,
  slot: Slot,
  correctionIdInput: string | undefined,
  action: string,
  metadataReason: string,
): Pending {
  const hold = present(item.hold, 'Allocation');
  if (hold.assetId) {
    fail('case_state', 'The retained appointment already has an asset bound');
  }
  if (pendingCorrection(item)) {
    fail('correction_pending', 'Verify the latest correction before binding replacement equipment');
  }
  if (slot.id !== hold.slotId || slot.status !== 'held' || slot.caseId !== item.id) {
    fail('slot_state', 'The retained appointment is no longer held for this case');
  }
  const assessment = present(item.assessment, 'Assessment');
  if (!slot.kinds.includes(assessment.kind)) {
    fail('appointment_mismatch', 'Appointment is not for this equipment kind', 422);
  }
  const issues = mismatch(asset, assessment);
  if (issues.length) {
    fail('equipment_mismatch', issues.join(', '), 422);
  }
  if (asset.status !== 'available' || asset.withdrawal) {
    fail('unavailable', 'Replacement equipment must be available without a withdrawal notice');
  }
  if (correctionIdInput !== undefined) {
    const linked = findCorrection(item, correctionIdInput);
    if (linked.status !== 'confirmed' || linked.decision !== 'await-replacement') {
      fail('correction_state', 'The referenced correction did not establish a replacement wait');
    }
  }
  const revisedCase: CaseRecord = {
    ...item,
    version: item.version + 1,
    status: 'reserved',
    hold: {...hold, assetId: asset.id},
  };
  const revisedAsset: Asset = {...asset, version: asset.version + 1, status: 'held', caseId: item.id};
  return commitCase(cx, action, revisedCase, {
    caseId: item.id, assetId: asset.id, slotId: slot.id, reason: metadataReason,
  }, [
    {kind: 'case', value: revisedCase},
    {kind: 'asset', value: revisedAsset},
  ]);
}

/**
 * Intake keeps the specialist slot and attaches a newly found replacement asset.
 * Actual occupancy is decided from the asset's current status and version here.
 */
export function bindReplacement(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = loadCase(view, cx, row);
  if (item.status !== 'awaiting-replacement') {
    fail('case_state', 'Replacement binding requires a case with a retained slot awaiting equipment');
  }
  const hold = present(item.hold, 'Allocation');
  const asset = loadAsset(view, cx, row);
  const slot = slotAt(view, hold.slotId, cx.actor);
  if (row.slotId !== undefined && key(row, 'slotId') !== hold.slotId) {
    fail('slot_mismatch', 'Only the retained appointment can receive this replacement');
  }
  if (row.slotVersion !== undefined) {
    assertVersion(slot, integer(row, 'slotVersion', 1, Number.MAX_SAFE_INTEGER));
  }
  const correctionIdInput = row.correctionId !== undefined ? key(row, 'correctionId') : undefined;
  return bindToRetainedSlot(view, cx, item, asset, slot, correctionIdInput,
    'replacement-asset-bound', 'same-slot-replacement');
}

/**
 * Confirm a re-selected plan from the family-facing options. When the chosen
 * appointment is the retained slot this is a same-slot replacement; otherwise
 * the retained slot is released and the newly chosen pair is occupied atomically.
 */
export function choosePlan(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = loadCase(view, cx, row);
  if (item.status !== 'awaiting-replacement') {
    fail('case_state', 'A re-selected plan is only available while a slot is retained for replacement');
  }
  const hold = present(item.hold, 'Allocation');
  if (hold.assetId) {
    fail('case_state', 'The retained appointment already has an asset bound');
  }
  if (pendingCorrection(item)) {
    fail('correction_pending', 'Verify the latest correction before confirming a new plan');
  }
  const asset = loadAsset(view, cx, row);
  const slot = loadSlot(view, cx, row);
  const assessment = present(item.assessment, 'Assessment');
  const issues = mismatch(asset, assessment);
  if (issues.length) {
    fail('equipment_mismatch', issues.join(', '), 422);
  }
  if (asset.status !== 'available' || asset.withdrawal) {
    fail('unavailable', 'The selected equipment must currently be available');
  }
  if (!slot.kinds.includes(assessment.kind)) {
    fail('appointment_mismatch', 'Appointment is not for this equipment kind', 422);
  }

  if (slot.id === hold.slotId) {
    return bindToRetainedSlot(view, cx, item, asset, slot,
      row.correctionId !== undefined ? key(row, 'correctionId') : undefined,
      'correction-plan-chosen', 'same-slot-selection');
  }

  if (slot.status !== 'available') {
    fail('unavailable', 'The selected appointment must be free');
  }
  if (slot.startsAt <= cx.now) {
    fail('invalid_time', 'Appointment start must be in the future', 422);
  }
  if (slot.endsAt > item.targetAt) {
    fail('appointment_too_late', 'Appointment ends after the case target date', 422);
  }
  const retained = slotAt(view, hold.slotId, cx.actor);
  if (retained.status !== 'held' || retained.caseId !== item.id) {
    fail('slot_state', 'The retained appointment is no longer held for this case');
  }
  const retainedElapsed = cx.now >= retained.startsAt;
  const durationMinutes = (Date.parse(slot.endsAt) - Date.parse(slot.startsAt)) / 60_000;
  const expiresAt = addMinutes(slot.startsAt, Math.min(15, durationMinutes));
  const revisedCase: CaseRecord = {
    ...item,
    version: item.version + 1,
    status: 'reserved',
    hold: {
      assetId: asset.id,
      slotId: slot.id,
      assessmentRevision: assessment.revision,
      expiresAt,
      madeAt: cx.now,
    },
  };
  const releasedRetainedSlot: Slot = {
    ...retained,
    version: retained.version + 1,
    status: retainedElapsed ? 'cancelled' : 'available',
    caseId: undefined,
  };
  const heldAsset: Asset = {...asset, version: asset.version + 1, status: 'held', caseId: item.id};
  const heldSlot: Slot = {...slot, version: slot.version + 1, status: 'held', caseId: item.id};
  return commitCase(cx, 'correction-plan-chosen', revisedCase, {
    caseId: item.id, assetId: asset.id, slotId: slot.id,
    reason: 'reselected-from:' + hold.slotId,
  }, [
    {kind: 'case', value: revisedCase},
    {kind: 'slot', value: releasedRetainedSlot},
    {kind: 'asset', value: heldAsset},
    {kind: 'slot', value: heldSlot},
  ]);
}
