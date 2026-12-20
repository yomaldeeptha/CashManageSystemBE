import { PrismaClient } from '@prisma/client';

/**
 * Code-level utility to clear ALL transactional data while preserving
 * master data, accounting setup (COA, mappings, periods), users, roles,
 * screen authorizations, approval stages/templates, and system configuration.
 *
 * Usage (from CashManageSystemBE directory):
 *   npm run db:clear-transactions:dry                                       # Preview counts only (no changes)
 *   npm run db:clear-transactions -- --yes                                  # Clear all transactions & logs + reset counters
 *   npm run db:clear-transactions -- --yes --keep-logs                      # Clear business transactions only, keep audit/change/notification logs
 *   npm run db:clear-transactions -- --yes --keep-series                    # Do not reset NumberSeries nextNumber counters
 *   npm run db:clear-transactions -- --yes --clear-outlets --clear-employees # Also safely clear outlets and employees tables
 *
 * Programmatic usage:
 *   import { clearTransactionData } from '../prisma/clear-transactions';
 *   await clearTransactionData(prisma, {
 *     dryRun: false,
 *     keepLogs: false,
 *     resetNumberSeries: true,
 *     clearOutlets: false,
 *     clearEmployees: false,
 *   });
 */

export const BUSINESS_TRANSACTION_TABLES: readonly string[] = [
  // Cash Collection, Cashier Payments, Settlements & Bank Deposits
  'cash_deposit_currencies',
  'cash_deposit_denominations',
  'cash_deposits',
  'cashier_payments',
  'cashier_settlement_lines',
  'cashier_settlements',
  'cash_collection_receipt_lines',
  'cash_collection_receipts',
  'main_cashier_payments',
  'main_cashier_settlement_lines',
  'main_cashier_settlements',
  'cashier_payout_reimbursement_items',
  'cashier_payout_reimbursements',
  'outlet_bank_deposit_items',
  'outlet_bank_deposits',

  // Bank & Deposit Control Reconciliations
  'bank_reconciliations',
  'deposit_control_reconciliation_items',
  'deposit_control_reconciliations',

  // Petty Cash, IOUs & Float Reimbursements
  'petty_cash_bill_adjustments',
  'petty_cash_bill_lines',
  'petty_cash_bill_submissions',
  'petty_cash_returns',
  'petty_cash_ious',
  'petty_cash_advances',
  'petty_cash_requests',
  'float_reimbursement_vouchers',
  'float_reimbursements',

  // Sales Reconciliations & Variance Incidents
  'sales_reconciliation_lines',
  'sales_reconciliations',
  'variance_incidents',

  // General Ledger Journals, Posting Events & Opening Balances
  'gl_journal_lines',
  'gl_journal_entries',
  'accounting_posting_events',
  'opening_balance_lines',
  'opening_balance_batches',

  // Approval Workflow Instances & Document Attachments
  'approval_decisions',
  'approval_instances',
  'document_attachments',
];

export const OPERATIONAL_LOG_TABLES: readonly string[] = [
  'notification_logs',
  'audit_logs',
  'audit_export_batches',
  'ChangeLogs',
];

export interface ClearTransactionOptions {
  /** Preview row counts without modifying any data. Default: false. */
  dryRun?: boolean;
  /** Preserve notification_logs, audit_logs, audit_export_batches, and ChangeLogs. Default: false. */
  keepLogs?: boolean;
  /** Reset NumberSeries.nextNumber back to initialNumber. Default: true. */
  resetNumberSeries?: boolean;
  /** Reset FloatAccount.currentBalance back to baseLimit and Budget consumed/available balances. Default: true. */
  resetMasterBalances?: boolean;
  /** Also clear all rows from the `outlets` table (detaching nullable FK links first). Default: false. */
  clearOutlets?: boolean;
  /** Also clear all rows from the `employees` table (detaching nullable FK links first). Default: false. */
  clearEmployees?: boolean;
}

export interface ClearTransactionResult {
  dryRun: boolean;
  tablesTargeted: string[];
  rowCountsBefore: Record<string, number>;
  totalRowsCleared: number;
  floatAccountsReset: number;
  budgetsReset: number;
  numberSeriesReset: number;
  outletsCleared: number;
  employeesCleared: number;
}

function quoteIdent(tableName: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName)) {
    throw new Error(`Unsafe table identifier rejected: "${tableName}"`);
  }
  return `"public"."${tableName}"`;
}

