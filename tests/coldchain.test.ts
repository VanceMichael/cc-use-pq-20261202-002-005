import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bench,
  label,
  loadBody,
  receiver,
  receiptBody,
  register,
  proposal,
  signInput,
  terms,
} from './harness.js';
import type {Terms, Agreement, AgreementVersion} from '../src/commission/agreement.js';
import type {Artwork} from '../src/commission/artwork.js';
import type {Lot, PackagingProof} from '../src/plant/lots.js';
import type {Inspection} from '../src/plant/clearance.js';
import type {Dispatch} from '../src/market/dispatch.js';

const coldTerms: Terms = {
  ...terms,
  metrics: [
    {name: 'net-mass', unit: 'g', minimum: 150, maximum: 160},
    {name: 'seal-check', unit: 'score', minimum: 9, maximum: 10},
    {name: 'transport-temperature', unit: 'C', minimum: 2, maximum: 8},
  ],
};

function at(base: string, minutes: number): string {
  return new Date(Date.parse(base) + minutes * 60_000).toISOString();
}

async function coldSeed(h: Awaited<ReturnType<typeof bench>>) {
  await register(h);
  const proposed = await h.command<Agreement>('brand', 'propose-agreement', proposal(coldTerms));
  const contract = await h.command<AgreementVersion>('plant', 'sign-agreement', signInput(proposed));
  const artwork = await label(h, contract.id, 'cold-mark');
  return {contract, artwork: artwork as Artwork};
}

async function releaseCold(
  h: Awaited<ReturnType<typeof bench>>,
  seed: {contract: AgreementVersion; artwork: Artwork},
  lotId: string,
  produced: number,
  tempValue = 6,
  supply = 'S1',
): Promise<Lot> {
  const opened = await h.command<Lot>('plant', 'open-lot', {
    lot: lotId,
    agreement: seed.contract.agreementId,
    agreementVersion: seed.contract.id,
    artwork: seed.artwork.id,
    produced,
    producedAt: h.at(),
    sources: [{supplier: 'grower', supplierLot: supply, material: 'grain', quantityGrams: 120_000}],
  });
  h.advance();
  const inspection = await h.command<Inspection>('lab', 'record-inspection', {
    lot: lotId,
    version: opened.revision,
    inspection: 'insp-' + lotId,
    report: 'report-' + lotId,
    collectedAt: h.at(),
    readings: [
      {name: 'net-mass', unit: 'g', value: 155},
      {name: 'seal-check', unit: 'score', value: 10},
      {name: 'transport-temperature', unit: 'C', value: tempValue},
    ],
  });
  const packed = await h.command<PackagingProof>('plant', 'check-packaging', {
    lot: lotId,
    version: 2,
    proof: 'proof-' + lotId,
    printRun: 'print-' + lotId,
    artworkFingerprint: opened.artworkFingerprint,
    printed: produced + 10,
    applied: produced,
    destroyed: 4,
    retained: 6,
    witnessedAt: h.at(),
    statement: '实贴数量及剩余标签经清点',
  });
  return h.command<Lot>('brand', 'release-lot', {
    lot: lotId,
    version: 3,
    inspection: inspection.id,
    inspectionFingerprint: inspection.fingerprint,
    packagingProof: packed.id,
  });
}

type AnyBench = Awaited<ReturnType<typeof bench>>;

