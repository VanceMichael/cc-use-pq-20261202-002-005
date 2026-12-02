import type {Unit} from '../core/store.js';
import {canonical} from '../core/store.js';
import {digest, member, owns} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {boundedTime, choice, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import type {Dispatch} from './dispatch.js';
import type {Lot} from '../plant/lots.js';
import {
  analyzeCase,
  auditOrgs,
  detectConflicts,
  nextCaseState,
  parseGap,
  parseSegment,
  parseWindows,
  resolveThreshold,
  transportForDispatch,
} from './coldchain.js';
import type {
  EvidenceBatch,
  EvidenceRuling,
  IntervalConfirmation,
  TempCase,
  TempReinspection,
  TempReleaseRecord,
  TempReturnRecord,
  TempVerification,
  TransportRecord,
} from './coldchain.js';

function optionalVersion(body: Json): number | undefined {
  if (body.version === undefined) {
    return undefined;
  }
  return version(body);
}

function requireDispatchRecord(tx: Unit, body: Json): Dispatch {
  const dispatch = tx.require<Dispatch>('dispatch', id(body, 'dispatch'));
  if (dispatch.state === 'cancelled') {
    fail('dispatch_state', '已撤销的运单不能登记温控核查资料');
  }
  return dispatch;
}

function requireSignedDispatch(tx: Unit, body: Json): Dispatch {
  const dispatch = requireDispatchRecord(tx, body);
  const expected = optionalVersion(body);
  if (expected !== undefined) {
    tx.assertVersion(dispatch, expected);
  }
  return dispatch;
}

/** 运输资料的登记范围：承运方本人，或运单上的品牌/工厂/门店岗位。 */
function authorizeTransport(actor: Actor, dispatch: Dispatch, carrier: string): void {
  if (actor.role === 'carrier') {
    if (carrier && carrier !== actor.org) {
      fail('forbidden', '承运方只能登记本企业承运的运输资料', 403);
    }
    return;
  }
  if (actor.role === 'warehouse') {
    member(actor, dispatch.destination, dispatch.plant);
    return;
  }
  if (actor.role === 'brand') {
    member(actor, dispatch.brand);
    return;
  }
  if (actor.role === 'plant' || actor.role === 'lab') {
    member(actor, dispatch.plant);
    return;
  }
  fail('forbidden', '该岗位无权登记运输温控资料', 403);
}

function parseRulings(body: Json, transport: TransportRecord): EvidenceRuling[] {
  if (body.rulings === undefined) {
    return [];
  }
  const evidenceIds = new Set(transport.evidence.map(batch => batch.id));
  return unique(list(body, 'rulings', 100).map(value => {
    const row = object(value);
    const evidence = id(row, 'evidence');
    if (!evidenceIds.has(evidence)) {
      fail('unknown_evidence', '核验裁定指向的资料批次不存在', 422);
    }
    const ruling = choice(row, 'ruling', ['accepted', 'rejected']);
    const item: EvidenceRuling = {evidence, ruling};
    if (typeof row.note === 'string') {
      item.note = text(row, 'note', 300);
    }
    return item;
  }), item => item.evidence);
}

/* ---------------- 运输区间与温控记录 ---------------- */

export function registerTransport(tx: Unit, body: Json): TransportRecord {
  const dispatch = requireDispatchRecord(tx, body);
  const carrier = typeof body.carrier === 'string' && body.carrier.trim()
    ? id(body, 'carrier')
    : tx.actor.role === 'carrier' ? tx.actor.org : '';
  authorizeTransport(tx.actor, dispatch, carrier);
  const transportId = id(body, 'transport');
  if (tx.find<TransportRecord>('transport', transportId)) {
    fail('already_exists', '运输温控记录编号已登记');
  }
  const metric = typeof body.metric === 'string' && body.metric.trim() ? id(body, 'metric') : undefined;
  const windows = parseWindows(body, dispatch);
  const segments = unique(list(body, 'segments', 100).map(value => parseSegment(value, dispatch)),
    segment => segment.id);
  const declaredGaps = body.gaps === undefined ? [] : list(body, 'gaps', 50).map(parseGap);
  const conflicts = detectConflicts(dispatch, segments, declaredGaps, tx.at);
  const batchId = typeof body.evidence === 'string' && body.evidence.trim()
    ? id(body, 'evidence') : transportId + ':initial';
  if (segments.length === 0 && declaredGaps.length === 0) {
    fail('transport_empty', '运输记录至少要包含一个区间或缺段说明', 422);
  }
  const batch: EvidenceBatch = {
    id: batchId,
    kind: 'initial',
    document: text(body, 'document', 260),
    carrier,
    submittedBy: tx.actor.id,
    submittedAt: tx.at,
    segments,
    gaps: declaredGaps,
    conflicts,
    note: typeof body.note === 'string' ? text(body, 'note', 300) : undefined,
  };
  const record = tx.insert<TransportRecord>('transport', {
    id: transportId,
    revision: 1,
    dispatch: dispatch.id,
    brand: dispatch.brand,
    plant: dispatch.plant,
    destination: dispatch.destination,
    carrier,
    metric,
    windows,
    evidence: [batch],
    confirmations: [],
  });
  for (const line of dispatch.lines) {
    tx.audit({
      kind: 'transport.recorded', subject: line.lot,
      orgs: auditOrgs(dispatch, carrier ? [carrier] : []),
      detail: {transport: record.id, batch: batch.id, segments: segments.length,
        gaps: declaredGaps.length + segments.reduce((n, s) => n + s.gaps.length, 0),
        conflicts: conflicts.length},
    });
  }
  tx.audit({
    kind: 'transport.registered', subject: record.id,
    orgs: auditOrgs(dispatch, carrier ? [carrier] : []),
    detail: {dispatch: dispatch.id, carrier, batch: batch.id, conflicts: conflicts.map(c => c.code)},
  });
  return record;
}

export function supplementTransport(tx: Unit, body: Json): TransportRecord {
  const current = tx.require<TransportRecord>('transport', id(body, 'transport'));
  tx.assertVersion(current, version(body));
  const dispatch = tx.require<Dispatch>('dispatch', current.dispatch);
  authorizeTransport(tx.actor, dispatch, current.carrier);
  const batchId = id(body, 'evidence');
  if (current.evidence.some(batch => batch.id === batchId)) {
    fail('evidence_exists', '该补交资料批次编号已登记');
  }
  const kind = body.kind === undefined ? 'supplement' : choice(body, 'kind', ['supplement', 'correction']);
  const segments = unique(list(body, 'segments', 100).map(value => parseSegment(value, dispatch)),
    segment => segment.id);
  const declaredGaps = body.gaps === undefined ? [] : list(body, 'gaps', 50).map(parseGap);
  if (segments.length === 0 && declaredGaps.length === 0) {
    fail('transport_empty', '补交记录至少要包含一个区间或缺段说明', 422);
  }
  const conflicts = detectConflicts(dispatch, segments, declaredGaps, tx.at);
  const batch: EvidenceBatch = {
    id: batchId,
    kind,
    document: text(body, 'document', 260),
    carrier: current.carrier,
    submittedBy: tx.actor.id,
    submittedAt: tx.at,
    segments,
    gaps: declaredGaps,
    conflicts,
    note: typeof body.note === 'string' ? text(body, 'note', 300) : undefined,
  };
  const next = tx.change<TransportRecord>('transport', current, {
    evidence: [...current.evidence, batch],
  });
  for (const line of dispatch.lines) {
    tx.audit({
      kind: 'transport.supplemented', subject: line.lot,
      orgs: auditOrgs(dispatch, current.carrier ? [current.carrier] : []),
      detail: {transport: current.id, batch: batchId, kind, conflicts: conflicts.length},
    });
  }
  tx.audit({
    kind: 'transport.supplement-added', subject: current.id,
    orgs: auditOrgs(dispatch, current.carrier ? [current.carrier] : []),
    detail: {batch: batchId, kind, conflicts: conflicts.map(c => c.code)},
  });
  return next;
}

export function reconfirmIntervals(tx: Unit, body: Json): TransportRecord {
  const current = tx.require<TransportRecord>('transport', id(body, 'transport'));
  tx.assertVersion(current, version(body));
  const dispatch = tx.require<Dispatch>('dispatch', current.dispatch);
  if (tx.actor.role === 'carrier') {
    member(tx.actor, current.carrier);
  } else {
    owns(tx.actor, current.brand, 'brand');
  }
  const confirmationId = id(body, 'confirmation');
  if (current.confirmations.some(item => item.id === confirmationId)) {
    fail('confirmation_exists', '该运输区间确认编号已登记');
  }
  const lots = new Set(dispatch.lines.map(line => line.lot));
  const intervals = unique(list(body, 'intervals', 60).map(value => {
    const row = object(value);
    const startAt = instant(row.startAt);
    const endAt = instant(row.endAt);
    if (Date.parse(startAt) >= Date.parse(endAt)) {
      fail('interval_order', '约定运输区间起止时间无效', 422);
    }
    const interval: IntervalConfirmation['intervals'][number] = {id: id(row, 'id'), startAt, endAt};
    if (row.lines !== undefined) {
      interval.lines = unique(list(row, 'lines', 80).map(v => id({value: v}, 'value')), item => item);
      if (interval.lines.some(lot => !lots.has(lot))) {
        fail('unknown_line', '约定区间挂载的批次不在该运单发货行内', 422);
      }
    }
    return interval;
  }), item => item.id);
  const confirmation: IntervalConfirmation = {
    id: confirmationId,
    sequence: current.confirmations.length + 1,
    at: tx.at,
    by: tx.actor.id,
    document: id(body, 'document'),
    intervals,
  };
  const next = tx.change<TransportRecord>('transport', current, {
    confirmations: [...current.confirmations, confirmation],
  });
  tx.audit({
    kind: 'transport.intervals-reconfirmed', subject: current.id,
    orgs: auditOrgs(dispatch, current.carrier ? [current.carrier] : []),
    detail: {confirmation: confirmationId, sequence: confirmation.sequence, intervals: intervals.length},
  });
  for (const line of dispatch.lines) {
    tx.audit({
      kind: 'transport.intervals-reconfirmed', subject: line.lot,
      orgs: auditOrgs(dispatch),
      detail: {transport: current.id, confirmation: confirmationId},
    });
  }
  return next;
}

/* ---------------- 签收后待查留置 ---------------- */

export function openTempCase(tx: Unit, body: Json): TempCase {
  const dispatch = requireSignedDispatch(tx, body);
  if (!dispatch.arrival) {
    fail('receipt_required', '门店须先按实际收件签收，才能登记待查留置');
  }
  owns(tx.actor, dispatch.destination, 'warehouse');
  const caseId = id(body, 'case');
  if (tx.all<TempCase>('tempCase').some(item => item.dispatch === dispatch.id)) {
    fail('case_exists', '该运单已经登记过温控待查案卷');
  }
  const receiptLines = new Map(dispatch.arrival.lines.map(line => [line.lot, line]));
  const lines = unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const lot = id(row, 'lot');
    const receipt = receiptLines.get(lot);
    if (!receipt) {
      fail('unknown_line', '待查行找不到对应的签收行', 422);
    }
    const retained = integer(row, 'retained', 1, receipt.received);
    return {lot, received: receipt.received, retained, released: 0, returned: 0};
  }), line => line.lot);
  const current = tx.insert<TempCase>('tempCase', {
    id: caseId,
    revision: 1,
    dispatch: dispatch.id,
    brand: dispatch.brand,
    plant: dispatch.plant,
    destination: dispatch.destination,
    openedAt: tx.at,
    openedBy: tx.actor.id,
    signedAt: dispatch.arrival.signedAt,
    reason: typeof body.reason === 'string' ? text(body, 'reason', 300) : undefined,
    lines,
    state: 'open',
    verificationIds: [],
    releases: [],
    returns: [],
  });
  tx.change('dispatch', dispatch, {});
  tx.audit({
    kind: 'temperature.case-opened', subject: caseId,
    orgs: auditOrgs(dispatch),
    detail: {dispatch: dispatch.id, code: dispatch.arrival.code, lines: lines.map(l => ({...l}))},
  });
  for (const line of lines) {
    tx.audit({
      kind: 'temperature.pending-recorded', subject: line.lot,
      orgs: auditOrgs(dispatch),
      detail: {case: caseId, dispatch: dispatch.id, received: line.received, retained: line.retained},
    });
  }
  return current;
}

