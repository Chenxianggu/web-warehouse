ALTER TABLE "inbound_records" ADD COLUMN "original_pack_count" DECIMAL(12, 2);

-- FIFO changes pack_count in place. Only backfill from the original insert.
UPDATE "inbound_records" AS receipt
SET "original_pack_count" = (log."after" ->> 'pack_count')::DECIMAL(12, 2)
FROM "system_logs" AS log
WHERE receipt."source_type" IN ('purchase_order', 'purchase_delivery')
  AND log."category" = 'AUDIT'
  AND log."entity_type" = 'inbound_records'
  AND log."action" = 'INSERT'
  AND log."entity_id" = receipt."id"::TEXT
  AND log."after" ->> 'source_type' = receipt."source_type"
  AND log."after" ->> 'source_id' = receipt."source_id"::TEXT
  AND (log."after" ->> 'created_at')::TIMESTAMP = receipt."created_at";