test('缺段按批次在车上区间归因：先签收、再待查，补送填平后旧核验失效，解除退回与运单对账守恒', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await coldSeed(h);
  const l1 = await releaseCold(h, seed, 'L1', 60, 6, 'S1');
  const l2 = await releaseCold(h, seed, 'L2', 40, 6, 'S2');
  await receiver(h);

  const load = await h.command<Dispatch>('warehouse', 'dispatch', {
    dispatch: 'D1',
    docket: 'docket-D1',
    receiver: 'R1',
    lines: [
      {lot: 'L1', qty: 30, version: l1.revision},
      {lot: 'L2', qty: 20, version: l2.revision},
    ],
  });
  const sealed = load.sealedAt;
  h.advance(160);
  const signed = await h.command<Dispatch>('recipient', 'sign-dispatch', {
    dispatch: 'D1',
    version: load.revision,
    code: 'receipt-D1',
    signedAt: h.at(),
    lines: [
      {lot: 'L1', received: 30, refused: 0},
      {lot: 'L2', received: 18, refused: 0},
    ],
  });
  assert.equal(signed.state, 'signed');

  // L1 先装且在缺段开始前完成其在车上区间 [0,80]；L2 后装 [60,150]，缺段 [80,110] 只影响 L2。
  const transport = await h.command<{id: string; revision: number; evidence: Array<{conflicts: unknown[]}>}>('carrier',
    'register-transport', {
      transport: 'T-D1',
      dispatch: 'D1',
      version: signed.revision,
      carrier: 'carrier-co',
      document: 'carrier-log-001',
      evidence: 'LOG-INIT',
      windows: [
        {lot: 'L1', startAt: at(sealed, 0), endAt: at(sealed, 80)},
        {lot: 'L2', startAt: at(sealed, 60), endAt: at(sealed, 150)},
      ],
      segments: [
        {
          id: 'SEG1', startAt: at(sealed, 0), endAt: at(sealed, 80), lines: ['L1', 'L2'],
          readings: [
            {at: at(sealed, 0), value: 5},
            {at: at(sealed, 40), value: 6},
            {at: at(sealed, 80), value: 5},
          ],
        },
        {
          id: 'SEG2-GAP', startAt: at(sealed, 80), endAt: at(sealed, 110), lines: ['L2'],
          readings: [],
          gaps: [{startAt: at(sealed, 80), endAt: at(sealed, 110)}],
        },
        {
          id: 'SEG3', startAt: at(sealed, 110), endAt: at(sealed, 150), lines: ['L2'],
          readings: [
            {at: at(sealed, 110), value: 5},
            {at: at(sealed, 150), value: 6},
          ],
        },
      ],
    });
  assert.deepEqual(transport.evidence[0]?.conflicts, []);

  const kase = await h.command<{id: string; revision: number}>('recipient', 'open-temperature-case', {
    case: 'TC-D1',
    dispatch: 'D1',
    version: signed.revision,
    reason: '温控缺段待核查',
    lines: [
      {lot: 'L1', retained: 30},
      {lot: 'L2', retained: 18},
    ],
  });
  assert.equal(kase.revision, 1);

  const v1 = await h.command<{fingerprint: string; lines: Array<Record<string, unknown>>}>('lab',
    'verify-temperature', {case: 'TC-D1', version: 1, verification: 'V1'});
  const v1ByLot = Object.fromEntries(v1.lines.map(line => [line.lot as string, line]));
  assert.equal(v1ByLot['L1']?.status, 'clear');
  assert.equal(v1ByLot['L1']?.evidenceClear, true);
  assert.equal(v1ByLot['L1']?.releasableUnits, 30);
  assert.equal(v1ByLot['L2']?.status, 'affected');
  assert.equal(v1ByLot['L2']?.evidenceClear, false);
  assert.equal(v1ByLot['L2']?.releasableUnits, 0);
  assert.ok(Array.isArray(v1ByLot['L2']?.unresolvedGaps) && (v1ByLot['L2']!.unresolvedGaps as unknown[]).length >= 1);
  const fp1 = v1.fingerprint;

  // 缺段影响的 L2 不能凭首次核验解除。
  await h.rejected('brand', 'release-temperature', {
    case: 'TC-D1', version: 2, release: 'REL-BAD', verification: 'V1',
    verificationFingerprint: fp1, reason: '试图放行受缺段影响的 L2',
    lines: [{lot: 'L2', units: 18}],
  }, 409, 'release_scope');

  // L1 有覆盖其在车上区间的连续合规记录，品牌按核验解除全部留置；原放行与原签收均保留。
  const rel1 = await h.command<{revision: number; lines: Array<{lot: string; released: number}>}>('brand',
    'release-temperature', {
      case: 'TC-D1', version: 2, release: 'REL-L1', verification: 'V1',
      verificationFingerprint: fp1, reason: 'L1 在车上区间全程连续合规',
      lines: [{lot: 'L1', units: 30}],
    });
  assert.equal(rel1.lines.find(line => line.lot === 'L1')?.released, 30);
  assert.equal(rel1.revision, 3);

  // 承运方补交记录，恰好证明原缺段。
  const sup = await h.command<{revision: number; evidence: Array<{id: string; conflicts: unknown[]}>}>('carrier',
    'supplement-transport', {
      transport: 'T-D1', version: 1, evidence: 'LOG-SUP1', kind: 'supplement',
      document: 'carrier-supplement-001',
      segments: [{
        id: 'SEG2F', startAt: at(sealed, 80), endAt: at(sealed, 110), lines: ['L2'],
        readings: [
          {at: at(sealed, 85), value: 6},
          {at: at(sealed, 100), value: 7},
          {at: at(sealed, 109), value: 6},
        ],
      }],
    });
  assert.equal(sup.revision, 2);
  assert.deepEqual(sup.evidence.at(-1)?.conflicts, []);

  // 资料更新后，旧核验结论的指纹失效，不能再放行。
  await h.rejected('brand', 'release-temperature', {
    case: 'TC-D1', version: 3, release: 'REL-OLD', verification: 'V1',
    verificationFingerprint: fp1, reason: '沿用旧结论',
    lines: [{lot: 'L2', units: 18}],
  }, 409, 'verification_stale');

  const v2 = await h.command<{fingerprint: string; lines: Array<Record<string, unknown>>}>('lab',
    'verify-temperature', {case: 'TC-D1', version: 3, verification: 'V2', note: '补送记录填平缺段'});
  const v2L2 = v2.lines.find(line => line.lot === 'L2');
  assert.equal(v2L2?.status, 'clear');
  assert.equal(v2L2?.releasableUnits, 18);
  assert.deepEqual(v2L2?.unresolvedGaps, []);
  const fp2 = v2.fingerprint;

  const rel2 = await h.command<{revision: number; lines: Array<{lot: string; released: number}>}>('brand',
    'release-temperature', {
      case: 'TC-D1', version: 4, release: 'REL-L2-10', verification: 'V2',
      verificationFingerprint: fp2, reason: '先解除 10 件，余货继续等待证据',
      lines: [{lot: 'L2', units: 10}],
    });
  assert.equal(rel2.lines.find(line => line.lot === 'L2')?.released, 10);
  assert.equal(rel2.revision, 5);

  // 部分货实际退回门店→工厂。
  h.advance(5);
  const ret = await h.command<{revision: number; lines: Array<{lot: string; retained: number; released: number; returned: number}>}>('recipient',
    'return-temperature', {
      case: 'TC-D1', version: 5, location: 'destination',
      returns: [{
        id: 'RT1', lot: 'L2', units: 5, reference: 'RET-L2-D1',
        occurredAt: h.at(), note: '温控存疑退回',
      }],
    });
  const l2Balance = ret.lines.find(line => line.lot === 'L2')!;
  assert.deepEqual(
    [l2Balance.retained, l2Balance.released, l2Balance.returned,
      l2Balance.retained - l2Balance.released - l2Balance.returned],
    [18, 10, 5, 3],
  );
  assert.equal(ret.revision, 6);

  // 三方按运单核对：门店、品牌、工厂看到同一套实收/可用/等待/退回数。
  for (const actor of ['brand', 'recipient', 'warehouse'] as const) {
    const wb = await h.get<{temperature: WaybillShape}>('/desk/dispatch/D1', actor);
    const l1 = wb.temperature.lines.find(line => line.lot === 'L1')!;
    const l2 = wb.temperature.lines.find(line => line.lot === 'L2')!;
    assert.deepEqual([l1.sent, l1.received, l1.refused, l1.short], [30, 30, 0, 0]);
    assert.deepEqual([l1.retained, l1.released, l1.returned, l1.pending, l1.available, l1.sellable],
      [30, 30, 0, 0, 30, 30]);
    assert.equal(l1.tempState, 'clear');
    assert.deepEqual([l2.sent, l2.received, l2.refused, l2.short], [20, 18, 0, 2]);
    assert.deepEqual([l2.retained, l2.released, l2.returned, l2.pending, l2.available, l2.sellable],
      [18, 10, 5, 3, 10, 10]);
    assert.equal(l2.received, l2.available + l2.returned + l2.pending);
    const sources = (l2.analysis?.impacts ?? []).map(i => [i.source, i.kind, i.outcome]);
    assert.ok(sources.some(([source, kind]) => source === 'LOG-INIT' && kind === 'gap'));
    assert.ok(sources.some(([source, kind, outcome]) =>
      source === 'LOG-SUP1' && kind === 'covered' && outcome === 'proves'));
    assert.ok(!(l1.analysis?.impacts ?? []).some(i => i.kind === 'gap' || i.kind === 'breach' || i.kind === 'conflict'));
  }

  // 访问边界：无关品牌看不到案卷；承运方可以看自己的运输资料与案卷。
  assert.equal((await h.call('/desk/temperature-case/TC-D1', 'outside')).status, 404);
  const carrierCase = await h.get<{case: {id: string}}>('/desk/temperature-case/TC-D1', 'carrier');
  assert.equal(carrierCase.case.id, 'TC-D1');
  await h.rejected('carrier2', 'supplement-transport', {
    transport: 'T-D1', version: 2, evidence: 'LOG-INTRUDER', document: 'x',
  }, 403, 'forbidden');
  assert.equal((await h.call('/desk/temperature-cases')).status, 401);

  // 重启后凭证与数量一致，幂等请求回放原回执。
  const v3Body = {case: 'TC-D1', version: 6, verification: 'V3', note: '重启前再核验'};
  const v3 = await h.command<{id: string}>('lab', 'verify-temperature', v3Body, 'verify-v3-key');
  await h.reboot();
  const v3Replay = await h.command<{id: string}>('lab', 'verify-temperature', v3Body, 'verify-v3-key');
  assert.deepEqual(v3Replay, v3);
  const after = await h.get<{case: {lines: Array<{lot: string; released: number; returned: number}>}; verifications: unknown[]}>
    ('/desk/temperature-case/TC-D1', 'brand');
  assert.equal(after.verifications.length, 3);
  assert.equal(after.case.lines.find(line => line.lot === 'L2')?.returned, 5);
  assert.equal(after.case.lines.find(line => line.lot === 'L2')?.released, 10);
});

