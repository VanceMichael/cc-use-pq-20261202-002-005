import type {Entity, View} from '../core/store.js';
import {canonical} from '../core/store.js';
import {digest, member} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {fail, id, instant, integer, list, object, text, unique} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import type {AgreementVersion, Metric} from '../commission/agreement.js';
import type {Lot} from '../plant/lots.js';
import type {Dispatch} from './dispatch.js';
import {recoveryFor, shippingParties} from './dispatch.js';
import {recallsFor} from './recallScope.js';

/* ---------------- 运输温控事实 ---------------- */

export interface TempReading {
  at: Instant;
  value: number;
}
export interface TempInterval {
  startAt: Instant;
  endAt: Instant;
}
export interface TempSegment extends TempInterval {
  id: string;
  loadAt?: Instant;
  unloadAt?: Instant;
  lines?: string[];
  readings: TempReading[];
  gaps: TempInterval[];
  note?: string;
}
export interface EvidenceConflict {
  code: 'outside-handling-window' | 'segment-order';
  segment?: string;
  detail: string;
  interval?: TempInterval;
}
export interface EvidenceBatch {
  id: string;
  kind: 'initial' | 'supplement' | 'correction';
  document: string;
  carrier: string;
  submittedBy: string;
  submittedAt: Instant;
  segments: TempSegment[];
  gaps: TempInterval[];
  conflicts: EvidenceConflict[];
  note?: string;
}
export interface LineWindow extends TempInterval {
  lot: string;
}
export interface ConfirmedInterval extends TempInterval {
  id: string;
  lines?: string[];
}
export interface IntervalConfirmation {
  id: string;
  sequence: number;
  at: Instant;
  by: string;
  document: string;
  intervals: ConfirmedInterval[];
}
export interface TransportRecord extends Entity {
  id: string;
  dispatch: string;
  brand: string;
  plant: string;
  destination: string;
  carrier: string;
  metric?: string;
  windows: LineWindow[];
  evidence: EvidenceBatch[];
  confirmations: IntervalConfirmation[];
}

/* ---------------- 签收后待查留置案卷 ---------------- */

export interface TempCaseLine {
  lot: string;
  received: number;
  retained: number;
  released: number;
  returned: number;
}
export interface TempReturnRecord {
  id: string;
  lot: string;
  units: number;
  location: 'destination' | 'plant';
  occurredAt: Instant;
  reference: string;
  note?: string;
  by: string;
  at: Instant;
}
export interface TempReleaseRecord {
  id: string;
  lot: string;
  units: number;
  verification: string;
  verificationFingerprint: string;
  reinspection?: string;
  reason: string;
  by: string;
  at: Instant;
}
export interface TempCase extends Entity {
  id: string;
  dispatch: string;
  brand: string;
  plant: string;
  destination: string;
  openedAt: Instant;
  openedBy: string;
  signedAt: Instant;
  reason?: string;
  lines: TempCaseLine[];
  state: 'open' | 'verified' | 'closed';
  verificationIds: string[];
  releases: TempReleaseRecord[];
  returns: TempReturnRecord[];
}
export interface EvidenceRuling {
  evidence: string;
  ruling: 'accepted' | 'rejected';
  note?: string;
  by?: string;
  at?: Instant;
}
export interface TempVerification extends Entity {
  id: string;
  caseId: string;
  transport: string;
  dispatch: string;
  by: string;
  at: Instant;
  fingerprint: string;
  evidenceRevision: number;
  rulings: EvidenceRuling[];
  lines: LineVerdict[];
  note?: string;
}
export interface ReinspectionReading {
  name: string;
  unit: string;
  value: number;
}
export interface TempReinspection extends Entity {
  id: string;
  caseId: string;
  dispatch: string;
  lot: string;
  units: number;
  location: string;
  report: string;
  collectedAt: Instant;
  recordedAt: Instant;
  operator: string;
  readings: ReinspectionReading[];
  threshold: Threshold;
  findings: Array<{name: string; reason: 'below' | 'above'; actual: number; bound: number}>;
  result: 'passed' | 'failed';
  fingerprint: string;
}
export interface Threshold extends Metric {}

/* ---------------- 时间区间代数 ---------------- */

