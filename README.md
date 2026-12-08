# 柑橘装柜交接台

用于离线核对仓库分选、装箱和装柜设备送来的二进制交接包。分选机登记可供应的筐，装箱机逐筐扣减果数与重量，装柜机按箱序占用货物。经办人核对封签、装柜包摘要和申报时间后签放，接收方可离线解码回执，逐箱核对来源。所有内置样本和规则都是合成示例。

## 运行

使用 Node.js 22.15 或本系列更新版本。按锁文件预装开发依赖后执行：

    npm test
    npm run build
    npm run demo
    npm run demo:swap
    npm start

服务只监听 127.0.0.1，默认端口 4176。可以设置 `PORT` 和独立的 `CITRUS_QUAY_DB` 文件路径。业务数据使用随 Node.js 提供的 SQLite。外部网络无需可用。

## 数据交接

- `POST /shipments` 接收 JSON 出口批次、设备角色和办理窗口。
- `POST /packets/inspect` 检查二进制格式。 `POST /packets` 核验并记账，两者接收 `application/octet-stream`。
- `GET /shipments/{shipment}` 查询库存与装柜状态。其下 `bins`、`cartons`、`packets` 和 `loads` 支持用 `after`、`limit` 分页。
- `POST /shipments/{shipment}/loads/{load}/cancel` 撤销未签放装柜。 `POST /shipments/{shipment}/loads/{load}/release` 签放，额外提交经办人编号。
- `GET /shipments/{shipment}/loads/{load}/receipt` 下载二进制回执。 `POST /receipts/verify` 解码和核验回执内容及内部一致性。
- `POST /shipments/{shipment}/swaps` 登记两个未签放柜位之间的错箱调换（JSON：`id?`、`at`、`operator`、`loadA`、`cartonA`、`loadB`、`cartonB`）。`GET /shipments/{shipment}/swaps` 分页列出调换单，支持 `after`、`limit`、`carton`、`load`、`status` 筛选；`GET /shipments/{shipment}/swaps/{swap}` 查看单内两侧进度。
- `POST /shipments/{shipment}/swaps/{swap}/verify` 登记某一柜的封签与对调后实物核对（`at`、`operator`、`side` 或 `load`、`seal`，可选旧包 `digest` 与逐位 `observed` 箱序）；`/check`、`/seal-check` 是同义别名。`POST /shipments/{shipment}/swaps/{swap}/reject`（别名 `/refuse`）或 `/cancel` 拒绝/撤销调换。

## 两柜错箱调换

两个尚未签放的柜位发现两个实物箱互相装错时，在同一办理窗口内用一张调换单完成纠正：

1. 登记调换时，台账在**单个事务**内把两个箱在两柜之间整体对调——改写两条槽位的箱号与重量、重建 `carton_claims` 占用、重算两柜总重，并生成各自对调后的 CQP1 规范化清单摘要（`sides[].evidenceDigest`，同时出现在 `GET /loads/{load}` 的 `evidence.digest`）。两柜要么同时生效，要么随事务回滚，不存在一边先改的中间态。
2. 封签仍以旧交接包登记的 `seal`（及可选旧包摘要）为准，柜号与封签号都不随换箱改变。班组逐柜提交核对：封签不符返回 `LOAD_EVIDENCE`；提交的现场箱序/箱号/重量与对调后台账逐位不一致返回 `SWAP_PHYSICAL_MISMATCH`，该侧不计核对。
3. 只要调换单仍为 `pending`（任一柜未完成封签与实物核对），对任一涉及柜调用签放都会返回 `SWAP_SEAL_PENDING`，错误明细带 `swapId` 与 `pendingLoads`（仍需核对的柜位）；`/loads/{load}`、`/cartons/{carton}` 与调换单查询都返回同一进度。两侧都核对通过后单据转为 `verified`，两柜方可分别签放；两柜回执均签发后单据收口为 `completed`。
4. 任一柜拒绝或撤销时，事务按调换单记录的排位把两箱**整体归位**（旧槽序、旧占用、旧总重恢复），单据留痕为 `rejected`/`canceled`；此后可按旧包证据签放，也可用新单号重新登记调换。
5. 同一调换单号的相同内容重放返回原单（含已完成/已拒绝终态）；同单号不同内容返回 `SWAP_ID_CONFLICT`。已在办理中的调换涉及相同箱或相同柜位时，新请求返回 `SWAP_IN_PROGRESS` 并附带原单状态与待核对柜；已完成的同箱对调重放返回 `SWAP_ALREADY_COMPLETED`。
6. 旧交接包（同包号同字节）重传仍是幂等 `duplicate`，不会重放记账；同包号不同字节为 `PACKET_ID_CONFLICT`；用新包号补传旧清单会被 `CONTAINER_CLAIMED` 或 `CARTON_CLAIMED`（明细给出当前占用柜）拒绝。调换只改槽位与占用，不改写已登记的旧包，因此旧包重传永远不能恢复旧占用。
7. 签放回执按对调后的箱序、重量与每箱装箱摘要签发，接收方可离线逐箱回查来源（`cartons` 详情含筐、果园、分选包摘要）；调换单与全部状态在 SQLite 文件中持久化，重开台账后进度与回执保持一致。

同包号已确认的同字节重投返回原接收结果。内容冲突、未报前序或无效状态用业务错误区分，失败事务不侦测为已入账。单份二进制输入最多 512 KiB，内层记录和记录数也各有预算。设备包标记为 CQP1，放行回执标记为 CQR1。校验和与摘要用于运输完整性检查；经办人及设备角色来自交接台的登记数据。