test('冲突补交材料须标记且不能直接证明缺段；复检部分货支持部分解除；召回叠加时两类限制同时成立', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await coldSeed(h);
  const lot = await releaseCold(h, seed, 'L1', 50, 6);
  await receiver(h);

  const load = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 40, 'D2'));
  const sealed = load.sealedAt;
  h.advance(90);
  const signed = await h.command<Dispatch>('recipient', 'sign-dispatch', receiptBody(h, load, lot, 40, 0));

  await h.command('carrier', 'register-transport', {
    transport: 'T-D2', dispatch: 'D2', version: signed.revision, carrier: 'carrier-co',
    document: 'log-d2', evidence: 'LOG-INIT',
    segments: [
      {id: 'SA', startAt: at(sealed, 0), endAt: at(sealed, 40),
        readings: [{at: at(sealed, 0), value: 5}, {at: at(sealed, 40), value: 6}]},
      {id: 'GAP', startAt: at(sealed, 40), endAt: at(sealed, 80),
        readings: [], gaps: [{startAt: at(sealed, 40), endAt: at(sealed, 80)}]},
      {id: 'SB', startAt: at(sealed, 80), endAt: at(sealed, 90),
        readings: [{at: at(sealed, 80), value: 5}, {at: at(sealed, 90), value: 6}]},
    ],
  });
  await h.command('recipient', 'open-temperature-case', {
    case: 'TC-D2', dispatch: 'D2', version: signed.revision,
    lines: [{lot: 'L1', retained: 40}],
  });
  const v1 = await h.command<{fingerprint: string; lines: Array<Record<string, unknown>>}>('lab',
    'verify-temperature', {case: 'TC-D2', version: 1, verification: 'V1'});
  assert.equal(v1.lines[0]?.status, 'affected');
  assert.equal(v1.lines[0]?.releasableUnits, 0);

  // 补交记录声称覆盖到签收之后，与已登记的签收（卸车）时间冲突。
  const conflict = await h.command<{revision: number; evidence: Array<{id: string; conflicts: Array<{code: string}>}>}>('carrier',
    'supplement-transport', {
      transport: 'T-D2', version: 1, evidence: 'LOG-CONF', kind: 'supplement',
      document: 'conflict-log',
      segments: [{
        id: 'FILL-CONF', startAt: at(sealed, 80), endAt: at(sealed, 130),
        readings: [{at: at(sealed, 95), value: 6}, {at: at(sealed, 120), value: 5}],
      }],
    });
  const confBatch = conflict.evidence.find(batch => batch.id === 'LOG-CONF')!;
  assert.ok(confBatch.conflicts.some(c => c.code === 'outside-handling-window'));
  assert.equal(conflict.revision, 2);

  // 核验人员驳回冲突材料；缺段仍未被证明。
  const v2 = await h.command<{fingerprint: string; rulings: Array<{evidence: string; ruling: string}>; lines: Array<Record<string, unknown>>}>('lab',
    'verify-temperature', {
      case: 'TC-D2', version: 2, verification: 'V2',
      rulings: [{evidence: 'LOG-CONF', ruling: 'rejected', note: '时间与签收登记冲突，不予采信'}],
    });
  assert.equal(v2.rulings[0]?.ruling, 'rejected');
  assert.equal(v2.lines[0]?.status, 'affected');
  assert.equal(v2.lines[0]?.releasableUnits, 0);
  const fp2 = v2.fingerprint;

  // 质量人员对仍在门店指定地点的 8 件作复检，读数合格。
  h.advance(2);
  const ri = await h.command<{result: string; units: number; fingerprint: string}>('lab',
    'record-temp-reinspection', {
      case: 'TC-D2', version: 3, reinspection: 'RI1', lot: 'L1', units: 8,
      location: '门店冷链留置区', report: 'RI-D2-1', collectedAt: h.at(),
      readings: [{name: 'transport-temperature', unit: 'C', value: 6}],
    });
  assert.equal(ri.result, 'passed');

  // 证据口径最多解除复检覆盖的 8 件；9 件被拒。
  await h.rejected('brand', 'release-temperature', {
    case: 'TC-D2', version: 4, release: 'REL-9', verification: 'V2',
    verificationFingerprint: fp2, reason: '想多解除',
    lines: [{lot: 'L1', units: 9, reinspection: 'RI1'}],
  }, 409, 'release_scope');
  const released = await h.command<{revision: number; lines: Array<{lot: string; released: number}>; releases: unknown[]}>('brand',
    'release-temperature', {
      case: 'TC-D2', version: 4, release: 'REL-8', verification: 'V2',
      verificationFingerprint: fp2, reason: '按复检实物解除 8 件',
      lines: [{lot: 'L1', units: 8, reinspection: 'RI1'}],
    });
  assert.equal(released.lines[0]?.released, 8);
  assert.equal(released.releases.length, 1);

  // 随后该批次遇到召回：运输解除不得使召回货恢复销售。
  await h.command('brand', 'raise-recall', {
    recall: 'C1', scope: {kind: 'lot', ref: 'L1'}, reason: '合成产品批次召回演练',
  });
  const wb = await h.get<{temperature: WaybillShape}>('/desk/dispatch/D2', 'brand');
  const line = wb.temperature.lines[0]!;
  assert.equal(line.recallActive, true);
  assert.equal(line.recalls[0]?.id, 'C1');
  assert.equal(line.available, 8); // 温控口径可用 = 实收 40 - 退回 0 - 等待 32
  assert.equal(line.pending, 32);
  assert.equal(line.sellable, 0); // 召回叠加后综合不可售
  const publicView = await h.get<{advice: string}>('/trace/lot/L1');
  assert.equal(publicView.advice, '停止销售并联系委托方');
  const detail = await h.get<{case: {releases: unknown[]; lines: Array<{released: number}>}}>(
    '/desk/temperature-case/TC-D2', 'recipient');
  assert.equal(detail.case.releases.length, 1); // 原解除决定保留
  assert.equal(detail.case.lines[0]?.released, 8);
  const queue = await h.get<Array<{id: string; pendingUnits: number}>>('/desk/temperature-cases', 'recipient');
  assert.equal(queue.find(item => item.id === 'TC-D2')?.pendingUnits, 32);
  const carrierQueue = await h.get<Array<{id: string}>>('/desk/temperature-cases', 'carrier');
  assert.ok(carrierQueue.some(item => item.id === 'TC-D2'));
});