interface Span {
  start: number;
  end: number;
}

const ms = (value: Instant | string): number => Date.parse(value);

function spanOf(interval: TempInterval): Span {
  return {start: ms(interval.startAt), end: ms(interval.endAt)};
}

function overlaps(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end;
}

function intersect(a: Span, b: Span): Span | null {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return start < end ? {start, end} : null;
}

function mergeSpans(spans: Span[]): Span[] {
  const sorted = spans.filter(s => s.end > s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({...span});
    }
  }
  return merged;
}

function subtractSpans(base: Span, cuts: Span[]): Span[] {
  let pieces: Span[] = [{...base}];
  for (const cut of mergeSpans(cuts)) {
    const next: Span[] = [];
    for (const piece of pieces) {
      if (!overlaps(piece, cut)) {
        next.push(piece);
        continue;
      }
      if (cut.start > piece.start) {
        next.push({start: piece.start, end: Math.min(cut.start, piece.end)});
      }
      if (cut.end < piece.end) {
        next.push({start: Math.max(cut.end, piece.start), end: piece.end});
      }
    }
    pieces = next.filter(p => p.end > p.start);
  }
  return pieces;
}

function toInstant(epoch: number): Instant {
  return new Date(epoch).toISOString();
}

/* ---------------- 条款温度阈值 ---------------- */

export function resolveThreshold(view: View, lot: Lot, metricName?: string): Threshold | null {
  const contract = view.require<AgreementVersion>('agreementVersion', lot.agreementVersion);
  const metrics = contract.terms.metrics;
  let metric: Metric | undefined;
  if (metricName) {
    metric = metrics.find(item => item.name === metricName);
    if (!metric) {
      fail('temperature_terms', '适用条款中没有名为 ' + metricName + ' 的温度阈值项', 422);
    }
  } else {
    metric = metrics.find(item => /transport|cold|chain|temp|temperature|温度|冷链|冷藏|温控/i.test(item.name))
      ?? metrics.find(item => /^(c|°c|℃|celsius)$/i.test(item.unit) || /温度|℃|°c/i.test(item.unit));
  }
  return metric ? {name: metric.name, unit: metric.unit, minimum: metric.minimum, maximum: metric.maximum} : null;
}

/* ---------------- 输入解析 ---------------- */

export function optionalId(row: Json, field: string): string | undefined {
  const value = row[field];
  return typeof value === 'string' && value.trim() ? id(row, field) : undefined;
}

function parseReading(value: unknown): TempReading {
  const row = object(value);
  return {at: instant(row.at), value: integer(row, 'value', -1_000_000, 1_000_000)};
}

export function parseGap(value: unknown): TempInterval {
  const row = object(value);
  const startAt = instant(row.startAt ?? row.from);
  const endAt = instant(row.endAt ?? row.to);
  if (ms(startAt) >= ms(endAt)) {
    fail('interval_order', '区间起止时间无效', 422);
  }
  return {startAt, endAt};
}

export function parseSegment(value: unknown, dispatch: Dispatch): TempSegment {
  const row = object(value);
  const startAt = instant(row.startAt ?? row.from);
  const endAt = instant(row.endAt ?? row.to);
  if (ms(startAt) >= ms(endAt)) {
    fail('interval_order', '运输区间 ' + String(row.id ?? '') + ' 的起止时间无效', 422);
  }
  const rawReadings = row.readings;
  if (rawReadings !== undefined && !Array.isArray(rawReadings)) {
    fail('invalid_list', '列表长度无效：readings', 422);
  }
  const readings = unique(
    (Array.isArray(rawReadings) ? rawReadings.slice(0, 200) : []).map(parseReading),
    item => item.at,
  ).sort((a, b) => ms(a.at) - ms(b.at));
  for (const reading of readings) {
    if (ms(reading.at) < ms(startAt) || ms(reading.at) > ms(endAt)) {
      fail('reading_time', '温度读数时间必须落在所属运输区间内', 422);
    }
  }
  const gaps = (row.gaps === undefined ? [] : list(row, 'gaps', 50)).map(parseGap);
  for (const gap of gaps) {
    if (ms(gap.startAt) < ms(startAt) || ms(gap.endAt) > ms(endAt)) {
      fail('gap_bounds', '缺段区间必须位于运输区间之内', 422);
    }
  }
  const segment: TempSegment = {id: id(row, 'id'), startAt, endAt, readings, gaps};
  if (typeof row.loadAt === 'string') {
    segment.loadAt = instant(row.loadAt);
  }
  if (typeof row.unloadAt === 'string') {
    segment.unloadAt = instant(row.unloadAt);
  }
  if (row.lines !== undefined) {
    const lines = unique(list(row, 'lines', 80).map(value => id({value}, 'value')), item => item);
    const lots = new Set(dispatch.lines.map(line => line.lot));
    if (lines.some(lot => !lots.has(lot))) {
      fail('unknown_line', '区间挂载的批次不在该运单发货行内', 422);
    }
    segment.lines = lines;
  }
  if (typeof row.note === 'string') {
    segment.note = text(row, 'note', 300);
  }
  return segment;
}

