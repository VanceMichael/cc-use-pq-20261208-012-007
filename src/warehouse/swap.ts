import { randomBytes } from 'node:crypto';
import {
  array,
  digestHex,
  identifier,
  object,
  quantity,
  WireError,
} from '../wire/fields.js';
import { MAX_FRAMES } from '../wire/envelope.js';
import { encodePacket, MAX_CARTON_GRAMS, type Grade, type LoadPacket } from '../wire/packets.js';
import { WarehouseDatabase, WarehouseError } from './database.js';
import { checkWindow, requireShipment } from './intake.js';
import { requireManifest } from './loading.js';

const MAX_EPOCH = 253402300799999;

export type SwapStatus = 'pending' | 'verified' | 'completed' | 'rejected' | 'canceled';
export type SwapSideCode = 'A' | 'B';
export type SwapOutcome = 'created' | 'duplicate' | 'checked' | 'completed' | 'rejected' | 'canceled';

export type ObservedSlot = { position: number; cartonId: string; grams: number };

export type SwapRow = {
  shipment: string;
  id: string;
  load_a: string;
  load_b: string;
  carton_a: string;
  carton_b: string;
  position_a: number;
  position_b: number;
  operator: string;
  requested_at: number;
  status: SwapStatus;
  checked_a: number | null;
  checked_b: number | null;
  check_a_operator: string | null;
  check_b_operator: string | null;
  check_a_seal: string | null;
  check_b_seal: string | null;
  check_a_digest: string | null;
  check_b_digest: string | null;
  check_a_evidence: string | null;
  check_b_evidence: string | null;
  verified_at: number | null;
  closed_at: number | null;
  rejected_at: number | null;
  reject_side: SwapSideCode | null;
  reject_reason: string | null;
  reversed_at: number | null;
  digest_a: string | null;
  digest_b: string | null;
};

export type SwapSideView = {
  side: SwapSideCode;
  load: string;
  container: string;
  seal: string;
  /** 调换单登记时该柜位原有的箱（即从本柜换出的箱） */
  carton: string;
  /** 对调后落入本柜的箱 */
  incomingCarton: string;
  /** 受影响的货位序号（两侧互换各自占据的排位） */
  position: number;
  /** 台账当前该排位的箱号与重量（拒绝回滚后会恢复为原箱） */
  currentCarton: string;
  currentGrams: number;
  sealChecked: boolean;
  checkedAt: number | null;
  operator: string | null;
  submittedDigest: string | null;
  observed: ObservedSlot[] | null;
  /** 对调后本柜有效装柜清单摘要（签放证据应使用它） */
  evidenceDigest: string;
};

export type SwapView = {
  shipment: string;
  id: string;
  status: SwapStatus;
  operator: string;
  requestedAt: number;
  verifiedAt: number | null;
  closedAt: number | null;
  rejectedAt: number | null;
  rejectSide: SwapSideCode | null;
  rejectReason: string | null;
  reversedAt: number | null;
  sides: SwapSideView[];
  /** 仍需完成封签与实物核对的柜位；空数组表示两侧均已核对 */
  pendingLoads: string[];
};

export type SwapMutation = { outcome: SwapOutcome; swap: SwapView };

export type SwapBrief = {
  id: string;
  status: SwapStatus;
  side: SwapSideCode | null;
  pendingLoads: string[];
};

export type CartonSwapBrief = SwapBrief & {
  role: SwapSideCode;
  counterpartCarton: string;
};

const SWAP_STATUSES: readonly SwapStatus[] = ['pending', 'verified', 'completed', 'rejected', 'canceled'];

function generateSwapId(): string {
  const suffix = randomBytes(4).toString('hex').toUpperCase();
  return `SW-${Date.now().toString(36).toUpperCase()}-${suffix}`.slice(0, 32);
}

function requireSwap(db: WarehouseDatabase, shipmentId: string, swapId: string): SwapRow {
  const row = db.one<SwapRow>(
    'SELECT * FROM swaps WHERE shipment = ? AND id = ?', shipmentId, swapId,
  );
  if (!row) {
    throw new WarehouseError('SWAP_UNKNOWN', '调换单尚未登记', { shipmentId, swapId }, 404);
  }
  return row;
}

export function pendingLoadIds(row: SwapRow): string[] {
  if (row.status !== 'pending') return [];
  const pending: string[] = [];
  if (row.checked_a === null) pending.push(row.load_a);
  if (row.checked_b === null) pending.push(row.load_b);
  return pending;
}

function swapContext(row: SwapRow): Record<string, unknown> {
  return {
    swapId: row.id,
    status: row.status,
    loadA: row.load_a,
    loadB: row.load_b,
    cartonA: row.carton_a,
    cartonB: row.carton_b,
    pendingLoads: pendingLoadIds(row),
  };
}