test('待查登记先签收、数量不超过实收，未登记资料不能核验，退回不超过留置', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await coldSeed(h);
  const lot = await releaseCold(h, seed, 'L1', 60);
  await receiver(h);
  const load = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 30, 'D3'));

  await h.rejected('recipient', 'open-temperature-case', {
    case: 'TC-X', dispatch: 'D3', lines: [{lot: 'L1', retained: 10}],
  }, 409, 'receipt_required');

  await h.command<Dispatch>('recipient', 'sign-dispatch', receiptBody(h, load, lot, 30, 0));

  await h.rejected('recipient', 'open-temperature-case', {
    case: 'TC-X', dispatch: 'D3', version: 2, lines: [{lot: 'L1', retained: 31}],
  }, 422, 'invalid_number');

  const kase = await h.command<{id: string; revision: number}>('recipient', 'open-temperature-case', {
    case: 'TC-X', dispatch: 'D3', version: 2, lines: [{lot: 'L1', retained: 20}],
  });
  assert.equal(kase.id, 'TC-X');

  await h.rejected('lab', 'verify-temperature', {
    case: 'TC-X', version: 1, verification: 'V0',
  }, 409, 'transport_missing');

  await h.rejected('recipient', 'return-temperature', {
    case: 'TC-X', version: 1,
    returns: [{id: 'RT-X', lot: 'L1', units: 21, reference: 'RET-X'}],
  }, 409, 'return_quantity');

  assert.equal((await h.call('/desk/temperature-cases')).status, 401);
  assert.equal((await h.call('/desk/temperature-case/TC-X', 'outside')).status, 404);
  const plantView = await h.get<{case: {id: string}}>('/desk/temperature-case/TC-X', 'warehouse');
  assert.equal(plantView.case.id, 'TC-X');
  const queue = await h.get<Array<{id: string}>>('/desk/temperature-cases', 'recipient');
  assert.ok(queue.some(item => item.id === 'TC-X'));
  const work = await h.get<{temperatureCases: Array<{id: string}>}>('/desk/work', 'recipient');
  assert.ok(work.temperatureCases.some(item => item.id === 'TC-X'));
  const trace = await h.get<{temperatureCases: Array<{case: string; tempState: string}>}>('/desk/lot/L1', 'brand');
  assert.equal(trace.temperatureCases[0]?.case, 'TC-X');
  assert.equal(trace.temperatureCases[0]?.tempState, 'unknown');
});