export function parseWindows(body: Json, dispatch: Dispatch): LineWindow[] {
  if (body.windows === undefined) {
    return [];
  }
  const lots = new Set(dispatch.lines.map(line => line.lot));
  return unique(list(body, 'windows', 80).map(value => {
    const row = object(value);
    const lot = id(row, 'lot');
    if (!lots.has(lot)) {
      fail('unknown_line', '在车上区间对应的批次不在该运单发货行内', 422);
    }
    const startAt = instant(row.startAt);
    const endAt = instant(row.endAt);
    if (ms(startAt) >= ms(endAt)) {
      fail('interval_order', '批次在车上区间的起止时间无效', 422);
    }
    return {lot, startAt, endAt};
  }), item => item.lot);
}

export function detectConflicts(dispatch: Dispatch, segments: TempSegment[], gaps: TempInterval[], now: Instant): EvidenceConflict[] {
  const windowStart = ms(dispatch.sealedAt);
  const windowEnd = ms(dispatch.arrival?.signedAt ?? now);
  const conflicts: EvidenceConflict[] = [];
  const flag = (segment: TempSegment | undefined, interval: TempInterval | undefined, detail: string) => {
    conflicts.push({code: 'outside-handling-window', segment: segment?.id, interval, detail});
  };
  const checkSpan = (segment: TempSegment | undefined, interval: TempInterval) => {
    const span = spanOf(interval);
    if (span.start < windowStart) {
      flag(segment, interval, '资料区间早于运单登记的装车封车时间 ' + dispatch.sealedAt + '，与已登记装卸时间冲突');
    }
    if (span.end > windowEnd) {
      flag(segment, interval, '资料区间晚于运单登记的签收（卸车）时间 ' +
        (dispatch.arrival?.signedAt ?? now) + '，与已登记装卸时间冲突');
    }
  };
  for (const segment of segments) {
    checkSpan(segment, {startAt: segment.startAt, endAt: segment.endAt});
    for (const reading of segment.readings) {
      if (ms(reading.at) < windowStart || ms(reading.at) > windowEnd) {
        flag(segment, {startAt: reading.at, endAt: reading.at},
          '读数时间 ' + reading.at + ' 不在登记的装卸区间内，与装卸时间冲突');
        break;
      }
    }
    if (segment.loadAt && ms(segment.loadAt) < windowStart) {
      flag(segment, {startAt: segment.loadAt, endAt: segment.loadAt}, '登记装车时间早于运单封车时间，装卸时间不一致');
    }
    if (segment.unloadAt && ms(segment.unloadAt) > windowEnd) {
      flag(segment, {startAt: segment.unloadAt, endAt: segment.unloadAt}, '登记卸车时间晚于门店签收时间，装卸时间不一致');
    }
  }
  for (const gap of gaps) {
    checkSpan(undefined, gap);
  }
  return conflicts;
}

/* ---------------- 分析结论 ---------------- */

export type LineStatus = 'clear' | 'affected' | 'conflicted' | 'unknown';

export interface LineImpact {
  kind: 'gap' | 'breach' | 'conflict' | 'covered';
  source: string;
  segment?: string;
  startAt: Instant;
  endAt: Instant;
  outcome: 'affects' | 'proves' | 'disputed';
  detail: string;
  readings?: TempReading[];
}

