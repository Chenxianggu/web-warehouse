import { businessTransaction, type AuditActor } from "@/server/audit";
import { getPrisma } from "@/server/db";
import { Prisma, type InboundRecord } from "@/generated/prisma/client";
import { shanghaiToday } from "@/features/customer-orders/schema";
import { purchaseFilterSchema, purchaseInputSchema, deliveryInputSchema, deliveryStatus, type PurchaseFilter, type PurchasePage } from "@/features/purchase-orders/schema";

const auditTransaction = businessTransaction("采购到货");

type Row = Prisma.PurchaseOrderGetPayload<{ include: { deliveries: true } }>;
type ReceiptOrder = Pick<Row, "itemCode" | "quantity" | "unitPrice" | "taxIncluded" | "warehouse">;
type ReceiptSource = "purchase_order" | "purchase_delivery";
type PostedReceipt = Pick<InboundRecord, "sourceId" | "packCount" | "originalPackCount" | "createdAt" | "warehouse">;

function serialize(row: Row, today = shanghaiToday()) {
  const due = row.deliveries.filter((d) => d.deliveryDate.toISOString().slice(0, 10) <= today);
  const deliverySum = due.reduce((sum, d) => sum.add(d.quantity), new Prisma.Decimal(0)).toNumber();
  const last = due.map((d) => d.deliveryDate.toISOString().slice(0, 10)).sort().at(-1);
  return { id: row.id, updatedAt: row.updatedAt.toISOString(), orderDate: row.orderDate.toISOString().slice(0, 10), supplier: row.supplier || "", itemCode: row.itemCode, category: row.category,
    quantity: Number(row.quantity), unitPrice: Number(row.unitPrice), amount: Number(row.amount), taxIncluded: row.taxIncluded, warehouse: row.warehouse,
    remittanceInCompany: row.remittanceInCompany || "", remittanceOutCompany: row.remittanceOutCompany || "", remittanceDate: row.remittanceDate?.toISOString().slice(0, 10) || "",
    deliveryInfo: row.deliveryInfo || "", arrivalDate: last && deliverySum >= Number(row.quantity) - .001 ? last : row.arrivalDate?.toISOString().slice(0, 10) || "",
    status: row.status === "finished" ? "finished" as const : "unfinished" as const, remark: row.remark || "", deliverySum,
    effectiveStatus: deliveryStatus(Number(row.quantity), deliverySum, row.status),
    deliveries: row.deliveries.map((d) => ({ id: d.id, deliveryDate: d.deliveryDate.toISOString().slice(0, 10), quantity: Number(d.quantity), synced: d.synced })),
  };
}
async function lockPurchases(tx: Prisma.TransactionClient) {
  // All purchase writers share this lock, including read-triggered arrivals.
  // Stock uses the same material lock as outbound FIFO deductions.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(73814, 1)::text`;
}
async function lockStock(tx: Prisma.TransactionClient, code: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(73812, hashtext(${code.trim().toLowerCase()}))::text`;
}
function receiptPackCount(quantity: Prisma.Decimal, packsPerTon?: number) {
  return Math.round(Number(quantity) * (packsPerTon || 40));
}
async function inbound(tx: Prisma.TransactionClient, row: ReceiptOrder, sourceType: ReceiptSource, sourceId: number, createdAt?: Date) {
  await lockStock(tx, row.itemCode);
  const material = await tx.material.findFirst({ where: { code: { equals: row.itemCode, mode: "insensitive" } } });
  const packs = receiptPackCount(row.quantity, material?.packsPerTon);
  if (packs <= 0) return;
  const name = material?.name || row.itemCode;
  if (!material) await tx.material.create({ data: { code: row.itemCode, name } });
  await tx.inboundRecord.create({ data: { code: row.itemCode, name, packCount: packs, originalPackCount: packs, inboundUnitPrice: row.unitPrice, taxIncluded: row.taxIncluded, warehouse: row.warehouse, sourceType, sourceId, ...(createdAt && { createdAt }) } });
}
async function lockPostedReceipts(tx: Prisma.TransactionClient, sourceType: ReceiptSource, sourceIds: number[], newCode?: string) {
  const where = { sourceType, sourceId: { in: sourceIds } };
  const linked = await tx.inboundRecord.findMany({ where, select: { code: true } });
  const codes = [...new Set([...linked.map(({ code }) => code), ...(newCode ? [newCode] : [])].map((code) => code.trim().toLowerCase()))].sort();
  for (const code of codes) await lockStock(tx, code);
  // Manual receipt deletion does not take an advisory stock lock.
  const receipts = await tx.$queryRaw<PostedReceipt[]>`
    SELECT source_id AS "sourceId", pack_count AS "packCount", original_pack_count AS "originalPackCount",
      created_at AS "createdAt", warehouse
    FROM inbound_records
    WHERE source_type = ${sourceType} AND source_id IN (${Prisma.join(sourceIds)})
    ORDER BY id FOR UPDATE
  `;
  return { where, receipts };
}
function receiptRollbackError(receipts: PostedReceipt[]) {
  for (const receipt of receipts) {
    if (receipt.originalPackCount === null) return "无法核对这笔历史入库的原始包数，请先核对出入库记录";
    if (!receipt.packCount.equals(receipt.originalPackCount)) return "这笔入库已有出库扣减，请先核对相关出库记录";
  }
  return null;
}
async function rollbackInbound(tx: Prisma.TransactionClient, sourceType: ReceiptSource, sourceId: number) {
  const { where, receipts } = await lockPostedReceipts(tx, sourceType, [sourceId]);
  const message = receiptRollbackError(receipts);
  if (message) return message;
  await tx.inboundRecord.deleteMany({ where });
  return null;
}
async function validateReceiptCorrection(
  tx: Prisma.TransactionClient,
  itemCode: string,
  sources: Pick<Row, "id" | "quantity">[],
  receipts: PostedReceipt[],
) {
  const message = receiptRollbackError(receipts);
  if (message) return message;

  const receiptIds = new Set(receipts.map((receipt) => receipt.sourceId));
  if (receiptIds.size !== receipts.length) return "发现重复的入库流水，请先核对出入库记录";
  const missing = sources.filter(({ id }) => !receiptIds.has(id));
  if (missing.length) {
    const material = await tx.material.findFirst({
      where: { code: { equals: itemCode, mode: "insensitive" } },
      select: { packsPerTon: true },
    });
    // Receipts that originally rounded to zero do not have an inbound row.
    if (missing.some(({ quantity }) => receiptPackCount(quantity, material?.packsPerTon) > 0)) {
      return "找不到对应的原入库流水，请先核对出入库记录";
    }
  }
  return null;
}
async function replaceInboundMaterial(tx: Prisma.TransactionClient, current: Row, next: ReceiptOrder) {
  const isBatched = current.deliveries.length > 0;
  const sources = isBatched ? current.deliveries.filter((delivery) => delivery.synced)
    : current.status === "finished" ? [current] : [];
  if (!sources.length) return null;

  const sourceType = isBatched ? "purchase_delivery" : "purchase_order";
  const { where, receipts } = await lockPostedReceipts(tx, sourceType, sources.map(({ id }) => id), next.itemCode);
  const message = await validateReceiptCorrection(tx, current.itemCode, sources, receipts);
  if (message) return message;

  const receiptBySource = new Map(receipts.map((receipt) => [receipt.sourceId, receipt]));
  await tx.inboundRecord.deleteMany({ where });
  for (const source of sources) {
    const receipt = receiptBySource.get(source.id);
    await inbound(tx, {
      ...next,
      quantity: isBatched ? source.quantity : next.quantity,
      warehouse: receipt?.warehouse ?? next.warehouse,
    }, sourceType, source.id, receipt?.createdAt);
  }
  return null;
}
async function syncDue(tx: Prisma.TransactionClient, today: string) {
  const rows = await tx.purchaseOrder.findMany({ where: { OR: [
    { deliveries: { some: { synced: false, deliveryDate: { lte: new Date(today) } } } },
    { status: "unfinished", arrivalDate: { lte: new Date(today) }, deliveries: { none: {} } },
  ] }, include: { deliveries: { orderBy: [{ deliveryDate: "asc" }, { id: "asc" }] } }, orderBy: { id: "asc" } });
  for (const code of [...new Set(rows.map((r) => r.itemCode.trim().toLowerCase()))].sort()) await lockStock(tx, code);
  for (const row of rows) {
    if (!row.deliveries.length) {
      await inbound(tx, row, "purchase_order", row.id);
      await tx.purchaseOrder.update({ where: { id: row.id }, data: { status: "finished" } });
    } else {
      for (const d of row.deliveries) if (!d.synced && d.deliveryDate.toISOString().slice(0, 10) <= today) {
        await inbound(tx, { ...row, quantity: d.quantity }, "purchase_delivery", d.id);
        await tx.purchaseOrderDelivery.update({ where: { id: d.id }, data: { synced: true } });
      }
      await updateDeliveryState(tx, row.id, today);
    }
  }
}
function deliveryState(deliveries: Row["deliveries"], quantity: Prisma.Decimal, today: string) {
  const due = deliveries.filter((d) => d.deliveryDate.toISOString().slice(0, 10) <= today);
  const sum = due.reduce((total, d) => total.add(d.quantity), new Prisma.Decimal(0));
  const full = due.length > 0 && sum.gte(quantity.sub(.001));
  const last = due.map((d) => d.deliveryDate).sort((a, b) => b.getTime() - a.getTime())[0];
  return { status: full ? "finished" : "unfinished", arrivalDate: full ? last : null };
}
async function updateDeliveryState(tx: Prisma.TransactionClient, id: number, today: string) {
  const row = await tx.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { deliveries: true } });
  await tx.purchaseOrder.update({ where: { id }, data: deliveryState(row.deliveries, row.quantity, today) });
}
export async function readPurchaseOrders(input: PurchaseFilter, all = false): Promise<PurchasePage> {
  const filter = purchaseFilterSchema.parse(input); const today = shanghaiToday(); const db = getPrisma();
  await db.$transaction(async (tx) => { await lockPurchases(tx); await syncDue(tx, today); }, { timeout: 30000 });
  const clauses: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (filter.date) clauses.push(Prisma.sql`po.order_date = ${new Date(filter.date)}::date`);
  if (filter.arrivalDate) clauses.push(Prisma.sql`po.arrival_date = ${new Date(filter.arrivalDate)}::date`);
  if (filter.supplier) clauses.push(Prisma.sql`position(lower(${filter.supplier}) in lower(coalesce(po.supplier, ''))) > 0`);
  if (filter.itemCode) clauses.push(Prisma.sql`position(lower(${filter.itemCode}) in lower(po.item_code)) > 0`);
  if (filter.category) clauses.push(Prisma.sql`po.category = ${filter.category}`);
  if (filter.status) clauses.push(Prisma.sql`(CASE WHEN coalesce(dt.total, 0) > 0 THEN CASE WHEN dt.total >= po.quantity THEN 'finished' ELSE 'unfinished' END ELSE po.status END) = ${filter.status}`);
  const from = Prisma.sql`FROM purchase_orders po LEFT JOIN (SELECT order_id, SUM(quantity) AS total FROM purchase_order_deliveries WHERE delivery_date <= ${new Date(today)}::date GROUP BY order_id) dt ON dt.order_id = po.id WHERE ${Prisma.join(clauses, " AND ")}`;
  return db.$transaction(async (tx) => {
    const [count] = await tx.$queryRaw<{ total: bigint }[]>`SELECT count(*) AS total ${from}`;
    const total = Number(count.total); const page = Math.min(filter.page, Math.max(1, Math.ceil(total / filter.pageSize)));
    const ids = await tx.$queryRaw<{ id: number }[]>`SELECT po.id ${from} ORDER BY po.order_date DESC, po.id DESC ${all ? Prisma.empty : Prisma.sql`LIMIT ${filter.pageSize} OFFSET ${(page - 1) * filter.pageSize}`}`;
    const rows = await tx.purchaseOrder.findMany({ where: { id: { in: ids.map((r) => r.id) } }, orderBy: [{ orderDate: "desc" }, { id: "desc" }], include: { deliveries: { orderBy: [{ deliveryDate: "asc" }, { id: "asc" }] } } });
    return { data: rows.map((r) => serialize(r, today)), total, page, pageSize: filter.pageSize };
  }, { isolationLevel: "RepeatableRead" });
}
export async function persistPurchaseOrder(input: unknown, actor?: AuditActor) {
  const parsed = purchaseInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, message: parsed.error.issues[0]?.message || "请检查订货内容" };
  const { id, updatedAt, ...fields } = parsed.data;
  return auditTransaction(actor, async (tx) => {
    await lockPurchases(tx);
    const current = id ? await tx.purchaseOrder.findUnique({ where: { id }, include: { deliveries: true } }) : null;
    if (id && (!current || current.updatedAt.toISOString() !== updatedAt)) return { ok: false as const, message: "记录已发生变化，请刷新后重试" };
    if (current && current.warehouse !== fields.warehouse) {
      // A consumed receipt cannot be moved to another warehouse by editing an order.
      const received = current.status === "finished" || current.deliveries.some((d) => d.synced) ||
        await tx.inboundRecord.count({ where: { OR: [
          { sourceType: "purchase_order", sourceId: current.id },
          { sourceType: "purchase_delivery", sourceId: { in: current.deliveries.map((d) => d.id) } },
        ] } }) > 0;
      if (received) return { ok: false as const, message: "已有入库记录，不能修改入库仓库" };
    }
    if (current?.deliveries.length && current.deliveries.reduce((s, d) => s.add(d.quantity), new Prisma.Decimal(0)).gt(fields.quantity)) return { ok: false as const, message: "订货数量不能小于已登记分批总量" };
    const today = shanghaiToday();
    const cancelWholeReceipt = current?.status === "finished" && fields.status === "unfinished";
    const arrivalDate = cancelWholeReceipt && fields.arrivalDate <= today ? "" : fields.arrivalDate;
    const deliveries = current?.deliveries ?? [];
    const quantity = new Prisma.Decimal(fields.quantity);
    const unitPrice = new Prisma.Decimal(fields.unitPrice);
    const state = deliveries.length
      ? deliveryState(deliveries, quantity, today)
      : {
          status: arrivalDate && arrivalDate <= today ? "finished" : fields.status,
          arrivalDate: arrivalDate ? new Date(arrivalDate) : null,
        };
    if (current && !deliveries.length && current.status === "finished" && state.status === "unfinished") {
      const message = await rollbackInbound(tx, "purchase_order", current.id);
      if (message) return { ok: false as const, message };
    } else if (current && current.itemCode.trim().toLowerCase() !== fields.itemCode.toLowerCase()) {
      const message = await replaceInboundMaterial(tx, current, { ...fields, quantity, unitPrice });
      if (message) return { ok: false as const, message };
    }
    const data = { ...fields, ...state, orderDate: new Date(fields.orderDate),
      remittanceInCompany: fields.taxIncluded ? fields.remittanceInCompany || null : null, remittanceOutCompany: fields.taxIncluded ? fields.remittanceOutCompany || null : null,
      remittanceDate: fields.taxIncluded && fields.remittanceDate ? new Date(fields.remittanceDate) : null, amount: quantity.mul(unitPrice).toDecimalPlaces(2) };
    const row = id ? await tx.purchaseOrder.update({ where: { id }, data }) : await tx.purchaseOrder.create({ data });
    if (!deliveries.length && state.status === "finished" && current?.status !== "finished") await inbound(tx, row, "purchase_order", row.id);
    return { ok: true as const, id: row.id };
  });
}
export async function addPurchaseDelivery(input: unknown, actor?: AuditActor) {
  const parsed = deliveryInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, message: "请填写有效的到货日期和数量" };
  const { orderId, updatedAt, deliveryDate, quantity } = parsed.data;
  return auditTransaction(actor, async (tx) => {
    await lockPurchases(tx);
    const row = await tx.purchaseOrder.findUnique({ where: { id: orderId }, include: { deliveries: true } });
    if (!row) return { ok: false as const, message: "订货记录不存在" };
    if (updatedAt && row.updatedAt.toISOString() !== updatedAt) return { ok: false as const, message: "记录已发生变化，请关闭编辑并刷新后重试" };
    const total = row.deliveries.reduce((s, d) => s.add(d.quantity), new Prisma.Decimal(0));
    if (total.add(quantity).gt(row.quantity)) return { ok: false as const, message: `已录${total}吨，本次${quantity}吨，超过订货总量${row.quantity}吨` };
    // Converting a whole-order receipt to batches removes that receipt first.
    // Otherwise recording the same goods as batches would double stock.
    if (!row.deliveries.length && row.status === "finished") {
      const message = await rollbackInbound(tx, "purchase_order", row.id);
      if (message) return { ok: false as const, message };
    }
    const synced = deliveryDate <= shanghaiToday();
    const delivery = await tx.purchaseOrderDelivery.create({ data: { orderId, deliveryDate: new Date(deliveryDate), quantity, synced } });
    if (synced) await inbound(tx, { ...row, quantity: new Prisma.Decimal(quantity) }, "purchase_delivery", delivery.id);
    await updateDeliveryState(tx, row.id, shanghaiToday());
    const updated = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: row.id }, include: { deliveries: { orderBy: [{ deliveryDate: "asc" }, { id: "asc" }] } } });
    return { ok: true as const, record: serialize(updated), message: synced ? "分批发货已记录并入库" : "分批已记录，到货后自动入库" };
  });
}
export async function removePurchaseDelivery(orderId: number, deliveryId: number, updatedAt?: string, actor?: AuditActor) {
  if (![orderId, deliveryId].every((id) => Number.isSafeInteger(id) && id > 0)) return { ok: false as const, message: "分批记录不存在" };
  return auditTransaction(actor, async (tx) => {
    await lockPurchases(tx);
    const d = await tx.purchaseOrderDelivery.findFirst({ where: { id: deliveryId, orderId }, include: { order: true } });
    if (!d) return { ok: false as const, message: "分批记录已删除" };
    if (updatedAt && d.order.updatedAt.toISOString() !== updatedAt) return { ok: false as const, message: "记录已发生变化，请关闭编辑并刷新后重试" };
    if (d.synced) {
      const message = await rollbackInbound(tx, "purchase_delivery", d.id);
      if (message) return { ok: false as const, message };
    }
    await tx.purchaseOrderDelivery.delete({ where: { id: d.id } });
    await updateDeliveryState(tx, orderId, shanghaiToday());
    return { ok: true as const, record: serialize(await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId }, include: { deliveries: { orderBy: [{ deliveryDate: "asc" }, { id: "asc" }] } } })) };
  });
}
export async function removePurchaseOrder(id: number, updatedAt: string, actor?: AuditActor) {
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isFinite(Date.parse(updatedAt))) return { ok: false as const, message: "订货记录不存在" };
  return auditTransaction(actor, async (tx) => {
    await lockPurchases(tx);
    const version = { id, updatedAt: new Date(updatedAt) };
    const order = await tx.purchaseOrder.findUnique({ where: version, include: { deliveries: true } });
    if (!order) return { ok: false as const, message: "记录已发生变化，请刷新后重试" };

    const isBatched = order.deliveries.length > 0;
    const postedDeliveries = order.deliveries.filter((delivery) => delivery.synced);
    const receivedTons = postedDeliveries.reduce((total, delivery) => total.add(delivery.quantity), new Prisma.Decimal(0));
    const status = deliveryStatus(Number(order.quantity), receivedTons.toNumber(), isBatched ? "unfinished" : order.status);
    if (status === "finished") {
      const sourceType = isBatched ? "purchase_delivery" : "purchase_order";
      const sourceIds = isBatched ? order.deliveries.map(({ id }) => id) : [order.id];
      const postedSources = isBatched ? postedDeliveries : [order];
      const { where, receipts } = await lockPostedReceipts(tx, sourceType, sourceIds);
      const message = await validateReceiptCorrection(tx, order.itemCode, postedSources, receipts);
      if (message) return { ok: false as const, message };
      await tx.inboundRecord.deleteMany({ where });
    }

    await tx.purchaseOrder.delete({ where: version });
    return { ok: true as const };
  });
}
