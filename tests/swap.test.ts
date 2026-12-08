import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WarehouseDatabase, WarehouseError } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { cartonDetail, loadDetail, shipmentSummary } from '../src/warehouse/query.js';
import { cancelLoad, confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { encodePacket } from '../src/wire/packets.js';
import {
  cancelSwap,
  createSwap,
  getSwap,
  listSwaps,
  rejectSwap,
  verifySwapSide,
} from '../src/warehouse/swap.js';
import {
  SWAP_AT,
  SWAP_ID,
  SWAP_RELEASE_A_AT,
  SWAP_RELEASE_B_AT,
  SWAP_SHIPMENT,
  SWAP_VERIFY_A_AT,
  SWAP_VERIFY_B_AT,
  WINDOW_START,
  swapLoadOne,
  swapLoadTwo,
  swapObservedAfter,
  swapPacking,
  swapRegistration,
  swapRequest,
  swapSorting,
} from '../src/scenario/orchard.js';

function checkError(code: string) {
  return (error: unknown) => error instanceof WarehouseError && error.code === code;
}

function setupWorld(db: WarehouseDatabase) {
  registerShipment(db, swapRegistration());
  const sort = ingest(db, encodePacket(swapSorting()));
  const pack = ingest(db, encodePacket(swapPacking()));
  const loadA = ingest(db, encodePacket(swapLoadOne()));
  const loadB = ingest(db, encodePacket(swapLoadTwo()));
  return { sort, pack, loadA, loadB };
}

type World = ReturnType<typeof setupWorld>;

function freshSwap<T>(work: (db: WarehouseDatabase, world: World) => T): T {
  const db = new WarehouseDatabase(':memory:');
  try {
    return work(db, setupWorld(db));
  } finally {
    db.close();
  }
}

function slotRows(db: WarehouseDatabase, load: string) {
  return db.all<{ carton: string; grams: number }>(
    'SELECT carton, grams FROM slots WHERE shipment = ? AND load = ? ORDER BY position',
    SWAP_SHIPMENT, load,
  );
}

function cartonLoad(db: WarehouseDatabase, carton: string): string | null {
  return db.one<{ load: string }>(
    'SELECT load FROM carton_claims WHERE shipment = ? AND carton = ?', SWAP_SHIPMENT, carton,
  )?.load ?? null;
}

function sideACheck() {
  return {
    at: SWAP_VERIFY_A_AT, operator: 'GUARD-1', side: 'A' as const,
    seal: 'SEAL-S1', observed: swapObservedAfter().A,
  };
}

function sideBCheck() {
  return {
    at: SWAP_VERIFY_B_AT, operator: 'GUARD-2', side: 'B' as const,
    seal: 'SEAL-S2', observed: swapObservedAfter().B,
  };
}

test('调换在单个事务内原子交换两柜的箱序、重量与占用并生成修订摘要', () => freshSwap((db) => {
  const created = createSwap(db, SWAP_SHIPMENT, swapRequest());
  assert.equal(created.outcome, 'created');
  assert.equal(created.swap.status, 'pending');
  assert.deepEqual(created.swap.pendingLoads, ['LP-S1', 'LP-S2']);

  assert.deepEqual(
    slotRows(db, 'LP-S1').map(row => [row.carton, row.grams]),
    [['BOX-P1', 3000], ['BOX-Q1', 2500]],
  );
  assert.deepEqual(
    slotRows(db, 'LP-S2').map(row => [row.carton, row.grams]),
    [['BOX-P2', 4000], ['BOX-Q2', 3500]],
  );
  assert.equal(
    db.one<{ grams: number }>('SELECT grams FROM loads WHERE shipment = ? AND packet = ?', SWAP_SHIPMENT, 'LP-S1')?.grams,
    5500,
  );
  assert.equal(
    db.one<{ grams: number }>('SELECT grams FROM loads WHERE shipment = ? AND packet = ?', SWAP_SHIPMENT, 'LP-S2')?.grams,
    7500,
  );
  assert.equal(cartonLoad(db, 'BOX-P1'), 'LP-S1');
  assert.equal(cartonLoad(db, 'BOX-Q1'), 'LP-S1');
  assert.equal(cartonLoad(db, 'BOX-P2'), 'LP-S2');
  assert.equal(cartonLoad(db, 'BOX-Q2'), 'LP-S2');
  assert.equal(db.all('SELECT * FROM carton_claims').length, 4);

  const digestA = created.swap.sides[0]!.evidenceDigest;
  const digestB = created.swap.sides[1]!.evidenceDigest;
  assert.match(digestA, /^[0-9a-f]{64}$/);
  assert.match(digestB, /^[0-9a-f]{64}$/);
  assert.notEqual(digestA, '');
  assert.notEqual(digestB, '');

  const detailA = loadDetail(db, SWAP_SHIPMENT, 'LP-S1');
  assert.equal(detailA.evidence.revised, true);
  assert.equal(detailA.evidence.digest, digestA);
  assert.equal(detailA.swap?.id, SWAP_ID);
  assert.deepEqual(detailA.swap?.pendingLoads, ['LP-S1', 'LP-S2']);

  const movedP2 = cartonDetail(db, SWAP_SHIPMENT, 'BOX-P2');
  assert.equal(movedP2.carton.active_load, 'LP-S2');
  assert.equal(movedP2.swap?.id, SWAP_ID);
  assert.equal(movedP2.swap?.role, 'A');
  assert.equal(movedP2.swap?.counterpartCarton, 'BOX-Q1');

  const summary = shipmentSummary(db, SWAP_SHIPMENT);
  assert.equal(summary.swaps?.total, 1);
  assert.equal(summary.swaps?.pending, 1);
}));

test('重复调换按单号幂等；无单号重复或同箱/同柜新请求返回原单进度与待核对柜', () => freshSwap((db) => {
  const request = swapRequest();
  const first = createSwap(db, SWAP_SHIPMENT, request);
  assert.equal(first.outcome, 'created');

  const replay = createSwap(db, SWAP_SHIPMENT, { ...request, at: SWAP_VERIFY_A_AT, operator: 'OTHER-CLERK' });
  assert.equal(replay.outcome, 'duplicate');
  assert.equal(replay.swap.id, SWAP_ID);
  assert.equal(db.all('SELECT * FROM swaps').length, 1);

  assert.throws(
    () => createSwap(db, SWAP_SHIPMENT, { ...request, cartonA: 'BOX-P1' }),
    checkError('SWAP_ID_CONFLICT'),
  );

  verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, sideACheck());
  assert.deepEqual(getSwap(db, SWAP_SHIPMENT, SWAP_ID).pendingLoads, ['LP-S2']);

  // 同一调换内容、不带单号的重复请求：指出原单与仍需核对的 LP-S2。
  assert.throws(
    () => createSwap(db, SWAP_SHIPMENT, {
      at: SWAP_AT + 10, operator: 'CLERK-1',
      loadA: 'LP-S1', cartonA: 'BOX-P2', loadB: 'LP-S2', cartonB: 'BOX-Q1',
    }),
    (error: unknown) => error instanceof WarehouseError
      && error.code === 'SWAP_IN_PROGRESS'
      && error.context.swapId === SWAP_ID
      && JSON.stringify(error.context.pendingLoads) === JSON.stringify(['LP-S2']),
  );

  // 同柜位、不同箱的其他请求同样被挡住并指向原单。
  assert.throws(
    () => createSwap(db, SWAP_SHIPMENT, {
      at: SWAP_AT + 20, operator: 'CLERK-1',
      loadA: 'LP-S1', cartonA: 'BOX-P1', loadB: 'LP-S2', cartonB: 'BOX-Q2',
    }),
    checkError('SWAP_IN_PROGRESS'),
  );

  const byCarton = listSwaps(db, SWAP_SHIPMENT, new URLSearchParams('carton=BOX-Q1'));
  assert.equal(byCarton.items.length, 1);
  assert.equal(byCarton.items[0]?.id, SWAP_ID);
  const byLoad = listSwaps(db, SWAP_SHIPMENT, new URLSearchParams('load=LP-S1'));
  assert.equal(byLoad.items.length, 1);
  const byStatus = listSwaps(db, SWAP_SHIPMENT, new URLSearchParams('status=pending'));
  assert.equal(byStatus.items.length, 1);
  assert.throws(
    () => listSwaps(db, SWAP_SHIPMENT, new URLSearchParams('status=done')),
    checkError('SWAP_STATUS'),
  );
  assert.throws(() => getSwap(db, SWAP_SHIPMENT, 'SW-NOPE'), checkError('SWAP_UNKNOWN'));
}));