export interface LineVerdict {
  lot: string;
  aboardStart: Instant | null;
  aboardEnd: Instant | null;
  threshold: Threshold | null;
  status: LineStatus;
  evidenceClear: boolean;
  retained: number;
  released: number;
  returned: number;
  pending: number;
  passedReinspectionUnits: number;
  releasableUnits: number;
  unresolvedGaps: TempInterval[];
  impacts: LineImpact[];
}

export interface CaseAnalysis {
  fingerprint: string;
  evidenceRevision: number;
  confirmationSequence: number;
  rulings: EvidenceRuling[];
  lines: LineVerdict[];
}

export function transportForDispatch(view: View, dispatchId: string): TransportRecord | undefined {
  return view.all<TransportRecord>('transport').find(item => item.dispatch === dispatchId);
}

export function caseForDispatch(view: View, dispatchId: string): TempCase | undefined {
  return view.all<TempCase>('tempCase').find(item => item.dispatch === dispatchId);
}

function latestRulings(view: View, current: TempCase): EvidenceRuling[] {
  const lastId = current.verificationIds.at(-1);
  if (!lastId) {
    return [];
  }
  return view.find<TempVerification>('tempVerification', lastId)?.rulings ?? [];
}

function aboardSpans(transport: TransportRecord | undefined, dispatch: Dispatch, lot: string, now: Instant): Span[] {
  const confirmation = transport?.confirmations.at(-1);
  if (confirmation) {
    const matched = confirmation.intervals.filter(item => !item.lines || item.lines.includes(lot));
    if (matched.length) {
      return mergeSpans(matched.map(spanOf));
    }
  }
  const window = transport?.windows.find(item => item.lot === lot);
  if (window) {
    return mergeSpans([spanOf(window)]);
  }
  return mergeSpans([{start: ms(dispatch.sealedAt), end: ms(dispatch.arrival?.signedAt ?? now)}]);
}