function requireCarton(
  db: WarehouseDatabase, shipmentId: string, cartonId: string,
): { id: string; grade: Grade; grams: number } {
  const carton = db.one<{ id: string; grade: Grade; grams: number }>(
    'SELECT id, grade, grams FROM cartons WHERE shipment = ? AND id = ?',
    shipmentId, cartonId,
  );
  if (!carton) {
    throw new WarehouseError('CARTON_UNKNOWN', '调换涉及的箱尚未入账', { shipmentId, cartonId }, 404);
  }
  return carton;
}

function assertStaged(load: ReturnType<typeof requireManifest>): void {
  if (load.canceled_at !== null) {
    throw new WarehouseError('LOAD_CANCELED', '已撤销的柜位不能办理调换', { loadId: load.packet });
  }
  if (load.released_at !== null) {
    throw new WarehouseError('ALREADY_RELEASED', '已签放的柜位不能办理调换', { loadId: load.packet });
  }
}

/** 按当前槽位重算一份对调后的装柜清单摘要（复用 CQP1 规范化编码与整包摘要）。 */
function correctedDigest(db: WarehouseDatabase, shipmentId: string, loadId: string): string {
  const info = db.one<{ container: string; seal: string; issued_at: number; device: string }>(`
    SELECT l.container, l.seal, p.issued_at, p.device
    FROM loads l JOIN packets p ON p.shipment = l.shipment AND p.id = l.packet
    WHERE l.shipment = ? AND l.packet = ?
  `, shipmentId, loadId);
  if (!info) throw new WarehouseError('LOAD_UNKNOWN', '装柜交接尚未入账', { shipmentId, loadId }, 404);
  const slots = db.all<{ position: number; carton: string; grams: number }>(
    'SELECT position, carton, grams FROM slots WHERE shipment = ? AND load = ? ORDER BY position',
    shipmentId, loadId,
  );
  const packet: LoadPacket = {
    kind: 'load',
    shipmentId,
    packetId: loadId,
    deviceId: info.device,
    issuedAt: info.issued_at,
    containerId: info.container,
    seal: info.seal,
    grams: slots.reduce((sum, slot) => sum + slot.grams, 0),
    slots: slots.map(slot => ({ position: slot.position, cartonId: slot.carton, grams: slot.grams })),
  };
  return encodePacket(packet).subarray(-32).toString('hex');
}

/**
 * 在单个事务内把两个箱在两柜之间整体对调：
 * 先解除 carton_claims 对 slots 父键的外键引用，再改写两条槽位行，最后重建占用并复核总重。
 * 两个柜位要么同时改完，要么随事务回滚，不存在一边先改的中间态。
 */
function applyExchange(db: WarehouseDatabase, row: SwapRow): void {
  const cartonA = requireCarton(db, row.shipment, row.carton_a);
  const cartonB = requireCarton(db, row.shipment, row.carton_b);
  db.sql.prepare('DELETE FROM carton_claims WHERE shipment = ? AND carton IN (?, ?)')
    .run(row.shipment, row.carton_a, row.carton_b);
  db.sql.prepare(`
    UPDATE slots SET carton = ?, grams = ?
    WHERE shipment = ? AND load = ? AND position = ?
  `).run(row.carton_b, cartonB.grams, row.shipment, row.load_a, row.position_a);
  db.sql.prepare(`
    UPDATE slots SET carton = ?, grams = ?
    WHERE shipment = ? AND load = ? AND position = ?
  `).run(row.carton_a, cartonA.grams, row.shipment, row.load_b, row.position_b);
  db.sql.prepare('INSERT INTO carton_claims (shipment, carton, load) VALUES (?, ?, ?)')
    .run(row.shipment, row.carton_a, row.load_b);
  db.sql.prepare('INSERT INTO carton_claims (shipment, carton, load) VALUES (?, ?, ?)')
    .run(row.shipment, row.carton_b, row.load_a);
  for (const loadId of [row.load_a, row.load_b]) {
    db.sql.prepare(`
      UPDATE loads SET grams = (
        SELECT coalesce(sum(grams), 0) FROM slots WHERE shipment = ? AND load = ?
      ) WHERE shipment = ? AND packet = ?
    `).run(row.shipment, loadId, row.shipment, loadId);
  }
}