/* ---------------- 材料核验与再次判定依据 ---------------- */

export function verifyTemperature(tx: Unit, body: Json): TempVerification {
  const current = tx.require<TempCase>('tempCase', id(body, 'case'));
  tx.assertVersion(current, version(body));
  owns(tx.actor, current.plant, 'lab', 'plant');
  const dispatch = tx.require<Dispatch>('dispatch', current.dispatch);
  const transport = transportForDispatch(tx, current.dispatch);
  if (!transport) {
    fail('transport_missing', '尚未登记该运单的运输区间与温控记录，无法核验材料');
  }
  const rulings = parseRulings(body, transport);
  const analysis = analyzeCase(tx, current, tx.at, rulings);
  const verificationId = id(body, 'verification');
  if (tx.find<TempVerification>('tempVerification', verificationId)) {
    fail('already_exists', '核验结论编号已登记');
  }
  const stampedRulings: EvidenceRuling[] = analysis.rulings.map(item => ({
    ...item, by: tx.actor.id, at: tx.at,
  }));
  const verification = tx.insert<TempVerification>('tempVerification', {
    id: verificationId,
    revision: 1,
    caseId: current.id,
    transport: transport.id,
    dispatch: current.dispatch,
    by: tx.actor.id,
    at: tx.at,
    fingerprint: analysis.fingerprint,
    evidenceRevision: analysis.evidenceRevision,
    rulings: stampedRulings,
    lines: analysis.lines,
    note: typeof body.note === 'string' ? text(body, 'note', 400) : undefined,
  });
  const next = tx.change<TempCase>('tempCase', current, {
    verificationIds: [...current.verificationIds, verificationId],
    state: 'verified',
  });
  tx.audit({
    kind: 'temperature.verified', subject: verificationId,
    orgs: auditOrgs(dispatch),
    detail: {case: current.id, fingerprint: verification.fingerprint,
      lines: analysis.lines.map(line => ({lot: line.lot, status: line.status,
        evidenceClear: line.evidenceClear, releasableUnits: line.releasableUnits}))},
  });
  for (const line of analysis.lines) {
    tx.audit({
      kind: 'temperature.verified', subject: line.lot,
      orgs: auditOrgs(dispatch),
      detail: {case: current.id, verification: verificationId, status: line.status,
        releasableUnits: line.releasableUnits},
    });
  }
  return verification;
}

