export interface GovernedApprovalItem {
  key: string;
  code: string;
  label: string;
  kind: 'document' | 'master';
  group: string;
  module: string;
  legacyParentKey?: string;
}

export const GOVERNED_APPROVAL_CATALOG: GovernedApprovalItem[] = [
  // =========================================================================
  // 1. CASH COLLECTION & TREASURY DOCUMENTS (9)
  // =========================================================================
  {
    key: 'cashCollectionDeposit',
    code: 'CCD',
    label: 'Outlet Cash Collection',
    kind: 'document',
    group: 'Cash Collection & Treasury',
    module: 'Cash Collection Deposit',
  },
  {
    key: 'cashierPayment',
    code: 'CPY',
    label: 'Cashier Payment Voucher',
    kind: 'document',
    group: 'Cash Collection & Treasury',
    module: 'Cash Collection Deposit',
    legacyParentKey: 'cashierTransfer',
  },
  {
    key: 'cashierSettlement',
    code: 'DS',
    label: 'Cashier Settlement Handover',
    kind: 'document',
    group: 'Cash Collection & Treasury',
    module: 'Cash Collection Deposit',
    legacyParentKey: 'cashierTransfer',
  },
  {
    key: 'mainCashCollection',
    code: 'MCR',
    label: 'Main Cash Collection Receipt',
    kind: 'document',
    group: 'Cash Collection & Treasury',
    module: 'Cash Collection Deposit',
  },
  {
    key: 'mainCashierPayment',
    code: 'MPAY',
    label: 'Main Cashier Payment',
    kind: 'document',
    group: 'Cash Collection & Treasury',
    module: 'Cash Collection Deposit',
    legacyParentKey: 'cashierTransfer',
  },
  {
    key: 'mainCashierSettlement',
    code: 'MSET',
    label: 'Main Cashier Settlement',
    kind: 'document',
    group: 'Cash Collection & Treasury',
    module: 'Cash Collection Deposit',
    legacyParentKey: 'cashierTransfer',
  },
  {
    key: 'payoutReimbursement',
    code: 'PRB',
    label: 'Payout Reimbursement',
    kind: 'document',
    group: 'Cash Collection & Treasury',
    module: 'Cash Collection Deposit',
  },
  {
    key: 'outletBankDeposit',
    code: 'BD',
    label: 'Outlet Cash Sales – Bank Settlement',
    kind: 'document',
    group: 'Cash Collection & Treasury',
    module: 'Cash Collection Deposit',
    legacyParentKey: 'bankDepositJournal',
  },
  {
    key: 'bankReconciliation',
    code: 'BREC',
    label: 'Bank Reconciliation – Deposit Control',
    kind: 'document',
    group: 'Cash Collection & Treasury',
    module: 'Cash Collection Deposit',
  },

  // =========================================================================
  // 2. PETTY CASH & IOU DOCUMENTS (5)
  // =========================================================================
  {
    key: 'pettyCashAdvance',
    code: 'PCV',
    label: 'Petty Cash Advance Request',
    kind: 'document',
    group: 'Petty Cash & IOUs',
    module: 'Petty Cash & Float',
  },
  {
    key: 'pettyCashAdvancePayment',
    code: 'PCA',
    label: 'Petty Cash Advance Payment',
    kind: 'document',
    group: 'Petty Cash & IOUs',
    module: 'Petty Cash & Float',
  },
  {
    key: 'pettyCashBillSettlement',
    code: 'PCB',
    label: 'Bill Submission & IOU Settlement',
    kind: 'document',
    group: 'Petty Cash & IOUs',
    module: 'Petty Cash & Float',
  },
  {
    key: 'pettyCashReturn',
    code: 'RET',
    label: 'Petty Cash Return Amount',
    kind: 'document',
    group: 'Petty Cash & IOUs',
    module: 'Petty Cash & Float',
  },
  {
    key: 'floatReimbursement',
    code: 'REIMB',
    label: 'Float Reimbursement Claim',
    kind: 'document',
    group: 'Petty Cash & IOUs',
    module: 'Petty Cash & Float',
    legacyParentKey: 'bankDepositJournal',
  },

  // =========================================================================
  // 3. SALES DAY-END RECONCILIATION DOCUMENTS (2)
  // =========================================================================
  {
    key: 'salesDayEnd',
    code: 'DE',
    label: 'Daily Day-End Summary (Outlet/BO)',
    kind: 'document',
    group: 'Sales Reconciliation',
    module: 'Sales Reconciliation',
  },
  {
    key: 'salesReconciliation',
    code: 'SREC',
    label: 'Multi-Shift Sales Reconciliation',
    kind: 'document',
    group: 'Sales Reconciliation',
    module: 'Sales Reconciliation',
  },

  // =========================================================================
  // 3B. ACCOUNTING & GENERAL LEDGER DOCUMENTS (1)
  // =========================================================================
  {
    key: 'manualJournal',
    code: 'MJE',
    label: 'Manual Journal Entry',
    kind: 'document',
    group: 'Accounting & General Ledger',
    module: 'Accounting',
  },

  // =========================================================================
  // 4. MASTER DATA CATALOGS (27)
  // =========================================================================
  // Organization & Hierarchy (9)
  ...[
    ['company', 'CMP', 'Company Master', 'Organization & Hierarchy'],
    ['branch', 'BRN', 'Branch Master', 'Organization & Hierarchy'],
    ['outlet', 'OUT', 'Outlet Master', 'Organization & Hierarchy'],
    ['department', 'DPT', 'Department Master', 'Organization & Hierarchy'],
    ['segment', 'SEG', 'Segment (Brand) Master', 'Organization & Hierarchy'],
    ['location', 'LOC', 'Location Master', 'Organization & Hierarchy'],
    ['jobRole', 'JRL', 'Job Role Master', 'Organization & Hierarchy'],
    ['employee', 'EMP', 'Employee Master', 'Organization & Hierarchy'],
    ['shift', 'SHF', 'Shift Master', 'Organization & Hierarchy'],
    // Financial Accounts & Banking (7)
    ['currency', 'CUR', 'Currency Master', 'Financial Accounts & Banking'],
    ['exchangeRate', 'EXR', 'Exchange Rate Master', 'Financial Accounts & Banking'],
    ['denomination', 'DNM', 'Denomination Master', 'Financial Accounts & Banking'],
    ['bank', 'BNK', 'Bank Master', 'Financial Accounts & Banking'],
    ['bankAccount', 'BAC', 'Bank Account Master', 'Financial Accounts & Banking'],
    ['floatAccount', 'FLT', 'Float Account Master', 'Financial Accounts & Banking'],
    ['glAccounts', 'GLA', 'GL Accounts Master', 'Financial Accounts & Banking'],
    // Procurement & Expenses (5)
    ['vendor', 'VND', 'Vendor / Supplier Master', 'Procurement & Expenses'],
    ['expenseCategory', 'EXC', 'Expense Category Master', 'Procurement & Expenses'],
    ['expenseType', 'EXT', 'Expense / Type Master', 'Procurement & Expenses'],
    ['budget', 'BDG', 'Budget Master', 'Procurement & Expenses'],
    ['cashAdvanceType', 'CAT', 'Cash Advance Type Master', 'Procurement & Expenses'],
    // POS & Payment Channels (3)
    ['paymentType', 'PTY', 'Payment Type Master', 'POS & Payment Channels'],
    ['paymentSubType', 'PST', 'Payment Sub Type Master', 'POS & Payment Channels'],
    ['paymentTerminal', 'TRM', 'Payment Terminal Master', 'POS & Payment Channels'],
    // Governance & Security (3)
    ['screenMaster', 'SCM', 'Screen Master', 'Governance & Security'],
    ['formMaster', 'FMM', 'Form Master', 'Governance & Security'],
    ['approvalWorkflow', 'AWF', 'Approval Workflow Master', 'Governance & Security'],
  ].map(([catalogKey, code, label, group]): GovernedApprovalItem => ({
    key: `master:${catalogKey}`,
    code,
    label,
    kind: 'master',
    group,
    module: 'Master Data',
  })),
];