/** 拒绝/撤销时按调换单登记的排位把两个箱整体归位，恢复旧占用。 */
function reverseExchange(db: WarehouseDatabase, row: SwapRow): void {
  const cartonA = requireCarton(db, row.shipment, row.carton_a);
  const cartonB = requireCarton(db, row.shipment, row.carton_b);
  db.sql.prepare('DELETE FROM carton_claims WHERE shipment = ? AND carton IN (?, ?)')
    .run(row.shipment, row.carton_a, row.carton_b);
  db.sql.prepare(`
    UPDATE slots SET carton = ?, grams = ?
    WHERE shipment = ? AND load = ? AND position = ?
  `).run(row.carton_a, cartonA.grams, row.shipment, row.load_a, row.position_a);
  db.sql.prepare(`
    UPDATE slots SET carton = ?, grams = ?
    WHERE shipment = ? AND load = ? AND position = ?
  `).run(row.carton_b, cartonB.grams, row.shipment, row.load_b, row.position_b);
  db.sql.prepare('INSERT INTO carton_claims (shipment, carton, load) VALUES (?, ?, ?)')
    .run(row.shipment, row.carton_a, row.load_a);
  db.sql.prepare('INSERT INTO carton_claims (shipment, carton, load) VALUES (?, ?, ?)')
    .run(row.shipment, row.carton_b, row.load_b);
  for (const loadId of [row.load_a, row.load_b]) {
    db.sql.prepare(`
      UPDATE loads SET grams = (
        SELECT coalesce(sum(grams), 0) FROM slots WHERE shipment = ? AND load = ?
      ) WHERE shipment = ? AND packet = ?
    `).run(row.shipment, loadId, row.shipment, loadId);
  }
}

function swapSideView(db: WarehouseDatabase, row: SwapRow, side: SwapSideCode): SwapSideView {
  const loadId = side === 'A' ? row.load_a : row.load_b;
  const cartonId = side === 'A' ? row.carton_a : row.carton_b;
  const incoming = side === 'A' ? row.carton_b : row.carton_a;
  const position = side === 'A' ? row.position_a : row.position_b;
  const load = db.one<{ container: string; seal: string }>(
    'SELECT container, seal FROM loads WHERE shipment = ? AND packet = ?', row.shipment, loadId,
  );
  if (!load) throw new WarehouseError('LOAD_UNKNOWN', '装柜交接尚未入账', { loadId }, 404);
  const slot = db.one<{ carton: string; grams: number }>(
    'SELECT carton, grams FROM slots WHERE shipment = ? AND load = ? AND position = ?',
    row.shipment, loadId, position,
  );
  const evidenceJson = side === 'A' ? row.check_a_evidence : row.check_b_evidence;
  let observed: ObservedSlot[] | null = null;
  if (evidenceJson !== null) {
    try {
      const parsed = JSON.parse(evidenceJson) as ObservedSlot[];
      observed = parsed.map(item => ({
        position: item.position, cartonId: item.cartonId, grams: item.grams,
      }));
    } catch {
      throw new WarehouseError('SWAP_EVIDENCE_STORAGE', '封签核对证据无法读回', { swapId: row.id, side }, 500);
    }
  }
  return {
    side,
    load: loadId,
    container: load.container,
    seal: load.seal,
    carton: cartonId,
    incomingCarton: incoming,
    position,
    currentCarton: slot?.carton ?? '',
    currentGrams: slot?.grams ?? 0,
    sealChecked: (side === 'A' ? row.checked_a : row.checked_b) !== null,
    checkedAt: side === 'A' ? row.checked_a : row.checked_b,
    operator: side === 'A' ? row.check_a_operator : row.check_b_operator,
    submittedDigest: side === 'A' ? row.check_a_digest : row.check_b_digest,
    observed,
    evidenceDigest: (side === 'A' ? row.digest_a : row.digest_b) ?? '',
  };
}

export function swapView(db: WarehouseDatabase, row: SwapRow): SwapView {
  return {
    shipment: row.shipment,
    id: row.id,
    status: row.status,
    operator: row.operator,
    requestedAt: row.requested_at,
    verifiedAt: row.verified_at,
    closedAt: row.closed_at,
    rejectedAt: row.rejected_at,
    rejectSide: row.reject_side,
    rejectReason: row.reject_reason,
    reversedAt: row.reversed_at,
    sides: [swapSideView(db, row, 'A'), swapSideView(db, row, 'B')],
    pendingLoads: pendingLoadIds(row),
  };
}

function sameOrderedTuple(
  row: SwapRow,
  request: { loadA: string; cartonA: string; loadB: string; cartonB: string },
): boolean {
  return row.load_a === request.loadA && row.carton_a === request.cartonA
    && row.load_b === request.loadB && row.carton_b === request.cartonB;
}

function sameCartonPair(row: SwapRow, cartonA: string, cartonB: string): boolean {
  const pair = new Set([row.carton_a, row.carton_b]);
  return pair.has(cartonA) && pair.has(cartonB) && pair.size === 2 && cartonA !== cartonB;
}

function readObserved(value: unknown): ObservedSlot[] | undefined {
  if (value === undefined || value === null) return undefined;
  const rows = array(value, 'observed', 1, MAX_FRAMES - 1);
  return rows.map((entry) => {
    const item = object(entry, 'observedSlot');
    return {
      position: quantity(item.position, 'position', 1, MAX_FRAMES - 1),
      cartonId: identifier(item.cartonId ?? item.carton, 'cartonId'),
      grams: quantity(item.grams, 'grams', 1, MAX_CARTON_GRAMS),
    };
  });
}