/* ---------------- 质量复检 ---------------- */

export function recordTempReinspection(tx: Unit, body: Json): TempReinspection {
  const current = tx.require<TempCase>('tempCase', id(body, 'case'));
  tx.assertVersion(current, version(body));
  owns(tx.actor, current.plant, 'lab');
  const line = current.lines.find(item => item.lot === id(body, 'lot'));
  if (!line) {
    fail('unknown_line', '复检批次不在待查案卷行内', 422);
  }
  const transport = transportForDispatch(tx, current.dispatch);
  const lot = tx.require<Lot>('lot', line.lot);
  const threshold = resolveThreshold(tx, lot, transport?.metric);
  if (!threshold) {
    fail('temperature_terms', '适用合成产品条款没有温度阈值，不能登记温控复检', 422);
  }
  const units = integer(body, 'units', 1, line.retained);
  const prior = tx.all<TempReinspection>('tempReinspection')
    .filter(item => item.caseId === current.id && item.lot === line.lot)
    .reduce((sum, item) => sum + item.units, 0);
  const pending = line.retained - line.released - line.returned;
  if (prior + units > pending) {
    fail('reinspection_quantity', '复检数量不能超过仍在指定地点留置等待的数量');
  }
  const collectedAt = instant(body.collectedAt);
  boundedTime(collectedAt, current.openedAt, tx.at);
  const readings = unique(list(body, 'readings', 30).map(value => {
    const row = object(value);
    return {name: id(row, 'name'), unit: text(row, 'unit', 30), value: integer(row, 'value', -1_000_000)};
  }), item => item.name);
  const temperatureReading = readings.find(item => item.name === threshold.name && item.unit === threshold.unit);
  if (!temperatureReading) {
    fail('reinspection_metric', '复检读数必须包含适用温度阈值项 ' + threshold.name + '（' + threshold.unit + '）', 422);
  }
  const findings: TempReinspection['findings'] = [];
  if (temperatureReading.value < threshold.minimum) {
    findings.push({name: threshold.name, reason: 'below', actual: temperatureReading.value, bound: threshold.minimum});
  }
  if (temperatureReading.value > threshold.maximum) {
    findings.push({name: threshold.name, reason: 'above', actual: temperatureReading.value, bound: threshold.maximum});
  }
  const inspectionId = id(body, 'reinspection');
  if (tx.find<TempReinspection>('tempReinspection', inspectionId)) {
    fail('already_exists', '复检记录编号已登记');
  }
  const record = tx.insert<TempReinspection>('tempReinspection', {
    id: inspectionId,
    revision: 1,
    caseId: current.id,
    dispatch: current.dispatch,
    lot: line.lot,
    units,
    location: text(body, 'location', 120),
    report: id(body, 'report'),
    collectedAt,
    recordedAt: tx.at,
    operator: tx.actor.id,
    readings,
    threshold,
    findings,
    result: findings.length ? 'failed' : 'passed',
    fingerprint: digest(canonical({caseId: current.id, lot: line.lot, units,
      report: body.report, collectedAt, readings, location: recordLocation(body)})),
  });
  tx.change('tempCase', current, {});
  const dispatch = tx.require<Dispatch>('dispatch', current.dispatch);
  tx.audit({
    kind: 'temperature.reinspected', subject: line.lot,
    orgs: auditOrgs(dispatch),
    detail: {case: current.id, reinspection: record.id, units, location: record.location,
      result: record.result, findings},
  });
  tx.audit({
    kind: 'temperature.reinspection-recorded', subject: current.id,
    orgs: auditOrgs(dispatch),
    detail: {reinspection: record.id, lot: line.lot, units, result: record.result},
  });
  return record;
}

