import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createQuayServer } from '../src/service/http.js';
import { WarehouseDatabase } from '../src/warehouse/database.js';
import {
  SWAP_ID,
  SWAP_RELEASE_A_AT,
  SWAP_RELEASE_B_AT,
  SWAP_SHIPMENT,
  SWAP_VERIFY_A_AT,
  SWAP_VERIFY_B_AT,
  WINDOW_START,
  swapObservedAfter,
  swapRequest,
} from '../src/scenario/orchard.js';
import { setupSwapWorld } from './swap-helpers.js';

async function withSwapServer(work: (base: string) => Promise<void>): Promise<void> {
  const db = new WarehouseDatabase(':memory:');
  setupSwapWorld(db);
  const server = createQuayServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await work('http://127.0.0.1:' + address.port);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    db.close();
  }
}

function postJSON(base: string, path: string, value: unknown): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
}

function postBinary(base: string, path: string, bytes: Buffer): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(bytes),
  });
}

const swapPath = `/shipments/${SWAP_SHIPMENT}/swaps`;
const swapItemPath = `${swapPath}/${SWAP_ID}`;

test('HTTP 调换入口：登记、进度查询、双侧核对闸门、签放回执核验全链路', () => withSwapServer(async (base) => {
  const createdResponse = await postJSON(base, swapPath, swapRequest());
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as {
    outcome: string; swap: { id: string; sides: { evidenceDigest: string }[] };
  };
  assert.equal(created.outcome, 'created');
  const digestA = created.swap.sides[0]!.evidenceDigest;
  const digestB = created.swap.sides[1]!.evidenceDigest;

  const listResponse = await fetch(base + swapPath + '?carton=BOX-Q1');
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json() as { items: { id: string }[] };
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0]?.id, SWAP_ID);

  const detailResponse = await fetch(base + swapItemPath);
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json() as { status: string; pendingLoads: string[] };
  assert.equal(detail.status, 'pending');
  assert.deepEqual(detail.pendingLoads, ['LP-S1', 'LP-S2']);

  const earlyRelease = await postJSON(base, `/shipments/${SWAP_SHIPMENT}/loads/LP-S1/release`, {
    digest: digestA, seal: 'SEAL-S1', operator: 'GUARD-1', at: SWAP_RELEASE_A_AT,
  });
  assert.equal(earlyRelease.status, 409);
  assert.equal((await earlyRelease.json()).code, 'SWAP_SEAL_PENDING');

  const verifyA = await postJSON(base, `${swapItemPath}/verify`, {
    at: SWAP_VERIFY_A_AT, operator: 'GUARD-1', side: 'A',
    seal: 'SEAL-S1', observed: swapObservedAfter().A,
  });
  assert.equal(verifyA.status, 200);
  assert.equal((await verifyA.json()).outcome, 'checked');

  const duplicateCreate = await postJSON(base, swapPath, swapRequest());
  assert.equal(duplicateCreate.status, 200);
  assert.equal((await duplicateCreate.json()).outcome, 'duplicate');

  const related = await postJSON(base, swapPath, {
    id: 'SW-DUP-2', at: SWAP_VERIFY_A_AT + 10, operator: 'CLERK-1',
    loadA: 'LP-S1', cartonA: 'BOX-P2', loadB: 'LP-S2', cartonB: 'BOX-Q1',
  });
  assert.equal(related.status, 409);
  const relatedBody = await related.json() as { code: string; detail: { pendingLoads: string[] } };
  assert.equal(relatedBody.code, 'SWAP_IN_PROGRESS');
  assert.deepEqual(relatedBody.detail.pendingLoads, ['LP-S2']);

  // 兼容 /check 动作别名，并用 load 指定侧别。
  const verifyB = await postJSON(base, `${swapItemPath}/check`, {
    at: SWAP_VERIFY_B_AT, operator: 'GUARD-2', load: 'LP-S2',
    seal: 'SEAL-S2', observed: swapObservedAfter().B,
  });
  assert.equal(verifyB.status, 200);
  const verifyBBody = await verifyB.json() as { outcome: string; swap: { status: string } };
  assert.equal(verifyBBody.outcome, 'completed');
  assert.equal(verifyBBody.swap.status, 'verified');

  const wrongMethod = await fetch(base + `${swapItemPath}/verify`, { method: 'GET' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');

  const missing = await fetch(base + `/shipments/${SWAP_SHIPMENT}/swaps/SW-NOPE`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'SWAP_UNKNOWN');

  const releaseA = await postJSON(base, `/shipments/${SWAP_SHIPMENT}/loads/LP-S1/release`, {
    digest: digestA, seal: 'SEAL-S1', operator: 'GUARD-1', at: SWAP_RELEASE_A_AT,
  });
  assert.equal(releaseA.status, 201);
  const releaseB = await postJSON(base, `/shipments/${SWAP_SHIPMENT}/loads/LP-S2/release`, {
    digest: digestB, seal: 'SEAL-S2', operator: 'GUARD-2', at: SWAP_RELEASE_B_AT,
  });
  assert.equal(releaseB.status, 201);

  const receiptResponse = await fetch(base + `/shipments/${SWAP_SHIPMENT}/loads/LP-S1/receipt`);
  assert.equal(receiptResponse.status, 200);
  assert.equal(receiptResponse.headers.get('content-type'), 'application/octet-stream');
  const receiptBytes = Buffer.from(await receiptResponse.arrayBuffer());
  const verified = await postBinary(base, '/receipts/verify', receiptBytes);
  assert.equal(verified.status, 200);
  const verifiedBody = await verified.json() as {
    receipt: { cartons: { cartonId: string; grams: number }[]; grams: number };
  };
  assert.deepEqual(
    verifiedBody.receipt.cartons.map(c => c.cartonId), ['BOX-P1', 'BOX-Q1'],
  );
  assert.deepEqual(
    verifiedBody.receipt.cartons.map(c => c.grams), [3000, 2500],
  );
  assert.equal(verifiedBody.receipt.grams, 5500);

  const loadDetailResponse = await fetch(base + `/shipments/${SWAP_SHIPMENT}/loads/LP-S1`);
  const loadBody = await loadDetailResponse.json() as {
    evidence: { revised: boolean }; swap: { status: string };
  };
  assert.equal(loadBody.evidence.revised, true);
  assert.equal(loadBody.swap.status, 'completed');
}));