test('合同约定运输区间被重新确认后，旧核验结论不能放行新范围以外的货', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await coldSeed(h);
  const lot = await releaseCold(h, seed, 'L1', 50);
  await receiver(h);
  const load = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 40, 'D4'));
  const sealed = load.sealedAt;
  h.advance(120);
  const signed = await h.command<Dispatch>('recipient', 'sign-dispatch', receiptBody(h, load, lot, 40, 0));

  // 用别名入口登记；登记的批次在车上窗口只到 +85，缺段 [90,110] 落在窗口外。
  const tr = await h.command<{id: string}>('carrier', 'record-transport', {
    transport: 'T-D4', dispatch: 'D4', version: signed.revision, carrier: 'carrier-co',
    document: 'log-d4', evidence: 'LOG-INIT',
    windows: [{lot: 'L1', startAt: at(sealed, 0), endAt: at(sealed, 85)}],
    segments: [
      {id: 'SA', startAt: at(sealed, 0), endAt: at(sealed, 90),
        readings: [{at: at(sealed, 0), value: 5}, {at: at(sealed, 80), value: 6}]},
      {id: 'GAP', startAt: at(sealed, 90), endAt: at(sealed, 110),
        readings: [], gaps: [{startAt: at(sealed, 90), endAt: at(sealed, 110)}]},
      {id: 'SC', startAt: at(sealed, 110), endAt: at(sealed, 120),
        readings: [{at: at(sealed, 110), value: 5}, {at: at(sealed, 120), value: 6}]},
    ],
  });
  assert.equal(tr.id, 'T-D4');

  await h.command('recipient', 'open-temperature-case', {
    case: 'TC-D4', dispatch: 'D4', version: signed.revision,
    lines: [{lot: 'L1', retained: 40}],
  });
  const v1 = await h.command<{fingerprint: string; lines: Array<Record<string, unknown>>}>('lab',
    'verify-temperature', {case: 'TC-D4', version: 1, verification: 'V1'});
  assert.equal(v1.lines[0]?.status, 'clear');
  assert.equal(v1.lines[0]?.releasableUnits, 40);

  const rel = await h.command<{lines: Array<{lot: string; released: number}>}>('brand',
    'release-temperature', {
      case: 'TC-D4', version: 2, release: 'REL-10', verification: 'V1',
      verificationFingerprint: v1.fingerprint, reason: '登记窗口内记录连续',
      lines: [{lot: 'L1', units: 10}],
    });
  assert.equal(rel.lines[0]?.released, 10);

  // 合同事先约定的完整运输区间被重新确认，适用范围扩展到缺段。
  const conf = await h.command<{confirmations: unknown[]}>('brand', 'reconfirm-intervals', {
    transport: 'T-D4', version: 1, confirmation: 'CI-1', document: 'interval-reconfirm-1',
    intervals: [{id: 'CI1-LEG', startAt: at(sealed, 0), endAt: at(sealed, 120), lines: ['L1']}],
  });
  assert.equal(conf.confirmations.length, 1);

  await h.rejected('brand', 'release-temperature', {
    case: 'TC-D4', version: 3, release: 'REL-OLD', verification: 'V1',
    verificationFingerprint: v1.fingerprint, reason: '沿用旧决定',
    lines: [{lot: 'L1', units: 30}],
  }, 409, 'verification_stale');

  const v2 = await h.command<{fingerprint: string; lines: Array<Record<string, unknown>>}>('lab',
    'verify-temperature', {case: 'TC-D4', version: 3, verification: 'V2'});
  assert.equal(v2.lines[0]?.status, 'affected');
  assert.equal(v2.lines[0]?.releasableUnits, 0);
  assert.ok((v2.lines[0]?.unresolvedGaps as Array<{startAt: string; endAt: string}> | undefined)
    ?.some(gap => gap.startAt === at(sealed, 90) && gap.endAt === at(sealed, 110)));

  await h.rejected('brand', 'release-temperature', {
    case: 'TC-D4', version: 4, release: 'REL-NEW', verification: 'V2',
    verificationFingerprint: v2.fingerprint, reason: '重新核验后仍要放行',
    lines: [{lot: 'L1', units: 1}],
  }, 409, 'release_scope');

  const wb = await h.get<{caseId: string; lines: Array<{lot: string; released: number; pending: number}>}>
    ('/desk/waybill/D4', 'plant');
  assert.equal(wb.caseId, 'TC-D4');
  assert.equal(wb.lines[0]?.released, 10); // 原放行/原解除决定保留
  assert.equal(wb.lines[0]?.pending, 30);
});