test('封签与实物逐侧把关：证据不符不落核对，单侧通过不放行，双侧一致后回执可独立回查', () => freshSwap((db, world) => {
  const created = createSwap(db, SWAP_SHIPMENT, swapRequest());
  const digestA = created.swap.sides[0]!.evidenceDigest;
  const digestB = created.swap.sides[1]!.evidenceDigest;

  assert.throws(
    () => verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideACheck(), seal: 'SEAL-X' }),
    checkError('LOAD_EVIDENCE'),
  );
  assert.throws(
    () => verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, {
      ...sideACheck(),
      observed: [
        { position: 1, cartonId: 'BOX-Q1', grams: 2500 },
        { position: 2, cartonId: 'BOX-P1', grams: 3000 },
      ],
    }),
    checkError('SWAP_PHYSICAL_MISMATCH'),
  );
  assert.throws(
    () => verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideACheck(), digest: 'a'.repeat(64) }),
    checkError('LOAD_EVIDENCE'),
  );
  assert.equal(getSwap(db, SWAP_SHIPMENT, SWAP_ID).sides[0]!.sealChecked, false);

  const checkA = verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideACheck(), digest: world.loadA.digest });
  assert.equal(checkA.outcome, 'checked');
  assert.deepEqual(checkA.swap.pendingLoads, ['LP-S2']);
  assert.equal(verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideACheck(), digest: world.loadA.digest }).outcome, 'duplicate');

  assert.throws(
    () => confirmRelease(db, SWAP_SHIPMENT, 'LP-S1', {
      digest: digestA, seal: 'SEAL-S1', operator: 'GUARD-1', at: SWAP_RELEASE_A_AT,
    }),
    checkError('SWAP_SEAL_PENDING'),
  );
  assert.throws(
    () => confirmRelease(db, SWAP_SHIPMENT, 'LP-S2', {
      digest: digestB, seal: 'SEAL-S2', operator: 'GUARD-2', at: SWAP_RELEASE_B_AT,
    }),
    checkError('SWAP_SEAL_PENDING'),
  );
  assert.equal(db.all('SELECT * FROM releases').length, 0);

  assert.throws(
    () => verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, {
      ...sideBCheck(),
      observed: [
        { position: 1, cartonId: 'BOX-P2', grams: 4001 },
        { position: 2, cartonId: 'BOX-Q2', grams: 3500 },
      ],
    }),
    checkError('SWAP_PHYSICAL_MISMATCH'),
  );
  const checkB = verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideBCheck(), digest: world.loadB.digest });
  assert.equal(checkB.outcome, 'completed');
  assert.equal(checkB.swap.status, 'verified');
  assert.deepEqual(checkB.swap.pendingLoads, []);

  // 对调修订摘要与旧包摘要都可作为签放凭据；回执绑定对调后的有效摘要。
  const releaseA = confirmRelease(db, SWAP_SHIPMENT, 'LP-S1', {
    digest: world.loadA.digest, seal: 'SEAL-S1', operator: 'GUARD-1', at: SWAP_RELEASE_A_AT,
  });
  assert.equal(releaseA.outcome, 'released');
  const releaseB = confirmRelease(db, SWAP_SHIPMENT, 'LP-S2', {
    digest: digestB, seal: 'SEAL-S2', operator: 'GUARD-2', at: SWAP_RELEASE_B_AT,
  });
  assert.equal(releaseB.outcome, 'released');
  const finished = getSwap(db, SWAP_SHIPMENT, SWAP_ID);
  assert.equal(finished.status, 'completed');
  assert.ok(finished.closedAt !== null);

  const receiptABytes = issuedReceipt(db, SWAP_SHIPMENT, 'LP-S1');
  const verifiedA = decodeReceipt(receiptABytes);
  assert.equal(verifiedA.digest, releaseA.digest);
  assert.equal(verifiedA.receipt.loadDigest, digestA);
  assert.equal(verifiedA.receipt.containerId, 'CONT-S1');
  assert.equal(verifiedA.receipt.seal, 'SEAL-S1');
  assert.deepEqual(verifiedA.receipt.cartons.map(c => c.cartonId), ['BOX-P1', 'BOX-Q1']);
  assert.deepEqual(verifiedA.receipt.cartons.map(c => c.grams), [3000, 2500]);
  assert.deepEqual(verifiedA.receipt.cartons.map(c => c.grade), ['A', 'B']);
  assert.equal(verifiedA.receipt.grams, 5500);

  const receiptBBytes = issuedReceipt(db, SWAP_SHIPMENT, 'LP-S2');
  const verifiedB = decodeReceipt(receiptBBytes);
  assert.equal(verifiedB.digest, releaseB.digest);
  assert.equal(verifiedB.receipt.loadDigest, digestB);
  assert.deepEqual(verifiedB.receipt.cartons.map(c => c.cartonId), ['BOX-P2', 'BOX-Q2']);
  assert.deepEqual(verifiedB.receipt.cartons.map(c => c.grams), [4000, 3500]);
  assert.deepEqual(verifiedB.receipt.cartons.map(c => c.grade), ['A', 'B']);
  assert.equal(verifiedB.receipt.grams, 7500);

  for (const receipt of [verifiedA.receipt, verifiedB.receipt]) {
    for (const carton of receipt.cartons) {
      assert.equal(carton.packingDigest, world.pack.digest);
    }
  }

  const q1 = cartonDetail(db, SWAP_SHIPMENT, 'BOX-Q1');
  assert.equal(q1.carton.active_load, 'LP-S1');
  assert.equal(q1.carton.packet, 'PP-SW-1');
  assert.equal(q1.portions[0]?.bin, 'BIN-Q1');
  assert.equal(q1.portions[0]?.orchard, 'ORCHARD-SOUTH');
  assert.equal(q1.portions[0]?.packet, 'SP-SW-1');
  assert.equal(q1.swap?.status, 'completed');

  const p2 = cartonDetail(db, SWAP_SHIPMENT, 'BOX-P2');
  assert.equal(p2.carton.active_load, 'LP-S2');
  assert.equal(p2.carton.packet, 'PP-SW-1');
  assert.equal(p2.portions[0]?.bin, 'BIN-P2');
  assert.equal(p2.portions[0]?.orchard, 'ORCHARD-NORTH');

  assert.equal(
    confirmRelease(db, SWAP_SHIPMENT, 'LP-S1', {
      digest: digestA, seal: 'SEAL-S1', operator: 'GUARD-1', at: SWAP_RELEASE_A_AT,
    }).outcome,
    'duplicate',
  );

  // 两柜签放完成后，同一调换单号重放仍幂等返回已完成原单，而不是被已签放柜位挡住。
  const replayAfterDone = createSwap(db, SWAP_SHIPMENT, swapRequest());
  assert.equal(replayAfterDone.outcome, 'duplicate');
  assert.equal(replayAfterDone.swap.status, 'completed');
}));

