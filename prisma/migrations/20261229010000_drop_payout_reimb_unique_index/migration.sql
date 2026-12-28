-- Drop PostgreSQL 63-char truncated unique index so multiple partial payout reimbursements are allowed per source document
DROP INDEX IF EXISTS "cashier_payout_reimbursement_items_sourceTable_sourcePaymen_key";
DROP INDEX IF EXISTS "cashier_payout_reimbursement_items_sourceTable_sourcePaymentId_key";
