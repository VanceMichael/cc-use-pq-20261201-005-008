import type {Actor, Asset, CaseRecord, Correction, CorrectionStatus, EquipmentKind, Slot} from './contracts.js';
import {assertRole, fail} from './contracts.js';
import {mismatch} from './station.js';
import type {View} from './state.js';
import {caseAt} from './state.js';

const natural = new Intl.Collator('en', {numeric: true});

export interface Candidate {
  readonly assetId: string;
  readonly assetVersion: number;
  readonly slotId: string;
  readonly slotVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly specialist: string;
  readonly spareWidthMm: number;
}

export interface RetainedSlotView {
  readonly slotId: string;
  readonly slotVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly specialist: string;
  readonly status: Slot['status'];
  readonly expiresAt: string;
  readonly commitmentExpired: boolean;
}

export interface PlanningResult {
  readonly asOf: string;
  readonly sequence: number;
  readonly caseId: string;
  readonly caseVersion: number;
  readonly assessmentRevision: number;
  readonly candidates: readonly Candidate[];
  /** The slot still kept for the family while a replacement is arranged. */
  readonly retained: RetainedSlotView | null;
  /** Compatible currently-available assets that can be bound into the retained slot. */
  readonly retainedCandidates: readonly Candidate[];
  readonly assetIssues: Readonly<Record<string, number>>;
  readonly appointmentIssues: Readonly<Record<string, number>>;
  readonly truncated: boolean;
}

function countIssue(issues: Map<string, number>, issue: string): void {
  issues.set(issue, (issues.get(issue) ?? 0) + 1);
}

function compareAssets(left: Asset, right: Asset): number {
  return left.widthMm - right.widthMm ||
    (left.availableSince ?? '').localeCompare(right.availableSince ?? '') ||
    natural.compare(left.id, right.id);
}

function compareSlots(left: Slot, right: Slot): number {
  return left.startsAt.localeCompare(right.startsAt) ||
    left.endsAt.localeCompare(right.endsAt) ||
    natural.compare(left.specialist, right.specialist) ||
    natural.compare(left.id, right.id);
}

function countSort(issues: Map<string, number>): Readonly<Record<string, number>> {
  return Object.fromEntries([...issues.entries()].sort(([a], [b]) => natural.compare(a, b)));
}

export function candidatePlans(view: View, actor: Actor, id: string, at: string, maximum: number): PlanningResult {
  assertRole(actor, 'intake', 'assessor', 'supervisor');
  const item = caseAt(view, id, actor);
  const assessment = item.assessment;
  if ((item.status !== 'assessed' && item.status !== 'awaiting-replacement') || !assessment) {
    return fail('case_state', 'Candidates need a current assessment and no complete allocation');
  }
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100) {
    return fail('invalid_limit', 'Plan limit must be between 1 and 100', 400);
  }

  const assets: Asset[] = [];
  const slots: Slot[] = [];
  const assetIssues = new Map<string, number>();
  const appointmentIssues = new Map<string, number>();
  for (const asset of view.assets.values()) {
    if (asset.station !== actor.station || asset.kind !== assessment.kind) {
      continue;
    }
    if (asset.status !== 'available') {
      countIssue(assetIssues, asset.status);
      continue;
    }
    const reasons = mismatch(asset, assessment);
    if (reasons.length) {
      for (const reason of reasons) {
        countIssue(assetIssues, reason);
      }
      continue;
    }
    assets.push(asset);
  }
  for (const slot of view.slots.values()) {
    if (slot.station !== actor.station) {
      continue;
    }
    if (slot.status !== 'available') {
      countIssue(appointmentIssues, slot.status);
    } else if (slot.startsAt <= at) {
      countIssue(appointmentIssues, 'already-started');
    } else if (slot.endsAt > item.targetAt) {
      countIssue(appointmentIssues, 'after-target');
    } else if (!slot.kinds.includes(assessment.kind)) {
      countIssue(appointmentIssues, 'different-kind');
    } else {
      slots.push(slot);
    }
  }
  assets.sort(compareAssets);
  slots.sort(compareSlots);
  const plans: Candidate[] = [];
  outer: for (const slot of slots) {
    for (const asset of assets) {
      if (plans.length >= maximum) {
        break outer;
      }
      plans.push({
        assetId: asset.id,
        assetVersion: asset.version,
        slotId: slot.id,
        slotVersion: slot.version,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        specialist: slot.specialist,
        spareWidthMm: asset.widthMm - assessment.minWidthMm,
      });
    }
  }

  let retained: RetainedSlotView | null = null;
  const retainedCandidates: Candidate[] = [];
  if (item.status === 'awaiting-replacement' && item.hold) {
    const retainedSlot = view.slots.get(item.hold.slotId);
    if (retainedSlot && retainedSlot.station === actor.station) {
      retained = {
        slotId: retainedSlot.id,
        slotVersion: retainedSlot.version,
        startsAt: retainedSlot.startsAt,
        endsAt: retainedSlot.endsAt,
        specialist: retainedSlot.specialist,
        status: retainedSlot.status,
        expiresAt: item.hold.expiresAt,
        commitmentExpired: item.hold.expiresAt <= at,
      };
      for (const asset of assets) {
        retainedCandidates.push({
          assetId: asset.id,
          assetVersion: asset.version,
          slotId: retainedSlot.id,
          slotVersion: retainedSlot.version,
          startsAt: retainedSlot.startsAt,
          endsAt: retainedSlot.endsAt,
          specialist: retainedSlot.specialist,
          spareWidthMm: asset.widthMm - assessment.minWidthMm,
        });
      }
    }
  }

  return {
    asOf: at, sequence: view.sequence, caseId: item.id, caseVersion: item.version,
    assessmentRevision: assessment.revision, candidates: plans,
    retained, retainedCandidates: retainedCandidates.slice(0, maximum),
    assetIssues: countSort(assetIssues), appointmentIssues: countSort(appointmentIssues),
    truncated: assets.length * slots.length > maximum,
  };
}