test('任一侧拒绝调换时两侧占用整体回滚，不产生单边改账；回滚后可按旧包签放并重新发起', () => freshSwap((db, world) => {
  createSwap(db, SWAP_SHIPMENT, swapRequest());
  verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, sideACheck());

  const rejected = rejectSwap(db, SWAP_SHIPMENT, SWAP_ID, {
    at: WINDOW_START + 650, operator: 'GUARD-2', side: 'B', reason: 'SEAL-BROKEN',
  });
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.swap.status, 'rejected');
  assert.equal(rejected.swap.rejectSide, 'B');
  assert.equal(rejected.swap.rejectReason, 'SEAL-BROKEN');
  assert.equal(rejected.swap.reversedAt, WINDOW_START + 650);

  assert.deepEqual(
    slotRows(db, 'LP-S1').map(row => row.carton), ['BOX-P1', 'BOX-P2'],
  );
  assert.deepEqual(
    slotRows(db, 'LP-S2').map(row => row.carton), ['BOX-Q1', 'BOX-Q2'],
  );
  assert.equal(cartonLoad(db, 'BOX-P2'), 'LP-S1');
  assert.equal(cartonLoad(db, 'BOX-Q1'), 'LP-S2');
  assert.equal(
    db.one<{ grams: number }>('SELECT grams FROM loads WHERE shipment=? AND packet=?', SWAP_SHIPMENT, 'LP-S1')?.grams,
    7000,
  );
  assert.equal(
    db.one<{ grams: number }>('SELECT grams FROM loads WHERE shipment=? AND packet=?', SWAP_SHIPMENT, 'LP-S2')?.grams,
    6000,
  );
  const view = getSwap(db, SWAP_SHIPMENT, SWAP_ID);
  assert.equal(view.sides[0]!.currentCarton, 'BOX-P2');
  assert.equal(view.sides[1]!.currentCarton, 'BOX-Q1');

  assert.equal(
    rejectSwap(db, SWAP_SHIPMENT, SWAP_ID, { at: WINDOW_START + 650, operator: 'GUARD-2', side: 'B' }).outcome,
    'duplicate',
  );
  assert.throws(() => verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, sideBCheck()), checkError('SWAP_TERMINAL'));

  const release = confirmRelease(db, SWAP_SHIPMENT, 'LP-S1', {
    digest: world.loadA.digest, seal: 'SEAL-S1', operator: 'GUARD-1', at: SWAP_RELEASE_A_AT,
  });
  assert.equal(release.outcome, 'released');
  const receipt = decodeReceipt(issuedReceipt(db, SWAP_SHIPMENT, 'LP-S1')).receipt;
  assert.deepEqual(receipt.cartons.map(c => c.cartonId), ['BOX-P1', 'BOX-P2']);
  assert.equal(receipt.grams, 7000);
}));