test('HTTP 拒绝调换经 /reject 回滚；并发重复登记只有一单生效，/cancel 别名可用', () => withSwapServer(async (base) => {
  const created = await postJSON(base, swapPath, swapRequest());
  assert.equal(created.status, 201);
  await postJSON(base, `${swapItemPath}/verify`, {
    at: SWAP_VERIFY_A_AT, operator: 'GUARD-1', side: 'A',
    seal: 'SEAL-S1', observed: swapObservedAfter().A,
  });

  const rejected = await postJSON(base, `${swapItemPath}/reject`, {
    at: WINDOW_START + 650, operator: 'GUARD-2', side: 'B', reason: '现场封签不一致',
  });
  assert.equal(rejected.status, 200);
  const rejectedBody = await rejected.json() as { swap: { status: string; rejectSide: string } };
  assert.equal(rejectedBody.swap.status, 'rejected');
  assert.equal(rejectedBody.swap.rejectSide, 'B');

  const loadA = await (await fetch(base + `/shipments/${SWAP_SHIPMENT}/loads/LP-S1`)).json() as {
    slots: { carton: string }[];
  };
  assert.deepEqual(loadA.slots.map(slot => slot.carton), ['BOX-P1', 'BOX-P2']);

  const race = await Promise.all([
    postJSON(base, swapPath, { ...swapRequest(), id: 'SW-RACE-1' }),
    postJSON(base, swapPath, { ...swapRequest(), id: 'SW-RACE-2', at: SWAP_VERIFY_A_AT + 1 }),
  ]);
  const statuses = race.map(response => response.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 409]);
  const winnerIndex = race.findIndex(response => response.status === 201);
  const winner = await race[winnerIndex]!.json() as { swap: { id: string } };
  const loserBody = await race[winnerIndex === 0 ? 1 : 0]!.json() as { code: string };
  assert.equal(loserBody.code, 'SWAP_IN_PROGRESS');

  const cancelled = await postJSON(
    base,
    `/shipments/${SWAP_SHIPMENT}/swaps/${winner.swap.id}/cancel`,
    { at: WINDOW_START + 1300, operator: 'CLERK-1' },
  );
  assert.equal(cancelled.status, 200);
  const cancelledBody = await cancelled.json() as { outcome: string; swap: { status: string } };
  assert.equal(cancelledBody.outcome, 'canceled');
  assert.equal(cancelledBody.swap.status, 'canceled');
  const loadAfterCancel = await (await fetch(base + `/shipments/${SWAP_SHIPMENT}/loads/LP-S2`)).json() as {
    slots: { carton: string }[];
  };
  assert.deepEqual(loadAfterCancel.slots.map(slot => slot.carton), ['BOX-Q1', 'BOX-Q2']);
}));

test('HTTP 入口对非法 JSON 与未知调换单返回统一业务错误', () => withSwapServer(async (base) => {
  const badJson = await fetch(base + swapPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).code, 'JSON');

  const badPayload = await postJSON(base, swapPath, { at: 1, operator: 'X' });
  assert.equal(badPayload.status, 422);
}));
