-- Widen monetary DECIMAL(18,2) columns to DECIMAL(18,4) to support Business Configuration 0..4 decimal precision

ALTER TABLE "approval_instances"
  ALTER COLUMN "amountBase" TYPE DECIMAL(18,4);

ALTER TABLE "approval_stage_approvers"
  ALTER COLUMN "maxLimitBase" TYPE DECIMAL(18,4);

ALTER TABLE "approval_workflows"
  ALTER COLUMN "thresholdValue" TYPE DECIMAL(18,4);

ALTER TABLE "audit_export_batches"
  ALTER COLUMN "totalBaseAmount" TYPE DECIMAL(18,4);

ALTER TABLE "bank_reconciliations"
  ALTER COLUMN "settledAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "statementAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "variance" TYPE DECIMAL(18,4);

ALTER TABLE "budgets"
  ALTER COLUMN "allocatedAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "monthlyLimit" TYPE DECIMAL(18,4),
  ALTER COLUMN "consumedAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "availableAmount" TYPE DECIMAL(18,4);

ALTER TABLE "business_configs"
  ALTER COLUMN "maxCashAdvanceVoucherBase" TYPE DECIMAL(18,4),
  ALTER COLUMN "dualSignatoryRequiredBase" TYPE DECIMAL(18,4),
  ALTER COLUMN "mandatoryReceiptThresholdBase" TYPE DECIMAL(18,4),
  ALTER COLUMN "defaultOutletTillFloatBase" TYPE DECIMAL(18,4),
  ALTER COLUMN "highVarianceAlertBase" TYPE DECIMAL(18,4);

ALTER TABLE "cash_advance_types"
  ALTER COLUMN "defaultMaxLimit" TYPE DECIMAL(18,4);

ALTER TABLE "cash_collection_receipt_lines"
  ALTER COLUMN "settlementAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "receiptAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "difference" TYPE DECIMAL(18,4);

ALTER TABLE "cash_collection_receipts"
  ALTER COLUMN "settlementBaseAmt" TYPE DECIMAL(18,4),
  ALTER COLUMN "receiptBaseAmt" TYPE DECIMAL(18,4),
  ALTER COLUMN "differenceBaseAmt" TYPE DECIMAL(18,4);

ALTER TABLE "cash_deposit_currencies"
  ALTER COLUMN "amount" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "difference" TYPE DECIMAL(18,4),
  ALTER COLUMN "submittedAmount" TYPE DECIMAL(18,4);

ALTER TABLE "cash_deposit_denominations"
  ALTER COLUMN "denominationValue" TYPE DECIMAL(18,4);

ALTER TABLE "cash_deposits"
  ALTER COLUMN "totalBaseAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "totalDifferenceBase" TYPE DECIMAL(18,4),
  ALTER COLUMN "totalSubmittedBase" TYPE DECIMAL(18,4);

ALTER TABLE "cashier_payments"
  ALTER COLUMN "amount" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "totalBalanceInHand" TYPE DECIMAL(18,4),
  ALTER COLUMN "reimbursedAmount" TYPE DECIMAL(18,4);

ALTER TABLE "cashier_payout_reimbursement_items"
  ALTER COLUMN "amount" TYPE DECIMAL(18,4),
  ALTER COLUMN "settleAmount" TYPE DECIMAL(18,4);

ALTER TABLE "cashier_payout_reimbursements"
  ALTER COLUMN "totalAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "totalSettledAmount" TYPE DECIMAL(18,4);

ALTER TABLE "cashier_settlement_lines"
  ALTER COLUMN "openingBalance" TYPE DECIMAL(18,4),
  ALTER COLUMN "collection" TYPE DECIMAL(18,4),
  ALTER COLUMN "cashOut" TYPE DECIMAL(18,4),
  ALTER COLUMN "closingBalance" TYPE DECIMAL(18,4),
  ALTER COLUMN "transferAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseTransferAmt" TYPE DECIMAL(18,4);

ALTER TABLE "cashier_settlements"
  ALTER COLUMN "totalTransferBase" TYPE DECIMAL(18,4),
  ALTER COLUMN "currentBalanceLocal" TYPE DECIMAL(18,4),
  ALTER COLUMN "transferToValueLocal" TYPE DECIMAL(18,4);

ALTER TABLE "denominations"
  ALTER COLUMN "value" TYPE DECIMAL(18,4);

ALTER TABLE "deposit_control_reconciliation_items"
  ALTER COLUMN "amount" TYPE DECIMAL(18,4);

ALTER TABLE "deposit_control_reconciliations"
  ALTER COLUMN "totalReceiveAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "totalPayAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "balanceAmount" TYPE DECIMAL(18,4);