export function analyzeCase(view: View, current: TempCase, now: Instant, rulingsOverride?: EvidenceRuling[]): CaseAnalysis {
  const dispatch = view.require<Dispatch>('dispatch', current.dispatch);
  const transport = transportForDispatch(view, current.dispatch);
  const rulings = rulingsOverride ?? latestRulings(view, current);
  const rulingMap = new Map(rulings.map(item => [item.evidence, item.ruling]));
  const reinspections = view.all<TempReinspection>('tempReinspection')
    .filter(item => item.caseId === current.id && item.result === 'passed');

  const lines = current.lines.map<LineVerdict>(line => {
    const lot = view.require<Lot>('lot', line.lot);
    const threshold = resolveThreshold(view, lot, transport?.metric);
    const aboard = aboardSpans(transport, dispatch, line.lot, now);
    const aboardUnion = mergeSpans(aboard);
    const aboardStart = aboardUnion[0] ? toInstant(aboardUnion[0].start) : null;
    const aboardEnd = aboardUnion.at(-1) ? toInstant(aboardUnion.at(-1)!.end) : null;

    const impacts: LineImpact[] = [];
    const gapHits: Span[] = [];
    const provenGood: Span[] = [];
    const breachHits: Span[] = [];
    const conflictHits: Span[] = [];

    const batchTrusted = (batch: EvidenceBatch): boolean => {
      const ruling = rulingMap.get(batch.id);
      if (ruling === 'rejected') {
        return false;
      }
      if (batch.conflicts.length > 0) {
        return ruling === 'accepted';
      }
      return true;
    };

    for (const batch of transport?.evidence ?? []) {
      for (const conflict of batch.conflicts) {
        const interval = conflict.interval;
        if (interval && !aboardUnion.some(a => overlaps(a, spanOf(interval)))) {
          continue;
        }
        const ruling = rulingMap.get(batch.id);
        impacts.push({
          kind: 'conflict', source: batch.id, segment: conflict.segment,
          startAt: interval?.startAt ?? batch.submittedAt, endAt: interval?.endAt ?? batch.submittedAt,
          outcome: ruling === 'rejected' ? 'disputed' : ruling === 'accepted' ? 'proves' : 'disputed',
          detail: conflict.detail + (ruling === 'rejected' ? '（核验已驳回该材料）' :
            ruling === 'accepted' ? '（核验已采信该材料）' : '（尚未经核验采信）'),
        });
        if (ruling !== 'rejected' && ruling !== 'accepted' && interval) {
          conflictHits.push(spanOf(interval));
        }
      }
      if (!batchTrusted(batch)) {
        continue;
      }
      const considerGap = (gap: TempInterval, source: string, segment?: string) => {
        for (const piece of clipToUnion(spanOf(gap), aboardUnion)) {
          gapHits.push(piece);
          impacts.push({
            kind: 'gap', source, segment, startAt: toInstant(piece.start), endAt: toInstant(piece.end),
            outcome: 'affects', detail: '该时段缺少连续温控记录，且与本批次在车上区间重叠',
          });
        }
      };
      for (const gap of batch.gaps) {
        considerGap(gap, batch.id);
      }
      for (const segment of batch.segments) {
        if (segment.lines && !segment.lines.includes(line.lot)) {
          continue;
        }
        const segmentSpan = spanOf(segment);
        for (const gap of segment.gaps) {
          considerGap(gap, batch.id, segment.id);
        }
        if (segment.readings.length === 0 && segment.gaps.length === 0) {
          considerGap({startAt: segment.startAt, endAt: segment.endAt}, batch.id, segment.id);
        }
        const badReadings = threshold
          ? segment.readings.filter(r => r.value < threshold.minimum || r.value > threshold.maximum)
          : [];
        const clippedSegment = clipToUnion(segmentSpan, aboardUnion);
        if (badReadings.length > 0) {
          for (const piece of clippedSegment) {
            breachHits.push(piece);
            impacts.push({
              kind: 'breach', source: batch.id, segment: segment.id,
              startAt: toInstant(piece.start), endAt: toInstant(piece.end), outcome: 'affects',
              detail: '区间内 ' + badReadings.length + ' 条读数超出适用阈值 ' +
                threshold!.minimum + '..' + threshold!.maximum + ' ' + threshold!.unit +
                '（实测 ' + badReadings.map(r => r.value).join('、') + '）',
              readings: badReadings,
            });
          }
        } else if (threshold && segment.readings.length > 0 && clippedSegment.length) {
          // 有合规读数的段才构成连续覆盖：区间扣除显式缺段后，与本批在车上区间重叠的部分可证明温控连续。
          // 没有任何读数的段已在上面按缺段处理，不能反过来当作已证明。
          const goodPieces = subtractAllPieces([segmentSpan], segment.gaps.map(spanOf));
          for (const piece of goodPieces) {
            for (const covered of clipToUnion(piece, aboardUnion)) {
              provenGood.push(covered);
              impacts.push({
                kind: 'covered', source: batch.id, segment: segment.id,
                startAt: toInstant(covered.start), endAt: toInstant(covered.end), outcome: 'proves',
                detail: segment.readings.length + ' 条读数均在阈值 ' + threshold.minimum +
                  '..' + threshold.maximum + ' ' + threshold.unit + ' 内，可证明该段温控连续',
              });
            }
          }
        }
      }
    }

    const gapUnion = mergeSpans(gapHits);
    const filledUnion = mergeSpans(provenGood);
    const unresolvedGaps = subtractAllPieces(gapUnion, filledUnion)
      .map(piece => ({startAt: toInstant(piece.start), endAt: toInstant(piece.end)}));
    const breachUnion = mergeSpans(breachHits);
    const conflictUnion = mergeSpans(conflictHits);

    let status: LineStatus;
    if (!threshold || !transport || transport.evidence.length === 0) {
      // 没有适用阈值或没有任何运输资料时，不能推定温控连续。
      status = 'unknown';
    } else if (conflictUnion.length > 0) {
      status = 'conflicted';
    } else if (unresolvedGaps.length > 0 || breachUnion.length > 0) {
      status = 'affected';
    } else {
      status = 'clear';
    }
    const evidenceClear = status === 'clear';
    const passedUnits = reinspections
      .filter(item => item.lot === line.lot)
      .reduce((sum, item) => sum + item.units, 0);
    const pending = line.retained - line.released - line.returned;
    const releasableUnits = Math.min(line.retained, (evidenceClear ? line.retained : 0) + passedUnits);

    return {
      lot: line.lot, aboardStart, aboardEnd, threshold, status, evidenceClear,
      retained: line.retained, released: line.released, returned: line.returned, pending,
      passedReinspectionUnits: passedUnits, releasableUnits, unresolvedGaps,
      impacts: impacts.sort((a, b) => ms(a.startAt) - ms(b.startAt) || a.source.localeCompare(b.source)),
    };
  });

  const fingerprint = digest(canonical({
    case: current.id,
    transport: transport?.id ?? null,
    transportRevision: transport?.revision ?? 0,
    confirmationSequence: transport?.confirmations.length ?? 0,
    rulings: rulings.map(item => [item.evidence, item.ruling]),
    lines: lines.map(line => ({
      lot: line.lot, status: line.status, evidenceClear: line.evidenceClear,
      unresolvedGaps: line.unresolvedGaps.map(g => [g.startAt, g.endAt]),
      impacts: line.impacts.map(i => [i.kind, i.source, i.segment ?? null, i.startAt, i.endAt, i.outcome]),
    })),
  }));

  return {
    fingerprint,
    evidenceRevision: transport?.revision ?? 0,
    confirmationSequence: transport?.confirmations.length ?? 0,
    rulings,
    lines,
  };
}

