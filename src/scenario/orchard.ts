import { type LoadPacket, type PackPacket, type SortPacket } from '../wire/packets.js';

export const WINDOW_START = 1796682000000;
export const SHIPMENT = 'YD-EXPORT-08';

export function registration() {
  return {
    id: SHIPMENT,
    destination: 'MANILA',
    allowedGrades: ['A', 'B'],
    minCartons: 2,
    maxGrams: 50000,
    opensAt: WINDOW_START,
    closesAt: WINDOW_START + 10000,
    devices: [
      { id: 'SORT-1', role: 'sort' },
      { id: 'PACK-1', role: 'pack' },
      { id: 'LOAD-1', role: 'load' },
    ],
  };
}

export function sorting(): SortPacket {
  return {
    kind: 'sort', shipmentId: SHIPMENT, packetId: 'SP-1',
    deviceId: 'SORT-1', issuedAt: WINDOW_START + 100,
    bins: [
      { id: 'BIN-A', orchard: 'ORCHARD-1', grade: 'A', count: 100, grams: 18000, defects: 1 },
      { id: 'BIN-B', orchard: 'ORCHARD-2', grade: 'B', count: 100, grams: 18000, defects: 5 },
    ],
  };
}

export function packing(): PackPacket {
  return {
    kind: 'pack', shipmentId: SHIPMENT, packetId: 'PP-1',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 200,
    cartons: [
      { id: 'BOX-A', grade: 'A', grams: 3600, portions: [{ binId: 'BIN-A', count: 20, grams: 3600 }] },
      { id: 'BOX-B', grade: 'B', grams: 3600, portions: [{ binId: 'BIN-B', count: 20, grams: 3600 }] },
    ],
  };
}

export function loading(): LoadPacket {
  return {
    kind: 'load', shipmentId: SHIPMENT, packetId: 'LP-1',
    deviceId: 'LOAD-1', issuedAt: WINDOW_START + 300,
    containerId: 'CONT-1', seal: 'SEAL-1', grams: 7200,
    slots: [
      { cartonId: 'BOX-A', position: 1, grams: 3600 },
      { cartonId: 'BOX-B', position: 2, grams: 3600 },
    ],
  };
}

/**
 * 两柜错箱调换合成场景：
 * LP-S1（CONT-S1 / SEAL-S1）登记 BOX-P1、BOX-P2；
 * LP-S2（CONT-S2 / SEAL-S2）登记 BOX-Q1、BOX-Q2。
 * 现场发现 BOX-P2 与 BOX-Q1 互相装错，调换单 SW-DEMO-1 交换这两个箱。
 */
export const SWAP_SHIPMENT = 'YD-SWAP-01';
export const SWAP_ID = 'SW-DEMO-1';
export const SWAP_AT = WINDOW_START + 500;
export const SWAP_VERIFY_A_AT = WINDOW_START + 600;
export const SWAP_VERIFY_B_AT = WINDOW_START + 700;
export const SWAP_RELEASE_A_AT = WINDOW_START + 800;
export const SWAP_RELEASE_B_AT = WINDOW_START + 900;

export function swapRegistration() {
  return {
    id: SWAP_SHIPMENT,
    destination: 'SINGAPORE',
    allowedGrades: ['A', 'B'],
    minCartons: 2,
    maxGrams: 100000,
    opensAt: WINDOW_START,
    closesAt: WINDOW_START + 20000,
    devices: [
      { id: 'SORT-1', role: 'sort' },
      { id: 'PACK-1', role: 'pack' },
      { id: 'LOAD-1', role: 'load' },
      { id: 'LOAD-2', role: 'load' },
    ],
  };
}

export function swapSorting(): SortPacket {
  return {
    kind: 'sort', shipmentId: SWAP_SHIPMENT, packetId: 'SP-SW-1',
    deviceId: 'SORT-1', issuedAt: WINDOW_START + 100,
    bins: [
      { id: 'BIN-P1', orchard: 'ORCHARD-NORTH', grade: 'A', count: 40, grams: 6000, defects: 0 },
      { id: 'BIN-P2', orchard: 'ORCHARD-NORTH', grade: 'A', count: 40, grams: 8000, defects: 0 },
      { id: 'BIN-Q1', orchard: 'ORCHARD-SOUTH', grade: 'B', count: 40, grams: 5000, defects: 3 },
      { id: 'BIN-Q2', orchard: 'ORCHARD-SOUTH', grade: 'B', count: 40, grams: 7000, defects: 3 },
    ],
  };
}

export function swapPacking(): PackPacket {
  return {
    kind: 'pack', shipmentId: SWAP_SHIPMENT, packetId: 'PP-SW-1',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 200,
    cartons: [
      { id: 'BOX-P1', grade: 'A', grams: 3000, portions: [{ binId: 'BIN-P1', count: 20, grams: 3000 }] },
      { id: 'BOX-P2', grade: 'A', grams: 4000, portions: [{ binId: 'BIN-P2', count: 20, grams: 4000 }] },
      { id: 'BOX-Q1', grade: 'B', grams: 2500, portions: [{ binId: 'BIN-Q1', count: 20, grams: 2500 }] },
      { id: 'BOX-Q2', grade: 'B', grams: 3500, portions: [{ binId: 'BIN-Q2', count: 20, grams: 3500 }] },
    ],
  };
}

export function swapLoadOne(): LoadPacket {
  return {
    kind: 'load', shipmentId: SWAP_SHIPMENT, packetId: 'LP-S1',
    deviceId: 'LOAD-1', issuedAt: WINDOW_START + 300,
    containerId: 'CONT-S1', seal: 'SEAL-S1', grams: 7000,
    slots: [
      { cartonId: 'BOX-P1', position: 1, grams: 3000 },
      { cartonId: 'BOX-P2', position: 2, grams: 4000 },
    ],
  };
}

export function swapLoadTwo(): LoadPacket {
  return {
    kind: 'load', shipmentId: SWAP_SHIPMENT, packetId: 'LP-S2',
    deviceId: 'LOAD-2', issuedAt: WINDOW_START + 300,
    containerId: 'CONT-S2', seal: 'SEAL-S2', grams: 6000,
    slots: [
      { cartonId: 'BOX-Q1', position: 1, grams: 2500 },
      { cartonId: 'BOX-Q2', position: 2, grams: 3500 },
    ],
  };
}

/** 调换登记请求：交换 LP-S1 的 BOX-P2 与 LP-S2 的 BOX-Q1。 */
export function swapRequest() {
  return {
    id: SWAP_ID,
    at: SWAP_AT,
    operator: 'CLERK-1',
    loadA: 'LP-S1',
    cartonA: 'BOX-P2',
    loadB: 'LP-S2',
    cartonB: 'BOX-Q1',
  };
}

/** 两侧对调后班组应看到的实物箱序（用于封签核对证据）。 */
export function swapObservedAfter() {
  return {
    A: [
      { position: 1, cartonId: 'BOX-P1', grams: 3000 },
      { position: 2, cartonId: 'BOX-Q1', grams: 2500 },
    ],
    B: [
      { position: 1, cartonId: 'BOX-P2', grams: 4000 },
      { position: 2, cartonId: 'BOX-Q2', grams: 3500 },
    ],
  } as const;
}

