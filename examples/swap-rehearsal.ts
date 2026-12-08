import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WarehouseDatabase, WarehouseError } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import {
  createSwap,
  getSwap,
  verifySwapSide,
} from '../src/warehouse/swap.js';
import { confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { encodePacket } from '../src/wire/packets.js';
import {
  SWAP_ID,
  SWAP_RELEASE_A_AT,
  SWAP_RELEASE_B_AT,
  SWAP_SHIPMENT,
  SWAP_VERIFY_A_AT,
  SWAP_VERIFY_B_AT,
  swapLoadOne,
  swapLoadTwo,
  swapObservedAfter,
  swapPacking,
  swapRegistration,
  swapRequest,
  swapSorting,
} from '../src/scenario/orchard.js';

const directory = mkdtempSync(join(tmpdir(), 'citrus-swap-'));
const file = join(directory, 'warehouse.sqlite3');
try {
  const db = new WarehouseDatabase(file);
  try {
    registerShipment(db, swapRegistration());
    assert.equal(ingest(db, encodePacket(swapSorting())).outcome, 'accepted');
    assert.equal(ingest(db, encodePacket(swapPacking())).outcome, 'accepted');
    const loadA = ingest(db, encodePacket(swapLoadOne()));
    const loadB = ingest(db, encodePacket(swapLoadTwo()));

    const created = createSwap(db, SWAP_SHIPMENT, swapRequest());
    assert.equal(created.outcome, 'created');
    assert.deepEqual(created.swap.pendingLoads, ['LP-S1', 'LP-S2']);
    assert.equal(db.one<{ grams: number }>('SELECT grams FROM loads WHERE packet = ?', 'LP-S1')?.grams, 5500);
    assert.equal(db.one<{ grams: number }>('SELECT grams FROM loads WHERE packet = ?', 'LP-S2')?.grams, 7500);

    // 只核对一侧时，两柜都不能签放。
    verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, {
      at: SWAP_VERIFY_A_AT, operator: 'GUARD-1', side: 'A',
      seal: 'SEAL-S1', digest: loadA.digest, observed: swapObservedAfter().A,
    });
    assert.throws(
      () => confirmRelease(db, SWAP_SHIPMENT, 'LP-S1', {
        digest: created.swap.sides[0]!.evidenceDigest, seal: 'SEAL-S1',
        operator: 'GUARD-1', at: SWAP_RELEASE_A_AT,
      }),
      error => error instanceof WarehouseError && error.code === 'SWAP_SEAL_PENDING',
    );

    const second = verifySwapSide(db, SWAP_SHIPMENT, SWAP_ID, {
      at: SWAP_VERIFY_B_AT, operator: 'GUARD-2', side: 'B',
      seal: 'SEAL-S2', digest: loadB.digest, observed: swapObservedAfter().B,
    });
    assert.equal(second.outcome, 'completed');
    assert.equal(second.swap.status, 'verified');
    assert.deepEqual(second.swap.pendingLoads, []);

    const releaseA = confirmRelease(db, SWAP_SHIPMENT, 'LP-S1', {
      digest: second.swap.sides[0]!.evidenceDigest, seal: 'SEAL-S1',
      operator: 'GUARD-1', at: SWAP_RELEASE_A_AT,
    });
    const releaseB = confirmRelease(db, SWAP_SHIPMENT, 'LP-S2', {
      digest: second.swap.sides[1]!.evidenceDigest, seal: 'SEAL-S2',
      operator: 'GUARD-2', at: SWAP_RELEASE_B_AT,
    });
    assert.equal(releaseA.outcome, 'released');
    assert.equal(releaseB.outcome, 'released');
    assert.equal(getSwap(db, SWAP_SHIPMENT, SWAP_ID).status, 'completed');

    const receiptA = decodeReceipt(issuedReceipt(db, SWAP_SHIPMENT, 'LP-S1')).receipt;
    const receiptB = decodeReceipt(issuedReceipt(db, SWAP_SHIPMENT, 'LP-S2')).receipt;
    assert.deepEqual(receiptA.cartons.map(item => item.cartonId), ['BOX-P1', 'BOX-Q1']);
    assert.deepEqual(receiptA.cartons.map(item => item.grams), [3000, 2500]);
    assert.equal(receiptA.grams, 5500);
    assert.deepEqual(receiptB.cartons.map(item => item.cartonId), ['BOX-P2', 'BOX-Q2']);
    assert.deepEqual(receiptB.cartons.map(item => item.grams), [4000, 3500]);
    assert.equal(receiptB.grams, 7500);
    assert.ok(receiptA.cartons.every(item => /^[0-9a-f]{64}$/.test(item.packingDigest)));

    // 旧交接包重传只是同字节幂等回执，不能恢复旧占用。
    assert.equal(ingest(db, encodePacket(swapLoadOne())).outcome, 'duplicate');
    assert.deepEqual(
      db.all<{ carton: string }>('SELECT carton FROM slots WHERE load = ? ORDER BY position', 'LP-S1')
        .map(row => row.carton),
      ['BOX-P1', 'BOX-Q1'],
    );
    console.log('两柜错箱调换演练通过：原子对调、双侧封签核对闸门、双柜签放回执与旧包重传隔离均符合预期');
  } finally {
    db.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