function slotsEqual(observed: ObservedSlot[], current: ObservedSlot[]): boolean {
  if (observed.length !== current.length) return false;
  return observed.every((item, index) => {
    const actual = current[index];
    return actual !== undefined
      && item.position === actual.position
      && item.cartonId === actual.cartonId
      && item.grams === actual.grams;
  });
}

function resolveSide(body: Record<string, unknown>, row: SwapRow): SwapSideCode {
  const sideValue = body.side ?? body.sideId;
  if (sideValue === 'A' || sideValue === 'B') {
    const loadValue = body.load ?? body.loadId;
    if (loadValue !== undefined && loadValue !== null) {
      const loadId = identifier(loadValue, 'load');
      const expected = sideValue === 'A' ? row.load_a : row.load_b;
      if (loadId !== expected) {
        throw new WarehouseError('SWAP_SIDE_MISMATCH', '指定的柜位与调换单侧别不一致', {
          swapId: row.id, side: sideValue, loadId, expectedLoad: expected,
        }, 422);
      }
    }
    return sideValue;
  }
  const loadValue = body.load ?? body.loadId;
  if (typeof loadValue === 'string') {
    const loadId = identifier(loadValue, 'load');
    if (loadId === row.load_a) return 'A';
    if (loadId === row.load_b) return 'B';
    throw new WarehouseError('SWAP_SIDE_UNKNOWN', '核对柜位不属于该调换单', {
      swapId: row.id, loadId, loadA: row.load_a, loadB: row.load_b,
    }, 422);
  }
  throw new WireError('FIELD', '须以 side=A/B 或该调换单中的 load 指定核对柜位', { field: 'side' });
}

type CheckEvidence = {
  at: number;
  operator: string;
  seal: string;
  digest: string | null;
  observed: ObservedSlot[] | undefined;
};

function checkMatches(row: SwapRow, side: SwapSideCode, check: CheckEvidence): boolean {
  const checkedAt = side === 'A' ? row.checked_a : row.checked_b;
  const operator = side === 'A' ? row.check_a_operator : row.check_b_operator;
  const seal = side === 'A' ? row.check_a_seal : row.check_b_seal;
  const digest = side === 'A' ? row.check_a_digest : row.check_b_digest;
  const evidenceJson = side === 'A' ? row.check_a_evidence : row.check_b_evidence;
  if (checkedAt !== check.at || operator !== check.operator || seal !== check.seal || digest !== check.digest) {
    return false;
  }
  if (check.observed === undefined) return evidenceJson === null;
  if (evidenceJson === null) return false;
  try {
    const stored = JSON.parse(evidenceJson) as ObservedSlot[];
    return slotsEqual(check.observed, stored);
  } catch {
    return false;
  }
}