export interface CaseGuidance {
  readonly nextAction: string;
  readonly blockingCode?: string;
  readonly blockingReason?: string;
  readonly activeCorrectionId?: string;
  readonly correctionStatus?: CorrectionStatus;
  readonly correctionScope?: Correction['scope'];
  readonly commitmentExpired?: boolean;
}

export function caseGuidance(item: CaseRecord, at: string, role?: Actor['role']): CaseGuidance {
  const corrections = item.corrections ?? [];
  const pending = [...corrections].reverse().find(correction => correction.status === 'pending');
  const commitmentExpired = Boolean(item.hold && item.hold.expiresAt <= at);

  if (pending) {
    if (pending.scope === 'follow-up') {
      return {
        nextAction: role === 'assessor' || role === 'supervisor' ? 'verify-follow-up-correction' : 'follow-up-awaiting-verification',
        activeCorrectionId: pending.id, correctionStatus: 'pending', correctionScope: 'follow-up',
        commitmentExpired,
      };
    }
    return {
      nextAction: role === 'assessor' || role === 'supervisor' ? 'verify-correction' : 'await-correction-verification',
      blockingCode: 'correction_pending',
      blockingReason: `Correction ${pending.id} is awaiting verification; the original basis cannot be used for fitting or handover`,
      activeCorrectionId: pending.id, correctionStatus: 'pending', correctionScope: 'appointment',
      commitmentExpired,
    };
  }

  if (item.status === 'awaiting-replacement') {
    return {
      nextAction: role === 'intake' || role === 'supervisor'
        ? 'bind-replacement-or-choose-plan'
        : 'await-replacement',
      blockingCode: commitmentExpired ? 'commitment_expired' : undefined,
      blockingReason: commitmentExpired
        ? 'The original commitment window has expired; expire the reservation or confirm a re-selected plan'
        : 'The specialist slot is retained; bind a matching replacement asset or confirm another plan',
      correctionStatus: 'confirmed', correctionScope: 'appointment', commitmentExpired,
    };
  }

  if (item.pendingRefitCorrectionId) {
    return {
      nextAction: role === 'assessor' || role === 'supervisor' ? 'record-refit' : 'wait-for-refit',
      blockingCode: 'refit_required',
      blockingReason: `Correction ${item.pendingRefitCorrectionId} requires an effective re-fitting before handover`,
      activeCorrectionId: item.pendingRefitCorrectionId,
      correctionStatus: 'confirmed', correctionScope: 'appointment', commitmentExpired,
    };
  }

  switch (item.status) {
    case 'open':
      return {nextAction: 'assess'};
    case 'assessed':
      return {nextAction: 'find-equipment-and-appointment'};
    case 'reserved':
      return {
        nextAction: commitmentExpired ? 'expire-reservation' : 'record-fitting-or-release',
        blockingCode: commitmentExpired ? 'commitment_expired' : undefined,
        blockingReason: commitmentExpired ? 'The arrival window has elapsed; expire the reservation or renew arrangements' : undefined,
        commitmentExpired,
      };
    case 'fitting':
      return {nextAction: 'record-handover'};
    case 'on-loan':
      return {nextAction: 'receive-equipment'};
    case 'returning':
      return {nextAction: 'check-return'};
    default:
      return {nextAction: 'none'};
  }
}

