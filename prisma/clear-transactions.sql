-- ============================================================================
-- BNF Connect CMS — Clear All Transaction Data (Preserve Masters & Config)
-- ============================================================================
-- Safe to run directly in Supabase SQL Editor or psql.
-- Truncates transactional tables WITHOUT CASCADE so PostgreSQL will abort if
-- any master/configuration table ever references a transactional table.
-- ============================================================================

BEGIN;

TRUNCATE TABLE
  "public"."cash_deposit_currencies",
  "public"."cash_deposit_denominations",
  "public"."cash_deposits",
  "public"."cashier_payments",
  "public"."cashier_settlement_lines",
  "public"."cashier_settlements",
  "public"."cash_collection_receipt_lines",
  "public"."cash_collection_receipts",
  "public"."main_cashier_payments",
  "public"."main_cashier_settlement_lines",
  "public"."main_cashier_settlements",
  "public"."cashier_payout_reimbursement_items",
  "public"."cashier_payout_reimbursements",
  "public"."outlet_bank_deposit_items",
  "public"."outlet_bank_deposits",
  "public"."bank_reconciliations",
  "public"."deposit_control_reconciliation_items",
  "public"."deposit_control_reconciliations",
  "public"."petty_cash_bill_adjustments",
  "public"."petty_cash_bill_lines",
  "public"."petty_cash_bill_submissions",
  "public"."petty_cash_returns",
  "public"."petty_cash_ious",
  "public"."petty_cash_advances",
  "public"."petty_cash_requests",
  "public"."float_reimbursement_vouchers",
  "public"."float_reimbursements",
  "public"."sales_reconciliation_lines",
  "public"."sales_reconciliations",
  "public"."variance_incidents",
  "public"."gl_journal_lines",
  "public"."gl_journal_entries",
  "public"."accounting_posting_events",
  "public"."opening_balance_lines",
  "public"."opening_balance_batches",
  "public"."approval_decisions",
  "public"."approval_instances",
  "public"."document_attachments",
  "public"."notification_logs",
  "public"."audit_logs",
  "public"."audit_export_batches",
  "public"."ChangeLogs"
RESTART IDENTITY;

-- Reset float balances, budget consumption, and document number series counters
UPDATE "public"."float_accounts" SET "currentBalance" = "baseLimit";
UPDATE "public"."budgets" SET "consumedAmount" = 0, "availableAmount" = "allocatedAmount";
UPDATE "public"."number_series" SET "nextNumber" = "initialNumber";

COMMIT;

-- ============================================================================
-- OPTIONAL: Clear Employees & Outlets Master Tables (uncomment only if needed)
-- ============================================================================
-- BEGIN;
-- UPDATE "public"."users" SET "employeeId" = NULL WHERE "employeeId" IS NOT NULL;
-- UPDATE "public"."float_accounts" SET "assignedEmployeeId" = NULL WHERE "assignedEmployeeId" IS NOT NULL;
-- DELETE FROM "public"."employees";
-- SELECT setval(pg_get_serial_sequence('"public"."employees"', 'id'), 1, false);
--
-- UPDATE "public"."bank_accounts" SET "outletId" = NULL WHERE "outletId" IS NOT NULL;
-- UPDATE "public"."float_accounts" SET "outletId" = NULL WHERE "outletId" IS NOT NULL;
-- DELETE FROM "public"."user_outlet_access";
-- DELETE FROM "public"."payment_terminals";
-- DELETE FROM "public"."outlets";
-- SELECT setval(pg_get_serial_sequence('"public"."outlets"', 'id'), 1, false);
-- COMMIT;