function clipToUnion(span: Span, union: Span[]): Span[] {
  const pieces: Span[] = [];
  for (const part of union) {
    const hit = intersect(span, part);
    if (hit) {
      pieces.push(hit);
    }
  }
  return mergeSpans(pieces);
}

function subtractAllPieces(base: Span[], cuts: Span[]): Span[] {
  let pieces = base;
  for (const cut of mergeSpans(cuts)) {
    pieces = pieces.flatMap(piece => subtractSpans(piece, [cut]));
  }
  return pieces;
}

/* ---------------- 按运单核对视图 ---------------- */

export interface WaybillLineReport {
  lot: string;
  sent: number;
  received: number | null;
  refused: number;
  short: number;
  retained: number;
  released: number;
  returned: number;
  pending: number;
  available: number;
  tempState: 'no-case' | 'not-retained' | LineStatus;
  evidenceClear: boolean;
  releasableUnits: number;
  passedReinspectionUnits: number;
  analysis: LineVerdict | null;
  recalls: Array<{id: string; status: string; scope: unknown}>;
  recallActive: boolean;
  recovery: ReturnType<typeof recoveryFor>;
  sellable: number;
}

export interface WaybillReport {
  dispatch: {
    id: string; docket: string; brand: string; plant: string; destination: string;
    state: Dispatch['state']; sealedAt: Instant; signedAt: Instant | null;
    receiptCode: string | null;
  };
  caseId: string | null;
  transportId: string | null;
  lines: WaybillLineReport[];
  totals: {sent: number; received: number; retained: number; available: number; awaitingEvidence: number; returned: number};
}