export interface WorkCard {
  readonly id: string;
  readonly status: CaseRecord['status'];
  readonly priority: CaseRecord['priority'];
  readonly kind: EquipmentKind;
  readonly targetAt: string;
  readonly openedAt: string;
  readonly version: number;
  readonly nextAction: string;
  readonly deadline: string;
  readonly overdue: boolean;
  readonly blockingCode?: string;
  readonly blockingReason?: string;
  readonly correctionId?: string;
  readonly correctionStatus?: CorrectionStatus;
}

function workCard(item: CaseRecord, at: string, role?: Actor['role']): WorkCard {
  const status = item.status;
  let deadline = item.targetAt;
  const guidance = caseGuidance(item, at, role);
  if (status === 'reserved' || status === 'awaiting-replacement') {
    deadline = item.hold?.expiresAt ?? deadline;
  }
  if (status === 'on-loan') {
    deadline = item.handover?.dueAt ?? deadline;
  }
  return {
    id: item.id, status, priority: item.priority, targetAt: item.targetAt,
    kind: item.requestedKind, openedAt: item.openedAt, version: item.version,
    nextAction: guidance.nextAction, deadline,
    overdue: guidance.nextAction !== 'none' && deadline <= at,
    blockingCode: guidance.blockingCode,
    blockingReason: guidance.blockingReason,
    correctionId: guidance.activeCorrectionId,
    correctionStatus: guidance.correctionStatus,
  };
}

const byRole: Readonly<Record<Actor['role'], readonly CaseRecord['status'][]>> = {
  assessor: ['open', 'reserved', 'awaiting-replacement', 'fitting'],
  intake: ['open', 'assessed', 'reserved', 'awaiting-replacement'],
  dispatch: ['fitting', 'on-loan'],
  stock: ['returning'],
  supervisor: ['open', 'assessed', 'reserved', 'awaiting-replacement', 'fitting', 'on-loan', 'returning'],
};

export function workQueue(view: View, actor: Actor, at: string): WorkCard[] {
  const statuses = byRole[actor.role];
  return [...view.cases.values()]
    .filter(item => item.station === actor.station && statuses.includes(item.status))
    .map(item => workCard(item, at, actor.role))
    .sort((left, right) =>
      Number(right.overdue) - Number(left.overdue) ||
      Number(right.priority === 'urgent') - Number(left.priority === 'urgent') ||
      left.deadline.localeCompare(right.deadline) ||
      left.openedAt.localeCompare(right.openedAt) ||
      natural.compare(left.id, right.id));
}

function basisSource(item: CaseRecord): string {
  const revision = item.assessment?.revision;
  const viaCorrection = (item.corrections ?? []).find(correction =>
    correction.status === 'confirmed' && correction.assessmentRevision === revision);
  return viaCorrection ? 'correction:' + viaCorrection.id : 'assessment';
}

export function caseDetail(view: View, actor: Actor, id: string, at: string) {
  const item = caseAt(view, id, actor);
  const {reference, contactChannel, district} = item.applicant;
  const contact = actor.role === 'intake' || actor.role === 'dispatch';
  const guidance = caseGuidance(item, at, actor.role);
  const allCorrections = item.corrections ?? [];
  const activeCorrection = [...allCorrections].reverse().find(correction => correction.status === 'pending')
    ?? (item.pendingRefitCorrectionId
      ? allCorrections.find(correction => correction.id === item.pendingRefitCorrectionId)
      : undefined)
    ?? allCorrections[allCorrections.length - 1];
  let retainedSlot: RetainedSlotView | null = null;
  if (item.status === 'awaiting-replacement' && item.hold) {
    const slot = view.slots.get(item.hold.slotId);
    if (slot) {
      retainedSlot = {
        slotId: slot.id, slotVersion: slot.version, startsAt: slot.startsAt, endsAt: slot.endsAt,
        specialist: slot.specialist, status: slot.status, expiresAt: item.hold.expiresAt,
        commitmentExpired: item.hold.expiresAt <= at,
      };
    }
  }
  return {
    ...workCard(item, at, actor.role),
    applicant: contact ? {reference, contactChannel, district} : {reference, district},
    assessment: item.assessment,
    currentBasis: item.assessment ? {
      revision: item.assessment.revision,
      source: basisSource(item),
      profile: {
        kind: item.assessment.kind,
        minWidthMm: item.assessment.minWidthMm,
        maxWidthMm: item.assessment.maxWidthMm,
        loadKg: item.assessment.loadKg,
        requiredFeatures: item.assessment.requiredFeatures,
      },
    } : null,
    corrections: item.corrections ?? [],
    activeCorrection: activeCorrection ?? null,
    assessmentHistory: item.assessmentHistory ?? [],
    fittingHistory: item.fittingHistory ?? [],
    pendingRefitCorrectionId: item.pendingRefitCorrectionId,
    guidance,
    retainedSlot,
    hold: item.hold,
    fitting: item.fitting,
    handover: item.handover,
    returnReceipt: item.returnReceipt,
    closedAt: item.closedAt,
    closeReason: item.closeReason,
  };
}