async function fetchExistingPublicTables(prisma: PrismaClient): Promise<Set<string>> {
  const rows = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
  `;
  return new Set(rows.map((r) => r.tablename));
}

async function countTableRows(
  prisma: PrismaClient,
  tables: readonly string[],
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  if (tables.length === 0) return counts;

  const unionSql = tables
    .map((t) => `SELECT '${t}'::text AS tbl, COUNT(*)::int AS cnt FROM ${quoteIdent(t)}`)
    .join(' UNION ALL ');

  const rows = await prisma.$queryRawUnsafe<Array<{ tbl: string; cnt: number }>>(unionSql);
  for (const row of rows) {
    counts[row.tbl] = Number(row.cnt) || 0;
  }
  return counts;
}

export async function clearTransactionData(
  prisma: PrismaClient,
  options: ClearTransactionOptions = {},
): Promise<ClearTransactionResult> {
  const {
    dryRun = false,
    keepLogs = false,
    resetNumberSeries = true,
    resetMasterBalances = true,
    clearOutlets = false,
    clearEmployees = false,
  } = options;

  const existingTables = await fetchExistingPublicTables(prisma);
  const requestedTables = keepLogs
    ? [...BUSINESS_TRANSACTION_TABLES]
    : [...BUSINESS_TRANSACTION_TABLES, ...OPERATIONAL_LOG_TABLES];

  const tablesTargeted = requestedTables.filter((t) => existingTables.has(t));
  const extraCountTables: string[] = [];
  if (clearEmployees && existingTables.has('employees')) extraCountTables.push('employees');
  if (clearOutlets && existingTables.has('outlets')) extraCountTables.push('outlets');

  const rowCountsBefore = await countTableRows(prisma, [...tablesTargeted, ...extraCountTables]);
  const totalRowsCleared = tablesTargeted.reduce((sum, t) => sum + (rowCountsBefore[t] || 0), 0);

  if (dryRun) {
    return {
      dryRun: true,
      tablesTargeted,
      rowCountsBefore,
      totalRowsCleared,
      floatAccountsReset: 0,
      budgetsReset: 0,
      numberSeriesReset: 0,
      outletsCleared: clearOutlets ? rowCountsBefore.outlets || 0 : 0,
      employeesCleared: clearEmployees ? rowCountsBefore.employees || 0 : 0,
    };
  }

  let floatAccountsReset = 0;
  let budgetsReset = 0;
  let numberSeriesReset = 0;
  let outletsCleared = 0;
  let employeesCleared = 0;

  await prisma.$transaction(async (tx) => {
    // TRUNCATE WITHOUT CASCADE intentionally: PostgreSQL will abort & rollback if any
    // master/config table ever holds an unexpected FK pointing into a transactional table.
    if (tablesTargeted.length > 0) {
      const truncateSql = `TRUNCATE TABLE ${tablesTargeted.map(quoteIdent).join(', ')} RESTART IDENTITY`;
      await tx.$executeRawUnsafe(truncateSql);
    }

    if (resetMasterBalances) {
      if (existingTables.has('float_accounts')) {
        floatAccountsReset = await tx.$executeRawUnsafe(
          `UPDATE "public"."float_accounts" SET "currentBalance" = "baseLimit"`,
        );
      }
      if (existingTables.has('budgets')) {
        budgetsReset = await tx.$executeRawUnsafe(
          `UPDATE "public"."budgets" SET "consumedAmount" = 0, "availableAmount" = "allocatedAmount"`,
        );
      }
    }

    if (resetNumberSeries && existingTables.has('number_series')) {
      numberSeriesReset = await tx.$executeRawUnsafe(
        `UPDATE "public"."number_series" SET "nextNumber" = "initialNumber"`,
      );
    }

    // Safely clear employees table (detach nullable FKs on users & float_accounts first)
    if (clearEmployees && existingTables.has('employees')) {
      if (existingTables.has('users')) {
        await tx.$executeRawUnsafe(`UPDATE "public"."users" SET "employeeId" = NULL WHERE "employeeId" IS NOT NULL`);
      }
      if (existingTables.has('float_accounts')) {
        await tx.$executeRawUnsafe(
          `UPDATE "public"."float_accounts" SET "assignedEmployeeId" = NULL WHERE "assignedEmployeeId" IS NOT NULL`,
        );
      }
      employeesCleared = await tx.$executeRawUnsafe(`DELETE FROM "public"."employees"`);
      await tx.$executeRawUnsafe(
        `SELECT setval(pg_get_serial_sequence('"public"."employees"', 'id'), 1, false)`,
      );
    }

    // Safely clear outlets table (detach nullable FKs and outlet access mappings first)
    if (clearOutlets && existingTables.has('outlets')) {
      if (existingTables.has('employees')) {
        await tx.$executeRawUnsafe(`UPDATE "public"."employees" SET "outletId" = NULL WHERE "outletId" IS NOT NULL`);
      }
      if (existingTables.has('bank_accounts')) {
        await tx.$executeRawUnsafe(`UPDATE "public"."bank_accounts" SET "outletId" = NULL WHERE "outletId" IS NOT NULL`);
      }
      if (existingTables.has('float_accounts')) {
        await tx.$executeRawUnsafe(`UPDATE "public"."float_accounts" SET "outletId" = NULL WHERE "outletId" IS NOT NULL`);
      }
      if (existingTables.has('user_outlet_access')) {
        await tx.$executeRawUnsafe(`DELETE FROM "public"."user_outlet_access"`);
      }
      if (existingTables.has('payment_terminals')) {
        await tx.$executeRawUnsafe(`DELETE FROM "public"."payment_terminals"`);
      }
      outletsCleared = await tx.$executeRawUnsafe(`DELETE FROM "public"."outlets"`);
      await tx.$executeRawUnsafe(
        `SELECT setval(pg_get_serial_sequence('"public"."outlets"', 'id'), 1, false)`,
      );
    }
  });

  return {
    dryRun: false,
    tablesTargeted,
    rowCountsBefore,
    totalRowsCleared,
    floatAccountsReset,
    budgetsReset,
    numberSeriesReset,
    outletsCleared,
    employeesCleared,
  };
}

async function runCli() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const confirmed = args.has('--yes') || args.has('--confirm') || args.has('-y');
  const keepLogs = args.has('--keep-logs');
  const resetNumberSeries = !args.has('--keep-series');
  const resetMasterBalances = !args.has('--keep-balances');
  const clearOutlets = args.has('--clear-outlets');
  const clearEmployees = args.has('--clear-employees');

  const prisma = new PrismaClient();
  try {
    if (!dryRun && !confirmed) {
      const preview = await clearTransactionData(prisma, {
        dryRun: true,
        keepLogs,
        resetNumberSeries,
        resetMasterBalances,
        clearOutlets,
        clearEmployees,
      });
      const nonEmpty = Object.entries(preview.rowCountsBefore).filter(([, c]) => c > 0);
      console.log('=== DRY-RUN PREVIEW (no changes made) ===');
      console.log(`Transactional tables targeted: ${preview.tablesTargeted.length}`);
      console.log(`Total transactional rows found: ${preview.totalRowsCleared}`);
      if (clearOutlets) console.log(`Outlets rows found: ${preview.outletsCleared}`);
      if (clearEmployees) console.log(`Employees rows found: ${preview.employeesCleared}`);
      if (nonEmpty.length > 0) {
        for (const [tbl, cnt] of nonEmpty) {
          console.log(`  - ${tbl}: ${cnt}`);
        }
      } else {
        console.log('  (All targeted tables are already empty.)');
      }
      console.log('\nTo execute and clear data, re-run with --yes:');
      console.log('  npm run db:clear-transactions -- --yes');
      return;
    }

    const res = await clearTransactionData(prisma, {
      dryRun,
      keepLogs,
      resetNumberSeries,
      resetMasterBalances,
      clearOutlets,
      clearEmployees,
    });

    const nonEmpty = Object.entries(res.rowCountsBefore).filter(([, c]) => c > 0);
    if (res.dryRun) {
      console.log('=== DRY-RUN PREVIEW (no changes made) ===');
    } else {
      console.log('=== TRANSACTION DATA CLEARED ===');
    }
    console.log(`Transactional tables processed: ${res.tablesTargeted.length}`);
    console.log(`Total transactional rows ${res.dryRun ? 'found' : 'cleared'}: ${res.totalRowsCleared}`);
    for (const [tbl, cnt] of nonEmpty) {
      console.log(`  - ${tbl}: ${cnt}`);
    }
    if (!res.dryRun) {
      console.log(`Float accounts reset (currentBalance = baseLimit): ${res.floatAccountsReset}`);
      console.log(`Budgets reset (consumed = 0): ${res.budgetsReset}`);
      console.log(`Number series reset (nextNumber = initialNumber): ${res.numberSeriesReset}`);
      if (clearEmployees) console.log(`Employees cleared: ${res.employeesCleared}`);
      if (clearOutlets) console.log(`Outlets cleared: ${res.outletsCleared}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error('Failed to clear transaction data:', err);
    process.exit(1);
  });
}