test('拒绝回滚后占用恢复，可用新单号就同一对箱重新发起调换并保留旧单留痕', () => freshSwap((db) => {
  createSwap(db, SWAP_SHIPMENT, swapRequest());
  rejectSwap(db, SWAP_SHIPMENT, SWAP_ID, {
    at: WINDOW_START + 650, operator: 'CLERK-1', reason: '误报',
  });

  const retry = createSwap(db, SWAP_SHIPMENT, {
    ...swapRequest(), id: 'SW-RETRY-1', at: WINDOW_START + 1200, operator: 'CLERK-1',
  });
  assert.equal(retry.outcome, 'created');
  assert.equal(retry.swap.id, 'SW-RETRY-1');
  assert.equal(retry.swap.status, 'pending');
  assert.deepEqual(
    slotRows(db, 'LP-S1').map(row => [row.carton, row.grams]),
    [['BOX-P1', 3000], ['BOX-Q1', 2500]],
  );
  assert.equal(getSwap(db, SWAP_SHIPMENT, SWAP_ID).status, 'rejected');
}));

test('未开始核对就撤销调换也原子归位，终态单不能再核对', () => freshSwap((db) => {
  createSwap(db, SWAP_SHIPMENT, swapRequest());
  const cancelled = cancelSwap(db, SWAP_SHIPMENT, SWAP_ID, {
    at: WINDOW_START + 550, operator: 'CLERK-1', reason: '窗口内改期',
  });
  assert.equal(cancelled.outcome, 'canceled');
  assert.equal(cancelled.swap.status, 'canceled');
  assert.deepEqual(slotRows(db, 'LP-S1').map(row => row.carton), ['BOX-P1', 'BOX-P2']);
  assert.deepEqual(slotRows(db, 'LP-S2').map(row => row.carton), ['BOX-Q1', 'BOX-Q2']);
  assert.throws(() => verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, sideACheck()), checkError('SWAP_TERMINAL'));
}));