test('缺段以无读数区间表示时同样归因，补送连续记录并重新核验后才可解除', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await coldSeed(h);
  const lot = await releaseCold(h, seed, 'L1', 40, 6);
  await receiver(h);
  const load = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 40, 'D5'));
  const sealed = load.sealedAt;
  h.advance(100);
  const signed = await h.command<Dispatch>('recipient', 'sign-dispatch', receiptBody(h, load, lot, 40, 0));

  await h.command('carrier', 'register-transport', {
    transport: 'T-D5', dispatch: 'D5', version: signed.revision, carrier: 'carrier-co',
    document: 'log-d5', evidence: 'LOG-INIT',
    segments: [
      {id: 'SEG-A', startAt: at(sealed, 0), endAt: at(sealed, 40),
        readings: [{at: at(sealed, 0), value: 5}, {at: at(sealed, 40), value: 6}]},
      {id: 'SEG-GAP', startAt: at(sealed, 40), endAt: at(sealed, 70), readings: []},
      {id: 'SEG-B', startAt: at(sealed, 70), endAt: at(sealed, 100),
        readings: [{at: at(sealed, 70), value: 5}, {at: at(sealed, 95), value: 6}]},
    ],
  });
  await h.command('recipient', 'open-temperature-case', {
    case: 'TC-D5', dispatch: 'D5', version: signed.revision, lines: [{lot: 'L1', retained: 40}],
  });
  const v1 = await h.command<{fingerprint: string; lines: Array<Record<string, unknown>>}>('lab',
    'verify-temperature', {case: 'TC-D5', version: 1, verification: 'V1'});
  const l1v1 = v1.lines[0]!;
  assert.equal(l1v1.status, 'affected');
  assert.equal(l1v1.releasableUnits, 0);
  const gap = (l1v1.unresolvedGaps as Array<{startAt: string; endAt: string}>)[0]!;
  assert.equal(gap.startAt, at(sealed, 40));
  assert.equal(gap.endAt, at(sealed, 70));
  const impacts = l1v1.impacts as Array<{kind: string; segment?: string; outcome: string}>;
  assert.ok(impacts.some(i => i.kind === 'gap' && i.segment === 'SEG-GAP'));
  assert.ok(!impacts.some(i => i.kind === 'covered' && i.segment === 'SEG-GAP'));

  await h.command('carrier', 'supplement-transport', {
    transport: 'T-D5', version: 1, evidence: 'LOG-FILL', document: 'fill-d5',
    segments: [{id: 'SEG-GAP-FILL', startAt: at(sealed, 40), endAt: at(sealed, 70),
      readings: [{at: at(sealed, 45), value: 6}, {at: at(sealed, 65), value: 5}]}],
  });
  const v2 = await h.command<{fingerprint: string; lines: Array<Record<string, unknown>>}>('lab',
    'verify-temperature', {case: 'TC-D5', version: 2, verification: 'V2'});
  assert.equal(v2.lines[0]?.status, 'clear');
  assert.equal(v2.lines[0]?.releasableUnits, 40);
  const released = await h.command<{lines: Array<{lot: string; released: number}>}>('brand',
    'release-temperature', {
      case: 'TC-D5', version: 3, release: 'REL-40', verification: 'V2',
      verificationFingerprint: v2.fingerprint, reason: '缺段已由补交连续记录填平',
      lines: [{lot: 'L1', units: 40}],
    });
  assert.equal(released.lines[0]?.released, 40);
});

interface WaybillShape {
  lines: Array<{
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
    sellable: number;
    tempState: string;
    recallActive: boolean;
    recalls: Array<{id: string; status: string}>;
    analysis: {impacts: Array<{source: string; kind: string; outcome: string}>} | null;
  }>;
}
