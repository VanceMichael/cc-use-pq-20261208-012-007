import { WarehouseDatabase } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { encodePacket } from '../src/wire/packets.js';
import {
  swapLoadOne,
  swapLoadTwo,
  swapPacking,
  swapRegistration,
  swapSorting,
} from '../src/scenario/orchard.js';

/** 在给定台账上装配两柜错箱合成世界：批次、设备、分选、装箱与两张装柜包。 */
export function setupSwapWorld(db: WarehouseDatabase) {
  registerShipment(db, swapRegistration());
  const sort = ingest(db, encodePacket(swapSorting()));
  const pack = ingest(db, encodePacket(swapPacking()));
  const loadA = ingest(db, encodePacket(swapLoadOne()));
  const loadB = ingest(db, encodePacket(swapLoadTwo()));
  return { sort, pack, loadA, loadB };
}