test('调换办理中不能直接撤销柜位；拒绝回滚后撤销恢复正常', () => freshSwap((db, world) => {
  createSwap(db, SWAP_SHIPMENT, swapRequest());
  const cancelCheck = {
    digest: world.loadA.digest, seal: 'SEAL-S1', operator: 'GUARD-1', at: WINDOW_START + 560,
  };
  assert.throws(() => cancelLoad(db, SWAP_SHIPMENT, 'LP-S1', cancelCheck), checkError('SWAP_ACTIVE'));

  verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideACheck(), digest: world.loadA.digest });
  assert.throws(() => cancelLoad(db, SWAP_SHIPMENT, 'LP-S1', { ...cancelCheck, at: WINDOW_START + 620 }),
    checkError('SWAP_ACTIVE'));

  rejectSwap(db, SWAP_SHIPMENT, SWAP_ID, {
    at: WINDOW_START + 650, operator: 'CLERK-1', side: 'B', reason: '改期',
  });
  const canceled = cancelLoad(db, SWAP_SHIPMENT, 'LP-S1', { ...cancelCheck, at: WINDOW_START + 660 });
  assert.equal(canceled.outcome, 'canceled');
  assert.equal(loadDetail(db, SWAP_SHIPMENT, 'LP-S1').status, 'canceled');
}));

test('两侧封签核对完成但尚未签放时，撤柜仍被调换闸门拒绝', () => freshSwap((db, world) => {
  createSwap(db, SWAP_SHIPMENT, swapRequest());
  verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideACheck(), digest: world.loadA.digest });
  verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideBCheck(), digest: world.loadB.digest });
  assert.throws(
    () => cancelLoad(db, SWAP_SHIPMENT, 'LP-S1', {
      digest: world.loadA.digest, seal: 'SEAL-S1', operator: 'GUARD-1',
      at: SWAP_RELEASE_A_AT - 50,
    }),
    checkError('SWAP_ACTIVE'),
  );
}));