function recordLocation(body: Json): string {
  return text(body, 'location', 120);
}

/* ---------------- 品牌按实物与条款解除 ---------------- */

interface ReleaseLineInput {
  lot: string;
  units: number;
  reinspection?: string;
}

export function releaseTemperature(tx: Unit, body: Json): TempCase {
  const current = tx.require<TempCase>('tempCase', id(body, 'case'));
  tx.assertVersion(current, version(body));
  owns(tx.actor, current.brand, 'brand');
  const verificationId = id(body, 'verification');
  const verification = tx.require<TempVerification>('tempVerification', verificationId);
  if (verification.caseId !== current.id || current.verificationIds.at(-1) !== verification.id) {
    fail('verification_scope', '解除数量必须基于本案最新一次核验结论');
  }
  const providedFingerprint = typeof body.verificationFingerprint === 'string'
    ? text(body, 'verificationFingerprint', 128) : undefined;
  if (providedFingerprint && providedFingerprint !== verification.fingerprint) {
    fail('verification_stale', '核验指纹不符，请以当前核验结论为准');
  }
  // 用当前全部资料重算：补交更正或区间重新确认后，旧结论指纹必然变化。
  const analysis = analyzeCase(tx, current, tx.at);
  if (analysis.fingerprint !== verification.fingerprint) {
    fail('verification_stale', '运输补送资料或约定区间已更新，旧核验/复检决定不能放行当前范围以外的货，请重新核验');
  }
  const releaseId = id(body, 'release');
  if (current.releases.some(record => record.id === releaseId)) {
    fail('already_exists', '解除决定编号已登记');
  }
  const inputs = unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const input: ReleaseLineInput = {lot: id(row, 'lot'), units: integer(row, 'units', 1, 1_000_000)};
    if (typeof row.reinspection === 'string' && row.reinspection.trim()) {
      input.reinspection = id(row, 'reinspection');
    }
    return input;
  }), item => item.lot);
  const reason = text(body, 'reason', 300);
  const updatedLines = current.lines.map(line => ({...line}));
  const records: TempReleaseRecord[] = [];
  for (const input of inputs) {
    const line = updatedLines.find(item => item.lot === input.lot);
    if (!line) {
      fail('unknown_line', '解除行不在待查案卷内', 422);
    }
    const verdict = analysis.lines.find(item => item.lot === input.lot);
    if (!verdict) {
      fail('temperature_analysis', '缺少该批次的核验结论', 409);
    }
    if (input.reinspection) {
      const reinspection = tx.require<TempReinspection>('tempReinspection', input.reinspection);
      if (reinspection.caseId !== current.id || reinspection.lot !== input.lot ||
          reinspection.result !== 'passed') {
        fail('reinspection_scope', '引用的复检记录不属于本案该批次或复检未通过');
      }
    }
    if (line.released + input.units > verdict.releasableUnits) {
      fail('release_scope',
        '按当前运输区间与适用阈值，' + input.lot + ' 最多可解除 ' + verdict.releasableUnits +
        ' 件；缺段或超温时段覆盖的实物不能凭旧决定放行');
    }
    if (line.released + input.units + line.returned > line.retained) {
      fail('release_quantity', '解除数量超过该批次登记留置数量');
    }
    line.released += input.units;
    records.push({
      id: releaseId,
      lot: input.lot,
      units: input.units,
      verification: verification.id,
      verificationFingerprint: verification.fingerprint,
      reinspection: input.reinspection,
      reason,
      by: tx.actor.id,
      at: tx.at,
    });
  }
  const provisional: TempCase = {...current, lines: updatedLines, verificationIds: current.verificationIds};
  const next = tx.change<TempCase>('tempCase', current, {
    lines: updatedLines,
    releases: [...current.releases, ...records],
    state: nextCaseState(provisional),
  });
  const dispatch = tx.require<Dispatch>('dispatch', current.dispatch);
  tx.audit({
    kind: 'temperature.released', subject: current.id,
    orgs: auditOrgs(dispatch),
    detail: {release: releaseId, verification: verification.id, lines: records.map(r => ({lot: r.lot, units: r.units}))},
  });
  for (const record of records) {
    tx.audit({
      kind: 'temperature.released', subject: record.lot,
      orgs: auditOrgs(dispatch),
      detail: {case: current.id, release: releaseId, units: record.units,
        verification: verification.id, reinspection: record.reinspection},
    });
  }
  return next;
}