export function waybillSummary(view: View, dispatch: Dispatch, now: Instant): WaybillReport {
  const currentCase = caseForDispatch(view, dispatch.id);
  const transport = transportForDispatch(view, dispatch.id);
  const analysis = currentCase ? analyzeCase(view, currentCase, now) : null;
  const recallCache = new Map<string, ReturnType<typeof recallsFor>>();

  const lines: WaybillLineReport[] = dispatch.lines.map(loadLine => {
    const receipt = dispatch.arrival?.lines.find(item => item.lot === loadLine.lot);
    const caseLine = currentCase?.lines.find(item => item.lot === loadLine.lot);
    const verdict = analysis?.lines.find(item => item.lot === loadLine.lot) ?? null;
    const lot = view.require<Lot>('lot', loadLine.lot);
    const recalls = recallCache.get(loadLine.lot) ?? recallsFor(view, lot);
    recallCache.set(loadLine.lot, recalls);
    const recallActive = recalls.some(item => item.status === 'active');
    const received = receipt?.received ?? null;
    const retained = caseLine?.retained ?? 0;
    const released = caseLine?.released ?? 0;
    const returned = caseLine?.returned ?? 0;
    const pending = caseLine ? caseLine.retained - caseLine.released - caseLine.returned : 0;
    // 温控口径可用 = 实收 - 已退回 - 仍待证据（含已登记未解除的留置）；
    // 即未另记待查的部分 + 品牌已解除的部分。
    const available = dispatch.state === 'signed' && received !== null
      ? received - returned - pending
      : 0;
    return {
      lot: loadLine.lot,
      sent: loadLine.qty,
      received,
      refused: receipt?.refused ?? 0,
      short: receipt?.short ?? loadLine.qty,
      retained, released, returned, pending,
      available,
      tempState: caseLine ? (verdict?.status ?? 'unknown') : currentCase ? 'not-retained' : 'no-case',
      evidenceClear: verdict?.evidenceClear ?? false,
      releasableUnits: verdict?.releasableUnits ?? 0,
      passedReinspectionUnits: verdict?.passedReinspectionUnits ?? 0,
      analysis: verdict,
      recalls: recalls.map(item => ({id: item.id, status: item.status, scope: item.scope})),
      recallActive,
      recovery: recoveryFor(view, dispatch.id, loadLine.lot),
      sellable: recallActive ? 0 : available,
    };
  });

  const signedReceived = lines.reduce((sum, line) => sum + (line.received ?? 0), 0);
  return {
    dispatch: {
      id: dispatch.id, docket: dispatch.docket, brand: dispatch.brand, plant: dispatch.plant,
      destination: dispatch.destination, state: dispatch.state, sealedAt: dispatch.sealedAt,
      signedAt: dispatch.arrival?.signedAt ?? null, receiptCode: dispatch.arrival?.code ?? null,
    },
    caseId: currentCase?.id ?? null,
    transportId: transport?.id ?? null,
    lines,
    totals: {
      sent: lines.reduce((sum, line) => sum + line.sent, 0),
      received: signedReceived,
      retained: lines.reduce((sum, line) => sum + line.retained, 0),
      available: lines.reduce((sum, line) => sum + line.available, 0),
      awaitingEvidence: lines.reduce((sum, line) => sum + line.pending, 0),
      returned: lines.reduce((sum, line) => sum + line.returned, 0),
    },
  };
}

export function resolveCaseKey(view: View, key: string): TempCase {
  const direct = view.find<TempCase>('tempCase', key);
  if (direct) {
    return direct;
  }
  const byDispatch = view.all<TempCase>('tempCase').find(item => item.dispatch === key);
  if (byDispatch) {
    return byDispatch;
  }
  fail('not_found', '记录不存在', 404);
}

export function temperatureCaseView(view: View, actor: Actor, caseId: string, now: Instant) {
  const current = resolveCaseKey(view, caseId);
  const dispatch = view.require<Dispatch>('dispatch', current.dispatch);
  const transport = transportForDispatch(view, current.dispatch);
  const orgs = [...new Set([current.brand, current.plant, current.destination, transport?.carrier]
    .filter((org): org is string => Boolean(org)))];
  member(actor, ...orgs);
  const analysis = analyzeCase(view, current, now);
  const verifications = current.verificationIds
    .map(id => view.find<TempVerification>('tempVerification', id))
    .filter((item): item is TempVerification => Boolean(item));
  const reinspections = view.all<TempReinspection>('tempReinspection')
    .filter(item => item.caseId === current.id)
    .sort((a, b) => a.collectedAt.localeCompare(b.collectedAt) || a.id.localeCompare(b.id));
  return {
    case: current,
    transport: transport ?? null,
    dispatch: {
      id: dispatch.id, docket: dispatch.docket, state: dispatch.state, sealedAt: dispatch.sealedAt,
      signedAt: dispatch.arrival?.signedAt ?? null, code: dispatch.arrival?.code ?? null,
    },
    analysis,
    verifications,
    reinspections,
    waybill: waybillSummary(view, dispatch, now),
  };
}