export function caseCorrections(view: View, actor: Actor, id: string) {
  const item = caseAt(view, id, actor);
  return {
    caseId: item.id, caseVersion: item.version, caseStatus: item.status, sequence: view.sequence,
    items: item.corrections ?? [],
  };
}

export interface CorrectionRow extends Correction {
  readonly caseStatus: CaseRecord['status'];
  readonly caseVersion: number;
}

export function listCorrections(
  view: View,
  actor: Actor,
  filter: {status?: CorrectionStatus; scope?: Correction['scope']} = {},
): {sequence: number; items: readonly CorrectionRow[]} {
  const items: CorrectionRow[] = [];
  for (const item of view.cases.values()) {
    if (item.station !== actor.station) {
      continue;
    }
    for (const correction of item.corrections ?? []) {
      if (filter.status && correction.status !== filter.status) {
        continue;
      }
      if (filter.scope && correction.scope !== filter.scope) {
        continue;
      }
      items.push({...correction, caseStatus: item.status, caseVersion: item.version});
    }
  }
  items.sort((left, right) =>
    left.reportedAt.localeCompare(right.reportedAt) ||
    natural.compare(left.caseId, right.caseId) ||
    left.seq - right.seq);
  return {sequence: view.sequence, items};
}

export function correctionLookup(view: View, actor: Actor, id: string) {
  for (const item of view.cases.values()) {
    if (item.station !== actor.station) {
      continue;
    }
    const correction = (item.corrections ?? []).find(row => row.id === id);
    if (correction) {
      return {
        sequence: view.sequence, caseId: item.id, caseVersion: item.version,
        caseStatus: item.status, correction,
      };
    }
  }
  return fail('not_found', 'Correction was not found at this station', 404);
}

export function stationInventory(view: View, actor: Actor) {
  assertRole(actor, 'stock', 'supervisor', 'intake');
  return [...view.assets.values()]
    .filter(item => item.station === actor.station)
    .sort((left, right) => left.kind.localeCompare(right.kind) || natural.compare(left.id, right.id))
    .map(item => ({
      id: item.id, serial: item.serial, kind: item.kind, status: item.status,
      version: item.version, widthMm: item.widthMm, loadKg: item.loadKg,
      features: item.features, inspectedAt: item.inspectedAt,
      availableSince: item.availableSince, caseId: item.caseId,
      withdrawal: item.withdrawal,
    }));
}

export function stationCalendar(view: View, actor: Actor, from: string, until: string) {
  if (until <= from || Date.parse(until) - Date.parse(from) > 31 * 24 * 60 * 60_000) {
    return fail('invalid_interval', 'Calendar interval must span at most 31 days', 422);
  }
  return [...view.slots.values()]
    .filter(item => item.station === actor.station && item.startsAt < until && item.endsAt > from)
    .filter(item => actor.role !== 'assessor' || item.specialist === actor.id)
    .sort(compareSlots)
    .map(item => {
      const linkedCase = item.caseId ? view.cases.get(item.caseId) : undefined;
      const activeCorrection = linkedCase
        ? (linkedCase.corrections ?? []).filter(correction => correction.status === 'pending').at(-1)
        : undefined;
      return {
        id: item.id, startsAt: item.startsAt, endsAt: item.endsAt, specialist: item.specialist,
        kinds: item.kinds, status: item.status, caseId: item.caseId, version: item.version,
        caseStatus: linkedCase?.status,
        correctionStatus: activeCorrection?.status ??
          (linkedCase?.pendingRefitCorrectionId ? 'confirmed-refit' : undefined),
        correctionId: activeCorrection?.id ?? linkedCase?.pendingRefitCorrectionId,
      };
    });
}

export function caseHistory(view: View, actor: Actor, id: string) {
  assertRole(actor, 'supervisor', 'intake');
  caseAt(view, id, actor);
  return view.audits.filter(event => event.station === actor.station && event.metadata.caseId === id);
}