test('旧交接包同字节重投幂等且不恢复旧占用，换号旧清单被占用规则拒绝', () => freshSwap((db, world) => {
  createSwap(db, SWAP_SHIPMENT, swapRequest());
  verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideACheck(), digest: world.loadA.digest });
  verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, { ...sideBCheck(), digest: world.loadB.digest });

  assert.equal(ingest(db, encodePacket(swapLoadOne())).outcome, 'duplicate');
  assert.equal(ingest(db, encodePacket(swapLoadTwo())).outcome, 'duplicate');
  assert.deepEqual(slotRows(db, 'LP-S1').map(row => row.carton), ['BOX-P1', 'BOX-Q1']);
  assert.deepEqual(slotRows(db, 'LP-S2').map(row => row.carton), ['BOX-P2', 'BOX-Q2']);

  const tampered = { ...swapLoadOne(), seal: 'SEAL-OTHER' };
  assert.throws(() => ingest(db, encodePacket(tampered)), checkError('PACKET_ID_CONFLICT'));

  const sameContainerOld = { ...swapLoadOne(), packetId: 'LP-OLD-C' };
  assert.throws(() => ingest(db, encodePacket(sameContainerOld)), checkError('CONTAINER_CLAIMED'));

  // 旧顺序换一个新柜号补传，但首箱就是已换到 LP-S2 的 BOX-P2。
  const oldOrderElsewhere = {
    ...swapLoadOne(),
    packetId: 'LP-OLD-X',
    containerId: 'CONT-OLD-X',
    seal: 'SEAL-OLD-X',
    grams: 7000,
    slots: [
      { position: 1, cartonId: 'BOX-P2', grams: 4000 },
      { position: 2, cartonId: 'BOX-P1', grams: 3000 },
    ],
  };
  assert.throws(
    () => ingest(db, encodePacket(oldOrderElsewhere)),
    (error: unknown) => error instanceof WarehouseError
      && error.code === 'CARTON_CLAIMED'
      && error.context.activeLoad === 'LP-S2',
  );
  assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM packets')?.n, 4);
  assert.deepEqual(slotRows(db, 'LP-S1').map(row => row.carton), ['BOX-P1', 'BOX-Q1']);
  assert.deepEqual(slotRows(db, 'LP-S2').map(row => row.carton), ['BOX-P2', 'BOX-Q2']);
}));

test('调换进度与签放回执在台账重开后保持，旧包重开重投仍是同一份接收', () => {
  const directory = mkdtempSync(join(tmpdir(), 'citrus-swap-persist-'));
  const file = join(directory, 'swap.sqlite3');
  try {
    const first = new WarehouseDatabase(file);
    try {
      const world = setupWorld(first);
      const created = createSwap(first, SWAP_SHIPMENT, swapRequest());
      verifySwapSide(first, SWAP_SHIPMENT, SWAP_ID, { ...sideACheck(), digest: world.loadA.digest });
      verifySwapSide(first, SWAP_SHIPMENT, SWAP_ID, { ...sideBCheck(), digest: world.loadB.digest });
      confirmRelease(first, SWAP_SHIPMENT, 'LP-S1', {
        digest: created.swap.sides[0]!.evidenceDigest, seal: 'SEAL-S1',
        operator: 'GUARD-1', at: SWAP_RELEASE_A_AT,
      });
      confirmRelease(first, SWAP_SHIPMENT, 'LP-S2', {
        digest: created.swap.sides[1]!.evidenceDigest, seal: 'SEAL-S2',
        operator: 'GUARD-2', at: SWAP_RELEASE_B_AT,
      });
    } finally {
      first.close();
    }

    const reopened = new WarehouseDatabase(file);
    try {
      assert.equal(reopened.all('PRAGMA foreign_key_check').length, 0);
      assert.equal(getSwap(reopened, SWAP_SHIPMENT, SWAP_ID).status, 'completed');
      const receipt = decodeReceipt(issuedReceipt(reopened, SWAP_SHIPMENT, 'LP-S1')).receipt;
      assert.deepEqual(receipt.cartons.map(c => c.cartonId), ['BOX-P1', 'BOX-Q1']);
      assert.equal(ingest(reopened, encodePacket(swapLoadOne())).outcome, 'duplicate');
      assert.deepEqual(
        slotRows(reopened, 'LP-S1').map(row => row.carton), ['BOX-P1', 'BOX-Q1'],
      );
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