/* ---------------- 留置货退回 ---------------- */

interface ReturnLineInput {
  id: string;
  lot: string;
  units: number;
  reference: string;
  occurredAt?: Instant;
  note?: string;
}

export function returnTemperature(tx: Unit, body: Json): TempCase {
  const current = tx.require<TempCase>('tempCase', id(body, 'case'));
  tx.assertVersion(current, version(body));
  const location = body.location === undefined
    ? 'destination'
    : choice(body, 'location', ['destination', 'plant']);
  if (location === 'destination') {
    owns(tx.actor, current.destination, 'warehouse');
  } else {
    owns(tx.actor, current.plant, 'warehouse');
  }
  const inputs = unique(list(body, 'returns', 80).map(value => {
    const row = object(value);
    const item: ReturnLineInput = {
      id: id(row, 'id'),
      lot: id(row, 'lot'),
      units: integer(row, 'units', 1, 1_000_000),
      reference: id(row, 'reference'),
    };
    if (typeof row.occurredAt === 'string') {
      item.occurredAt = instant(row.occurredAt);
    }
    if (typeof row.note === 'string') {
      item.note = text(row, 'note', 300);
    }
    return item;
  }), item => item.id);
  const updatedLines = current.lines.map(line => ({...line}));
  const records: TempReturnRecord[] = [];
  for (const input of inputs) {
    const line = updatedLines.find(item => item.lot === input.lot);
    if (!line) {
      fail('unknown_line', '退回行不在待查案卷内', 422);
    }
    if (current.returns.some(record => record.id === input.id) ||
        records.some(record => record.id === input.id)) {
      fail('already_exists', '退回记录编号已登记');
    }
    if ([...current.returns, ...records].some(record => record.reference === input.reference)) {
      fail('return_reference', '该退回处置凭据编号已经登记');
    }
    if (input.occurredAt) {
      boundedTime(input.occurredAt, current.openedAt, tx.at);
    }
    if (line.released + line.returned + input.units > line.retained) {
      fail('return_quantity', '退回数量超过该批次尚未解除、仍在留置核对的数量；路上的货不能计作退回处置');
    }
    line.returned += input.units;
    records.push({
      id: input.id,
      lot: input.lot,
      units: input.units,
      location,
      occurredAt: input.occurredAt ?? tx.at,
      reference: input.reference,
      note: input.note,
      by: tx.actor.id,
      at: tx.at,
    });
  }
  const provisional: TempCase = {...current, lines: updatedLines};
  const next = tx.change<TempCase>('tempCase', current, {
    lines: updatedLines,
    returns: [...current.returns, ...records],
    state: nextCaseState(provisional),
  });
  const dispatch = tx.require<Dispatch>('dispatch', current.dispatch);
  tx.audit({
    kind: 'temperature.returned', subject: current.id,
    orgs: auditOrgs(dispatch),
    detail: {location, returns: records.map(r => ({id: r.id, lot: r.lot, units: r.units, reference: r.reference}))},
  });
  for (const record of records) {
    tx.audit({
      kind: 'temperature.returned', subject: record.lot,
      orgs: auditOrgs(dispatch),
      detail: {case: current.id, return: record.id, units: record.units, location, reference: record.reference},
    });
  }
  return next;
}