export const LEGACY_GOVERNED_DOC_KEYS = [
  'cashCollectionDeposit',
  'pettyCashAdvance',
  'pettyCashBillSettlement',
  'cashierTransfer',
  'salesReconciliation',
  'bankDepositJournal',
] as const;

export const ALL_GOVERNED_DOC_KEYS: string[] = Array.from(
  new Set([
    ...LEGACY_GOVERNED_DOC_KEYS,
    ...GOVERNED_APPROVAL_CATALOG.map((item) => item.key),
  ]),
);

const CATALOG_BY_KEY = new Map(GOVERNED_APPROVAL_CATALOG.map((item) => [item.key, item]));

/**
 * Returns all template document keys that should match a given submitted documentKey,
 * preserving full backward compatibility with legacy aggregate keys
 * (`cashierTransfer` & `bankDepositJournal`) as well as new granular keys.
 */
export function getMatchingDocumentKeys(documentKey: string): string[] {
  const keys = new Set<string>([documentKey]);
  const item = CATALOG_BY_KEY.get(documentKey);
  if (item?.legacyParentKey) {
    keys.add(item.legacyParentKey);
  }
  if (documentKey === 'cashierTransfer') {
    keys.add('cashierPayment');
    keys.add('cashierSettlement');
    keys.add('mainCashierPayment');
    keys.add('mainCashierSettlement');
  }
  if (documentKey === 'bankDepositJournal') {
    keys.add('outletBankDeposit');
    keys.add('floatReimbursement');
  }
  return Array.from(keys);
}

export function resolveGovernedLabel(entityTypeOrKey: string): string {
  if (!entityTypeOrKey) return 'Document';
  if (entityTypeOrKey.startsWith('master_data:')) {
    const catalogKey = entityTypeOrKey.slice('master_data:'.length);
    return CATALOG_BY_KEY.get(`master:${catalogKey}`)?.label || `${catalogKey} Master`;
  }
  const direct = CATALOG_BY_KEY.get(entityTypeOrKey);
  if (direct) return direct.label;
  return entityTypeOrKey;
}