export function temperatureQueue(view: View, actor: Actor) {
  const cases = view.all<TempCase>('tempCase');
  return cases.filter(current => {
    const transport = transportForDispatch(view, current.dispatch);
    if (actor.role === 'brand') {
      return current.brand === actor.org;
    }
    if (actor.role === 'carrier') {
      return Boolean(transport?.carrier && transport.carrier === actor.org);
    }
    if (actor.role === 'lab') {
      return current.plant === actor.org;
    }
    if (actor.role === 'plant') {
      return current.plant === actor.org;
    }
    if (actor.role === 'warehouse') {
      return current.destination === actor.org || current.plant === actor.org;
    }
    return false;
  }).map(current => ({
    id: current.id,
    dispatch: current.dispatch,
    brand: current.brand,
    plant: current.plant,
    destination: current.destination,
    state: current.state,
    openedAt: current.openedAt,
    lines: current.lines.map(line => ({
      lot: line.lot, received: line.received, retained: line.retained,
      released: line.released, returned: line.returned,
      pending: line.retained - line.released - line.returned,
    })),
    pendingUnits: current.lines.reduce((sum, line) => sum + line.retained - line.released - line.returned, 0),
  })).sort((a, b) => b.openedAt.localeCompare(a.openedAt) || a.id.localeCompare(b.id));
}

export function transportView(view: View, actor: Actor, transportId: string) {
  const transport = view.find<TransportRecord>('transport', transportId)
    ?? view.all<TransportRecord>('transport').find(item => item.dispatch === transportId);
  if (!transport) {
    fail('not_found', '记录不存在', 404);
  }
  const dispatch = view.require<Dispatch>('dispatch', transport.dispatch);
  member(actor, ...[...shippingParties(dispatch), transport.carrier].filter(Boolean));
  return transport;
}

export function waybillView(view: View, actor: Actor, dispatchId: string, now: Instant): WaybillReport {
  const dispatch = view.require<Dispatch>('dispatch', dispatchId);
  const transport = transportForDispatch(view, dispatchId);
  member(actor, ...[...shippingParties(dispatch), transport?.carrier ?? ''].filter(Boolean));
  return waybillSummary(view, dispatch, now);
}

export function dispatchDesk(view: View, actor: Actor, dispatchId: string, now: Instant) {
  const dispatch = view.require<Dispatch>('dispatch', dispatchId);
  member(actor, ...shippingParties(dispatch));
  return {
    ...dispatch,
    disposition: dispatch.lines.map(line => {
      const lot = view.require<Lot>('lot', line.lot);
      return {
        lot: line.lot,
        stopSale: recallsFor(view, lot).length > 0,
        recovered: recoveryFor(view, dispatch.id, line.lot),
      };
    }),
    temperature: waybillSummary(view, dispatch, now),
  };
}

export function casesForLot(view: View, lotId: string) {
  return view.all<TempCase>('tempCase')
    .filter(current => current.lines.some(line => line.lot === lotId))
    .map(current => {
      const line = current.lines.find(item => item.lot === lotId)!;
      const dispatch = view.require<Dispatch>('dispatch', current.dispatch);
      const analysis = analyzeCase(view, current, new Date().toISOString());
      const verdict = analysis.lines.find(item => item.lot === lotId) ?? null;
      return {
        case: current.id, dispatch: current.dispatch, docket: dispatch.docket,
        destination: current.destination, state: current.state,
        received: line.received, retained: line.retained, released: line.released,
        returned: line.returned, pending: line.retained - line.released - line.returned,
        tempState: verdict?.status ?? 'unknown',
        recallActive: recallsFor(view, view.require<Lot>('lot', lotId)).some(item => item.status === 'active'),
      };
    })
    .sort((a, b) => a.case.localeCompare(b.case));
}

export function assertCaseBalance(current: TempCase): void {
  for (const line of current.lines) {
    if (line.released + line.returned > line.retained) {
      fail('temperature_balance', '留置数量的解除与退回合计超过登记待查数', 409);
    }
  }
}

export function nextCaseState(current: TempCase): TempCase['state'] {
  if (current.lines.every(line => line.released + line.returned >= line.retained)) {
    return 'closed';
  }
  return current.verificationIds.length > 0 ? 'verified' : 'open';
}

export function auditOrgs(dispatch: Dispatch, extra: string[] = []): string[] {
  return [...new Set([dispatch.brand, dispatch.plant, dispatch.destination, ...extra].filter(Boolean))];
}