/** 登记一次两柜错箱调换。整个调换（含两侧槽位与占用）在一个事务内原子生效。 */
export function createSwap(db: WarehouseDatabase, shipmentId: string, input: unknown): SwapMutation {
  const body = object(input, 'swap');
  const requestedAt = quantity(body.at ?? body.requestedAt, 'at', 1, MAX_EPOCH);
  const operator = identifier(body.operator, 'operator');
  const loadA = identifier(body.loadA ?? body.load_a, 'loadA');
  const cartonA = identifier(body.cartonA ?? body.carton_a, 'cartonA');
  const loadB = identifier(body.loadB ?? body.load_b, 'loadB');
  const cartonB = identifier(body.cartonB ?? body.carton_b, 'cartonB');
  let clientId: string | null = null;
  if (body.id !== undefined && body.id !== null) clientId = identifier(body.id, 'id');
  else if (body.swapId !== undefined && body.swapId !== null) clientId = identifier(body.swapId, 'swapId');
  if (loadA === loadB) {
    throw new WarehouseError('SWAP_SAME_LOAD', '调换须针对两个不同的未签放柜位', { loadA }, 422);
  }
  if (cartonA === cartonB) {
    throw new WarehouseError('SWAP_SAME_CARTON', '调换须指定两个不同的实物箱', { cartonA }, 422);
  }

  return db.transaction(() => {
    const shipment = requireShipment(db, shipmentId);

    // 同单号重投优先幂等返回原单（即使两柜随后已签放或窗口已关闭），内容不同才冲突。
    if (clientId) {
      const existing = db.one<SwapRow>(
        'SELECT * FROM swaps WHERE shipment = ? AND id = ?', shipmentId, clientId,
      );
      if (existing) {
        if (sameOrderedTuple(existing, { loadA, cartonA, loadB, cartonB })) {
          return { outcome: 'duplicate', swap: swapView(db, existing) };
        }
        throw new WarehouseError('SWAP_ID_CONFLICT', '调换单号已绑定不同的调换内容', { swapId: clientId });
      }
    }

    checkWindow(shipment, requestedAt);
    const manifestA = requireManifest(db, shipmentId, loadA);
    const manifestB = requireManifest(db, shipmentId, loadB);
    assertStaged(manifestA);
    assertStaged(manifestB);
    requireCarton(db, shipmentId, cartonA);
    requireCarton(db, shipmentId, cartonB);

    // 同一柜位在同一交接窗口内至多有一张办理中的调换单，避免两张单交叉改写槽位。
    const busyLoad = db.one<SwapRow>(`
      SELECT * FROM swaps
      WHERE shipment = ? AND status IN ('pending', 'verified')
        AND (load_a IN (?, ?) OR load_b IN (?, ?))
      ORDER BY requested_at DESC, rowid DESC LIMIT 1
    `, shipmentId, loadA, loadB, loadA, loadB);
    if (busyLoad) {
      throw new WarehouseError(
        'SWAP_IN_PROGRESS',
        '柜位已有办理中的调换，请先完成两侧封签核对或拒绝该调换',
        swapContext(busyLoad),
      );
    }

    // 重复交换请求、或涉及同一箱的其他请求：先把已登记进度交给操作方。
    const related = db.all<SwapRow>(`
      SELECT * FROM swaps
      WHERE shipment = ? AND (carton_a IN (?, ?) OR carton_b IN (?, ?))
      ORDER BY requested_at DESC, rowid DESC
    `, shipmentId, cartonA, cartonB, cartonA, cartonB);
    for (const candidate of related) {
      if (candidate.status === 'pending' || candidate.status === 'verified') {
        throw new WarehouseError(
          'SWAP_IN_PROGRESS',
          '涉及同一箱的调换已登记且尚未完成两侧封签核对，请按原调换单查看进度与待核对柜位',
          swapContext(candidate),
        );
      }
      if (candidate.status === 'completed' && sameCartonPair(candidate, cartonA, cartonB)) {
        throw new WarehouseError(
          'SWAP_ALREADY_COMPLETED',
          '这两个箱的调换已经处理完成，不能重复登记；如需再次调整请发起新的调换',
          swapContext(candidate),
        );
      }
    }

    // 请求声明的柜位必须与当前台账占用一致（旧包重传不会改变这里，调换回滚也会归位）。
    const claimA = db.one<{ load: string }>(
      'SELECT load FROM carton_claims WHERE shipment = ? AND carton = ?', shipmentId, cartonA,
    );
    if (!claimA || claimA.load !== loadA) {
      throw new WarehouseError('SWAP_CARTON_LOAD', '请求声明的 A 柜箱位与当前台账占用不符', {
        cartonId: cartonA, declaredLoad: loadA, activeLoad: claimA?.load ?? null,
      });
    }
    const claimB = db.one<{ load: string }>(
      'SELECT load FROM carton_claims WHERE shipment = ? AND carton = ?', shipmentId, cartonB,
    );
    if (!claimB || claimB.load !== loadB) {
      throw new WarehouseError('SWAP_CARTON_LOAD', '请求声明的 B 柜箱位与当前台账占用不符', {
        cartonId: cartonB, declaredLoad: loadB, activeLoad: claimB?.load ?? null,
      });
    }
    const slotA = db.one<{ position: number; grams: number }>(
      'SELECT position, grams FROM slots WHERE shipment = ? AND load = ? AND carton = ?',
      shipmentId, loadA, cartonA,
    );
    const slotB = db.one<{ position: number; grams: number }>(
      'SELECT position, grams FROM slots WHERE shipment = ? AND load = ? AND carton = ?',
      shipmentId, loadB, cartonB,
    );
    if (!slotA || !slotB) {
      throw new WarehouseError('SWAP_SLOT_MISSING', '调换箱在声明柜位中没有连续槽位记录', {
        loadA, loadB, cartonA, cartonB,
      }, 500);
    }
    const cartonAInfo = requireCarton(db, shipmentId, cartonA);
    const cartonBInfo = requireCarton(db, shipmentId, cartonB);
    if (slotA.grams !== cartonAInfo.grams || slotB.grams !== cartonBInfo.grams) {
      throw new WarehouseError('SWAP_WEIGHT', '槽位重量与装箱记录不符，不能办理调换', {
        cartonA, slotGramsA: slotA.grams, cartonGramsA: cartonAInfo.grams,
        cartonB, slotGramsB: slotB.grams, cartonGramsB: cartonBInfo.grams,
      }, 422);
    }

    const id = clientId ?? generateSwapId();
    db.sql.prepare(`
      INSERT INTO swaps (
        shipment, id, load_a, load_b, carton_a, carton_b, position_a, position_b,
        operator, requested_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(
      shipmentId, id, loadA, loadB, cartonA, cartonB, slotA.position, slotB.position,
      operator, requestedAt,
    );
    const row = requireSwap(db, shipmentId, id);
    applyExchange(db, row);
    const digestA = correctedDigest(db, shipmentId, loadA);
    const digestB = correctedDigest(db, shipmentId, loadB);
    db.sql.prepare('UPDATE swaps SET digest_a = ?, digest_b = ? WHERE shipment = ? AND id = ?')
      .run(digestA, digestB, shipmentId, id);

    const saved = requireSwap(db, shipmentId, id);
    return { outcome: 'created', swap: swapView(db, saved) };
  });
}

/**
 * 登记某一柜的封签与对调后实物核对结果。
 * 封签须与旧交接包登记一致；若提交现场箱序，须与对调后台账逐位一致。
 * 两侧都核对通过的同一事务内把调换单置为 verified，此后两柜才允许签放。
 */
export function verifySwapSide(db: WarehouseDatabase, shipmentId: string, swapId: string, input: unknown): SwapMutation {
  const body = object(input, 'swapCheck');
  const at = quantity(body.at ?? body.checkedAt, 'at', 1, MAX_EPOCH);
  const operator = identifier(body.operator, 'operator');
  const seal = identifier(body.seal, 'seal');
  const digest = body.digest === undefined || body.digest === null
    ? null : digestHex(body.digest, 'digest');
  const observed = readObserved(body.observed ?? body.slots);
  const check: CheckEvidence = { at, operator, seal, digest, observed };

  return db.transaction(() => {
    const shipment = requireShipment(db, shipmentId);
    checkWindow(shipment, at);
    const row = requireSwap(db, shipmentId, swapId);
    const side = resolveSide(body, row);

    if (row.status === 'rejected' || row.status === 'canceled') {
      throw new WarehouseError('SWAP_TERMINAL', '调换单已拒绝或撤销，不能再登记封签核对', swapContext(row));
    }
    if (row.status === 'completed') {
      throw new WarehouseError('SWAP_COMPLETED', '调换单已随两柜签放完成', swapContext(row));
    }

    const alreadyCheckedAt = side === 'A' ? row.checked_a : row.checked_b;
    if (alreadyCheckedAt !== null) {
      if (checkMatches(row, side, check)) {
        return { outcome: 'duplicate', swap: swapView(db, row) };
      }
      throw new WarehouseError(
        'SWAP_CHECK_CONFLICT',
        '同一柜位的封签核对已有不同的时间、经办人或实物证据',
        { ...swapContext(row), side },
      );
    }
    if (row.status !== 'pending') {
      throw new WarehouseError('SWAP_STATE', '调换单当前状态不允许封签核对', swapContext(row), 409);
    }
    if (at < row.requested_at) {
      throw new WarehouseError('SWAP_TIME', '封签核对时间早于调换登记时间', {
        swapId, side, at, requestedAt: row.requested_at,
      }, 422);
    }

    const loadId = side === 'A' ? row.load_a : row.load_b;
    const load = requireManifest(db, shipmentId, loadId);
    if (seal !== load.seal || (digest !== null && digest !== load.digest)) {
      throw new WarehouseError(
        'LOAD_EVIDENCE',
        '封签或旧交接包摘要与在库登记不符，封签核对不能通过',
        { swapId, side, loadId },
      );
    }
    if (observed) {
      const current = db.all<ObservedSlot>(
        'SELECT position, carton AS cartonId, grams FROM slots WHERE shipment = ? AND load = ? ORDER BY position',
        shipmentId, loadId,
      );
      if (!slotsEqual(observed, current)) {
        const firstMismatch = observed.findIndex((item, index) => {
          const actual = current[index];
          return actual === undefined || item.position !== actual.position
            || item.cartonId !== actual.cartonId || item.grams !== actual.grams;
        });
        throw new WarehouseError(
          'SWAP_PHYSICAL_MISMATCH',
          '现场看到的对调后箱序、箱号或重量与台账不一致，封签核对不能通过',
          {
            swapId, side, loadId, mismatchIndex: firstMismatch + 1,
            expectedCarton: current[firstMismatch]?.cartonId ?? null,
            observedCarton: observed[firstMismatch]?.cartonId ?? null,
          },
          422,
        );
      }
    }

    const evidenceJson = observed === undefined ? null : JSON.stringify(observed);
    if (side === 'A') {
      db.sql.prepare(`
        UPDATE swaps SET checked_a = ?, check_a_operator = ?, check_a_seal = ?,
          check_a_digest = ?, check_a_evidence = ?
        WHERE shipment = ? AND id = ?
      `).run(at, operator, seal, digest, evidenceJson, shipmentId, swapId);
    } else {
      db.sql.prepare(`
        UPDATE swaps SET checked_b = ?, check_b_operator = ?, check_b_seal = ?,
          check_b_digest = ?, check_b_evidence = ?
        WHERE shipment = ? AND id = ?
      `).run(at, operator, seal, digest, evidenceJson, shipmentId, swapId);
    }

    const afterCheck = requireSwap(db, shipmentId, swapId);
    let outcome: SwapOutcome = 'checked';
    if (afterCheck.checked_a !== null && afterCheck.checked_b !== null) {
      db.sql.prepare("UPDATE swaps SET status = 'verified', verified_at = ? WHERE shipment = ? AND id = ?")
        .run(at, shipmentId, swapId);
      outcome = 'completed';
    }
    const saved = requireSwap(db, shipmentId, swapId);
    return { outcome, swap: swapView(db, saved) };
  });
}

/** 拒绝或撤销调换：原子回滚两侧占用，调换单留痕为终态。 */
export function terminateSwap(
  db: WarehouseDatabase,
  shipmentId: string,
  swapId: string,
  input: unknown,
  decision: 'rejected' | 'canceled',
): SwapMutation {
  const body = object(input ?? {}, 'swapDecision');
  const at = quantity(body.at, 'at', 1, MAX_EPOCH);
  const operator = identifier(body.operator, 'operator');
  let reason: string | null = null;
  if (body.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== 'string' || body.reason.length > 200) {
      throw new WireError('FIELD', '拒绝原因须为不超过 200 字的字符串', { field: 'reason' });
    }
    reason = body.reason;
  }

  return db.transaction(() => {
    const shipment = requireShipment(db, shipmentId);
    checkWindow(shipment, at);
    const row = requireSwap(db, shipmentId, swapId);
    const side = body.side === undefined && body.load === undefined
      ? null : resolveSide(body, row);

    if (row.status === decision && row.rejected_at === at) {
      return { outcome: 'duplicate', swap: swapView(db, row) };
    }
    if (row.status === 'rejected' || row.status === 'canceled') {
      throw new WarehouseError('SWAP_TERMINAL', '调换单已处于拒绝或撤销终态', swapContext(row));
    }
    if (row.status === 'completed') {
      throw new WarehouseError('SWAP_COMPLETED', '调换单已随两柜签放完成，不能拒绝或撤销', swapContext(row));
    }
    if (row.status === 'verified') {
      throw new WarehouseError(
        'SWAP_ALREADY_VERIFIED',
        '两侧封签与实物均已核对一致，不能再拒绝；如需更正请在签放前发起新的调换',
        swapContext(row),
      );
    }

    reverseExchange(db, row);
    db.sql.prepare(`
      UPDATE swaps
      SET status = ?, rejected_at = ?, reject_side = ?, reject_reason = ?, reversed_at = ?
      WHERE shipment = ? AND id = ?
    `).run(decision, at, side ?? null, reason, at, shipmentId, swapId);
    const saved = requireSwap(db, shipmentId, swapId);
    return { outcome: decision, swap: swapView(db, saved) };
  });
}

export function rejectSwap(db: WarehouseDatabase, shipmentId: string, swapId: string, input: unknown): SwapMutation {
  return terminateSwap(db, shipmentId, swapId, input, 'rejected');
}

export function cancelSwap(db: WarehouseDatabase, shipmentId: string, swapId: string, input: unknown): SwapMutation {
  return terminateSwap(db, shipmentId, swapId, input, 'canceled');
}

export function getSwap(db: WarehouseDatabase, shipmentId: string, swapId: string): SwapView {
  return db.transaction(() => swapView(db, requireSwap(db, shipmentId, swapId)), true);
}

export function listSwaps(
  db: WarehouseDatabase,
  shipmentId: string,
  params: URLSearchParams,
): { items: SwapView[]; next: string | null } {
  const status = params.get('status');
  if (status !== null && !SWAP_STATUSES.includes(status as SwapStatus)) {
    throw new WarehouseError('SWAP_STATUS', '调换状态筛选须为 pending、verified、completed、rejected 或 canceled', { status }, 422);
  }
  const carton = params.get('carton');
  if (carton !== null) identifier(carton, 'carton');
  const load = params.get('load');
  if (load !== null) identifier(load, 'load');
  const limitText = params.get('limit');
  if (limitText !== null && !/^[1-9][0-9]{0,2}$/.test(limitText)) {
    throw new WarehouseError('PAGE_LIMIT', '每页条数须使用 1 至 100 的十进制整数', {}, 422);
  }
  const pageSize = limitText === null ? 25 : quantity(Number(limitText), 'limit', 1, 100);
  const after = params.has('after') ? identifier(params.get('after') ?? '', 'after') : '';

  return db.transaction(() => {
    requireShipment(db, shipmentId);
    const where: string[] = ['shipment = ?'];
    const values: (string | number)[] = [shipmentId];
    if (status) {
      where.push('status = ?');
      values.push(status);
    }
    if (carton) {
      where.push('(carton_a = ? OR carton_b = ?)');
      values.push(carton, carton);
    }
    if (load) {
      where.push('(load_a = ? OR load_b = ?)');
      values.push(load, load);
    }
    if (after) {
      where.push('id > ?');
      values.push(after);
    }
    const rows = db.all<SwapRow>(
      `SELECT * FROM swaps WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`,
      ...values, pageSize + 1,
    );
    const more = rows.length > pageSize;
    const page = rows.slice(0, pageSize);
    return {
      items: page.map(row => swapView(db, row)),
      next: more ? page[page.length - 1]?.id ?? null : null,
    };
  }, true);
}

/** 找某柜位最近一张涉及它的调换单（签放/撤柜闸门使用）。 */
export function findSwapForLoad(db: WarehouseDatabase, shipmentId: string, loadId: string): SwapRow | undefined {
  return db.one<SwapRow>(`
    SELECT * FROM swaps
    WHERE shipment = ? AND (load_a = ? OR load_b = ?)
    ORDER BY requested_at DESC, rowid DESC
    LIMIT 1
  `, shipmentId, loadId, loadId);
}

/** 柜位在签放时应比对的清单摘要：调换生效后（含待核对阶段的已落账对调）使用修订摘要；
 *  拒绝/撤销已回滚或无调换时使用旧包摘要。待核对阶段另有签放闸门拦截。 */
export function effectiveLoadDigest(
  swap: SwapRow | undefined,
  loadId: string,
  packetDigest: string,
): string {
  if (swap && (swap.status === 'pending' || swap.status === 'verified' || swap.status === 'completed')) {
    const revised = loadId === swap.load_a ? swap.digest_a : swap.digest_b;
    if (revised) return revised;
  }
  return packetDigest;
}

/** 签放闸门：存在尚未完成两侧封签核对的调换时，任何一柜都不能签放。 */
export function assertLoadReleaseable(db: WarehouseDatabase, shipmentId: string, loadId: string): SwapRow | undefined {
  const row = findSwapForLoad(db, shipmentId, loadId);
  if (row && row.status === 'pending') {
    throw new WarehouseError(
      'SWAP_SEAL_PENDING',
      '对调尚未完成两侧实物与封签核对，任一柜位都不能先行签放',
      swapContext(row),
    );
  }
  return row;
}

/** 撤柜闸门：调换办理中的柜位须先走核对完成或拒绝回滚。 */
export function assertLoadNotInActiveSwap(db: WarehouseDatabase, shipmentId: string, loadId: string): void {
  const row = findSwapForLoad(db, shipmentId, loadId);
  if (row && (row.status === 'pending' || row.status === 'verified')) {
    throw new WarehouseError(
      'SWAP_ACTIVE',
      '柜位正在办理两柜调换，请完成两侧封签核对或拒绝调换后再撤销装柜',
      swapContext(row),
    );
  }
}

/** 某柜签放后，若另一柜也已签放，调换单收口为 completed。 */
export function noteReleaseForSwap(db: WarehouseDatabase, shipmentId: string, loadId: string, at: number): void {
  const row = findSwapForLoad(db, shipmentId, loadId);
  if (!row || row.status !== 'verified') return;
  const otherLoad = loadId === row.load_a ? row.load_b : row.load_a;
  const otherReleased = db.one<{ ok: number }>(
    'SELECT 1 AS ok FROM releases WHERE shipment = ? AND load = ?', shipmentId, otherLoad,
  );
  if (otherReleased) {
    db.sql.prepare("UPDATE swaps SET status = 'completed', closed_at = ? WHERE shipment = ? AND id = ?")
      .run(at, shipmentId, row.id);
  }
}

export function swapBriefForLoad(db: WarehouseDatabase, shipmentId: string, loadId: string): SwapBrief | null {
  const row = findSwapForLoad(db, shipmentId, loadId);
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    side: loadId === row.load_a ? 'A' : loadId === row.load_b ? 'B' : null,
    pendingLoads: pendingLoadIds(row),
  };
}

export function cartonSwapBrief(db: WarehouseDatabase, shipmentId: string, cartonId: string): CartonSwapBrief | null {
  const row = db.one<SwapRow>(`
    SELECT * FROM swaps
    WHERE shipment = ? AND (carton_a = ? OR carton_b = ?)
    ORDER BY requested_at DESC, rowid DESC LIMIT 1
  `, shipmentId, cartonId, cartonId);
  if (!row) return null;
  const role: SwapSideCode = cartonId === row.carton_a ? 'A' : 'B';
  return {
    id: row.id,
    status: row.status,
    side: role,
    role,
    pendingLoads: pendingLoadIds(row),
    counterpartCarton: role === 'A' ? row.carton_b : row.carton_a,
  };
}

// 与代码库既有动词风格对齐的别名，方便按领域习惯调用。
export const requestSwap = createSwap;
export const registerSwap = createSwap;
export const checkSwapSeal = verifySwapSide;
export const confirmSwapSide = verifySwapSide;
export const refuseSwap = rejectSwap;
export const swapDetail = getSwap;