ALTER TABLE "expense_types"
  ALTER COLUMN "requiresQuoteOver" TYPE DECIMAL(18,4);

ALTER TABLE "float_accounts"
  ALTER COLUMN "baseLimit" TYPE DECIMAL(18,4),
  ALTER COLUMN "currentBalance" TYPE DECIMAL(18,4);

ALTER TABLE "float_reimbursement_vouchers"
  ALTER COLUMN "amount" TYPE DECIMAL(18,4),
  ALTER COLUMN "runningTotal" TYPE DECIMAL(18,4);

ALTER TABLE "float_reimbursements"
  ALTER COLUMN "floatAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "reimburseAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "settledAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "balanceCashInHand" TYPE DECIMAL(18,4);

ALTER TABLE "main_cashier_payments"
  ALTER COLUMN "amount" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "totalBalanceInHand" TYPE DECIMAL(18,4),
  ALTER COLUMN "reimbursedAmount" TYPE DECIMAL(18,4);

ALTER TABLE "main_cashier_settlement_lines"
  ALTER COLUMN "openingBalance" TYPE DECIMAL(18,4),
  ALTER COLUMN "collection" TYPE DECIMAL(18,4),
  ALTER COLUMN "cashOut" TYPE DECIMAL(18,4),
  ALTER COLUMN "closingBalance" TYPE DECIMAL(18,4),
  ALTER COLUMN "transferAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseTransferAmt" TYPE DECIMAL(18,4);

ALTER TABLE "main_cashier_settlements"
  ALTER COLUMN "totalTransferBase" TYPE DECIMAL(18,4);

ALTER TABLE "outlet_bank_deposit_items"
  ALTER COLUMN "collectionAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "settledAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "balance" TYPE DECIMAL(18,4);

ALTER TABLE "outlet_bank_deposits"
  ALTER COLUMN "totalCollectionAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "settledAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "balance" TYPE DECIMAL(18,4);

ALTER TABLE "petty_cash_advances"
  ALTER COLUMN "requestedAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "approvedAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "amountPaid" TYPE DECIMAL(18,4),
  ALTER COLUMN "settledAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "refundAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "balanceDue" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseAmountPaid" TYPE DECIMAL(18,4);

ALTER TABLE "petty_cash_bill_adjustments"
  ALTER COLUMN "balanceAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "adjustedAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "adjustedAmountLocal" TYPE DECIMAL(18,4),
  ALTER COLUMN "remainingAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "returnAmount" TYPE DECIMAL(18,4);

ALTER TABLE "petty_cash_bill_lines"
  ALTER COLUMN "amount" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "taxAmount" TYPE DECIMAL(18,4);

ALTER TABLE "petty_cash_bill_submissions"
  ALTER COLUMN "totalAdvanceBalance" TYPE DECIMAL(18,4),
  ALTER COLUMN "totalBillAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "taxTotal" TYPE DECIMAL(18,4),
  ALTER COLUMN "balanceToReturn" TYPE DECIMAL(18,4),
  ALTER COLUMN "remainingAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "returnAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "totalAdvanceSettlement" TYPE DECIMAL(18,4);

ALTER TABLE "petty_cash_ious"
  ALTER COLUMN "advAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "settledAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "returnAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "pendingAmount" TYPE DECIMAL(18,4);

ALTER TABLE "petty_cash_requests"
  ALTER COLUMN "requestAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "approvedAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "paidAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "settledAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "refundAmount" TYPE DECIMAL(18,4);

ALTER TABLE "petty_cash_returns"
  ALTER COLUMN "advanceAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "settledAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "balance" TYPE DECIMAL(18,4),
  ALTER COLUMN "returnAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseReturnAmount" TYPE DECIMAL(18,4);

ALTER TABLE "sales_reconciliation_lines"
  ALTER COLUMN "shiftTotalSales" TYPE DECIMAL(18,4),
  ALTER COLUMN "amount" TYPE DECIMAL(18,4),
  ALTER COLUMN "baseAmount" TYPE DECIMAL(18,4);

ALTER TABLE "sales_reconciliations"
  ALTER COLUMN "posGrossSales" TYPE DECIMAL(18,4),
  ALTER COLUMN "returnsAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "netSales" TYPE DECIMAL(18,4),
  ALTER COLUMN "totalCollectionBase" TYPE DECIMAL(18,4),
  ALTER COLUMN "varianceAmount" TYPE DECIMAL(18,4);

ALTER TABLE "variance_incidents"
  ALTER COLUMN "posExpectedAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "actualCountAmount" TYPE DECIMAL(18,4),
  ALTER COLUMN "varianceAmount" TYPE DECIMAL(18,4);
