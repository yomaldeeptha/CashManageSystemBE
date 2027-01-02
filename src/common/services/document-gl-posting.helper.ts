import * as crypto from 'crypto';
import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  GL_MAPPING_KEYS,
  GlAccountingService,
  GlMappingKey,
  GlPostingLineInput,
} from './gl-accounting.service';
import { roundMoney, toDecimal, toPrismaDecimal } from '../utils/decimal.util';

type DbClient = PrismaService | Prisma.TransactionClient;

/**
 * Returns true if an active (non-reversed) Posted journal entry already exists for the given document.
 * Guarantees 100% idempotency when posting GL upon approval or replay.
 */
export async function hasActivePostedJournal(
  db: DbClient,
  sourceEntityType: string,
  sourceEntityId: number,
): Promise<boolean> {
  const delegate = (db as unknown as { glJournalEntry?: { findFirst?: Function } }).glJournalEntry;
  if (typeof delegate?.findFirst !== 'function') return false;
  const existing = await delegate.findFirst({
    where: {
      sourceEntityType,
      sourceEntityId,
      status: 'Posted',
    },
    select: { id: true },
  });
  return Boolean(existing);
}

async function resolveEmployeeGlAccountId(
  db: DbClient,
  employeeId?: number | null,
): Promise<number | null> {
  if (!employeeId) return null;
  const empDelegate = (db as unknown as { employee?: { findUnique?: Function } }).employee;
  if (typeof empDelegate?.findUnique !== 'function') return null;
  const emp = await empDelegate.findUnique({
    where: { id: Number(employeeId) },
    select: { glAccountId: true },
  });
  return emp?.glAccountId ?? null;
}

async function resolveOutletGlAccountId(
  db: DbClient,
  primaryOutletId?: number | null,
  fallbackOutletId?: number | null,
): Promise<number | null> {
  const outDelegate = (db as unknown as { outlet?: { findUnique?: Function } }).outlet;
  if (typeof outDelegate?.findUnique !== 'function') return null;
  if (primaryOutletId) {
    const primary = await outDelegate.findUnique({
      where: { id: Number(primaryOutletId) },
      select: { glAccountId: true },
    });
    if (primary?.glAccountId) return primary.glAccountId;
  }
  if (fallbackOutletId && fallbackOutletId !== primaryOutletId) {
    const fallback = await outDelegate.findUnique({
      where: { id: Number(fallbackOutletId) },
      select: { glAccountId: true },
    });
    if (fallback?.glAccountId) return fallback.glAccountId;
  }
  return null;
}

/**
 * 1. Outlet Cash Collection (`cash_deposit`) — posts GL only when Approved.
 * Standard Double-Entry:
 * - Dr Assistant Cashier (Collector) GL -> ASAC
 * - (+/-) Cash Over/Short Variance (5190) in envelope mode
 * - Cr Submitted Cashier GL -> From Outlet GL -> Operating Outlet GL -> Payment Type GL -> 1005
 */
export async function postApprovedCashDepositGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  depositId: number,
  userId: number,
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'cash_deposit', depositId)) return;

  const depDelegate = (tx as unknown as { cashDeposit?: { findUnique?: Function } }).cashDeposit;
  if (typeof depDelegate?.findUnique !== 'function') return;

  const dep = await tx.cashDeposit.findUnique({
    where: { id: depositId },
    include: {
      cashier: true,
      cashCollector: true,
      fromOutlet: true,
      outlet: true,
      paymentType: true,
      currencies: { include: { currency: true } },
    },
  });
  if (!dep || !Array.isArray(dep.currencies) || dep.currencies.length === 0) return;

  const debitCollectorGlId =
    (dep.cashier as { glAccountId?: number | null } | null)?.glAccountId ?? undefined;
  const creditSourceGlId =
    (dep.cashCollector as { glAccountId?: number | null } | null)?.glAccountId ??
    (dep.fromOutlet as { glAccountId?: number | null } | null)?.glAccountId ??
    (dep.outlet as { glAccountId?: number | null } | null)?.glAccountId ??
    dep.paymentType?.glAccountId ??
    undefined;

  const isEnvelopeMode = (dep.collectionMode || 'envelope') === 'envelope';
  const glLines: GlPostingLineInput[] = [];

  for (const c of dep.currencies) {
    const amount = toDecimal(c.amount);
    const submittedAmount = toDecimal(c.submittedAmount);
    const difference = toDecimal(c.difference);
    const rate = toDecimal(c.exRate).gt(0) ? toDecimal(c.exRate) : new Decimal(1);
    const currencyCode = c.currency?.code || dep.baseCurrencyCode || 'USD';

    if (amount.lte(0) && submittedAmount.lte(0)) continue;

    if (amount.gt(0)) {
      glLines.push({
        glAccountId: debitCollectorGlId,
        mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
        currencyCode,
        exRate: rate,
        debitAmount: amount,
        outletId: dep.outletId,
        cashierId: dep.cashierId,
        description: `Outlet Cash Collection ${dep.docNo} (${dep.envelopeNo})`,
      });
    }

    const clearingCredit = isEnvelopeMode && submittedAmount.gt(0) ? submittedAmount : amount;
    if (isEnvelopeMode && difference.abs().gt(0.009)) {
      if (difference.gt(0)) {
        glLines.push({
          mappingKey: GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE,
          currencyCode,
          exRate: rate,
          debitAmount: difference,
          outletId: dep.fromOutletId ?? dep.outletId,
          cashierId: dep.cashCollectorId ?? dep.cashierId,
          description: `Collection Shortage Variance (${dep.docNo})`,
        });
      } else {
        glLines.push({
          mappingKey: GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE,
          currencyCode,
          exRate: rate,
          creditAmount: difference.abs(),
          outletId: dep.fromOutletId ?? dep.outletId,
          cashierId: dep.cashCollectorId ?? dep.cashierId,
          description: `Collection Overage Variance (${dep.docNo})`,
        });
      }
    }

    if (clearingCredit.gt(0)) {
      glLines.push({
        glAccountId: creditSourceGlId,
        mappingKey: GL_MAPPING_KEYS.OUTLET_CASH_CLEARING,
        currencyCode,
        exRate: rate,
        creditAmount: clearingCredit,
        outletId: dep.fromOutletId ?? dep.outletId,
        cashierId: dep.cashCollectorId ?? dep.cashierId,
        description: `Submitted Outlet Cash Handover (${dep.docNo})`,
      });
    }
  }

  if (glLines.length >= 2) {
    await glAccounting.postJournalEntry({
      postingDate: dep.collectionDate || dep.docDate,
      companyId: dep.companyId,
      branchId: dep.branchId,
      outletId: dep.outletId,
      sourceEntityType: 'cash_deposit',
      sourceEntityId: dep.id,
      sourceDocNo: dep.docNo,
      memo: `Outlet Cash Collection ${dep.docNo} (${dep.envelopeNo})`,
      userId,
      enforceCashGlBalance: false,
      lines: glLines,
      tx,
    });
  }
}

/**
 * 2. Assistant Cashier Payment (`cashier_payment`) — posts GL only when Approved.
 * Dr Target Outlet GL -> Operating Outlet GL -> 1210 Cashier Advance Clearing
 * Cr Assistant Cashier GL -> Float GL -> ASAC (with cross-company Cash GL balance check)
 */
export async function postApprovedCashierPaymentGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  paymentId: number,
  userId: number,
  options?: { openingFloatFallback?: Decimal; fxRate?: Decimal; memoPrefix?: string },
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'cashier_payment', paymentId)) return;

  const payDelegate = (tx as unknown as { cashierPayment?: { findUnique?: Function } }).cashierPayment;
  if (typeof payDelegate?.findUnique !== 'function') return;

  const payment = await tx.cashierPayment.findUnique({
    where: { id: paymentId },
    include: { currency: true, floatAccount: true },
  });
  if (!payment || !payment.currency) return;

  const amountDec = toDecimal(payment.amount);
  if (amountDec.lte(0)) return;
  const baseAmtDec = toDecimal(payment.baseAmount);
  const fxRate =
    options?.fxRate && options.fxRate.gt(0)
      ? options.fxRate
      : baseAmtDec.gt(0)
        ? baseAmtDec.div(amountDec)
        : new Decimal(1);

  const [cashierEmpGlId, targetOutletGlId] = await Promise.all([
    resolveEmployeeGlAccountId(tx, payment.cashierId),
    resolveOutletGlAccountId(tx, payment.toOutletId, payment.outletId),
  ]);

  const cashGl = await glAccounting.resolveGlAccount(
    {
      companyId: payment.companyId,
      explicitGlAccountId: cashierEmpGlId ?? payment.floatAccount?.glAccountId ?? null,
      mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
    },
    tx,
  );

  const openingMap = new Map<string, Decimal>();
  let fallbackFloat = options?.openingFloatFallback ?? new Decimal(0);
  if (fallbackFloat.lte(0) && payment.floatAccount) {
    const baseLim = toDecimal(payment.floatAccount.baseLimit ?? 0);
    const curBal = toDecimal(payment.floatAccount.currentBalance ?? 0);
    if (baseLim.gt(0)) {
      fallbackFloat = Decimal.max(baseLim, curBal.plus(amountDec));
    } else if (curBal.gt(0)) {
      fallbackFloat = curBal.plus(amountDec);
    }
  }
  if (fallbackFloat.gt(0)) {
    openingMap.set(`${cashGl.id}:${payment.currency.code.toUpperCase()}`, fallbackFloat);
  }

  await glAccounting.postJournalEntry({
    postingDate: payment.paymentDate || payment.docDate,
    companyId: payment.companyId,
    branchId: payment.branchId,
    outletId: payment.outletId,
    sourceEntityType: 'cashier_payment',
    sourceEntityId: payment.id,
    sourceDocNo: payment.docNo,
    memo: `${options?.memoPrefix || 'Assistant Cashier Payment'} ${payment.paymentVoucherNo} — ${payment.vendorName} (${payment.cashAdvanceType})`,
    userId,
    enforceCashGlBalance: true,
    checkCashGlAcrossCompanies: true,
    openingFallbackByGlCurrency: openingMap,
    lines: [
      {
        glAccountId: targetOutletGlId ?? undefined,
        mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
        currencyCode: payment.currency.code,
        exRate: fxRate,
        debitAmount: amountDec,
        outletId: payment.toOutletId ?? payment.outletId,
        cashierId: payment.cashierId,
        floatAccountId: payment.floatAccountId ?? null,
        description: `Payout to ${payment.vendorName} (${payment.paymentVoucherNo})`,
      },
      {
        glAccountId: cashGl.id,
        currencyCode: payment.currency.code,
        exRate: fxRate,
        creditAmount: amountDec,
        outletId: payment.outletId,
        cashierId: payment.cashierId,
        floatAccountId: payment.floatAccountId ?? null,
        description: `Cash disbursed from ${cashGl.code} (${payment.paymentVoucherNo})`,
      },
    ],
    tx,
  });
}

/**
 * 3. Main Cashier Payment (`main_cashier_payment`) — posts GL only when Approved.
 * Dr Target Outlet GL -> Operating Outlet GL -> 1210 Cashier Advance Clearing
 * Cr Main Cashier GL -> Float GL -> MCASH (with cross-company Cash GL balance check)
 */
export async function postApprovedMainCashierPaymentGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  paymentId: number,
  userId: number,
  options?: { openingFloatFallback?: Decimal; fxRate?: Decimal; memoPrefix?: string },
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'main_cashier_payment', paymentId)) return;

  const payDelegate = (tx as unknown as { mainCashierPayment?: { findUnique?: Function } }).mainCashierPayment;
  if (typeof payDelegate?.findUnique !== 'function') return;

  const payment = await tx.mainCashierPayment.findUnique({
    where: { id: paymentId },
    include: { currency: true, floatAccount: true },
  });
  if (!payment || !payment.currency) return;

  const amountDec = toDecimal(payment.amount);
  if (amountDec.lte(0)) return;
  const baseAmtDec = toDecimal(payment.baseAmount);
  const fxRate =
    options?.fxRate && options.fxRate.gt(0)
      ? options.fxRate
      : baseAmtDec.gt(0)
        ? baseAmtDec.div(amountDec)
        : new Decimal(1);

  const [mainCashierEmpGlId, targetOutletGlId] = await Promise.all([
    resolveEmployeeGlAccountId(tx, payment.cashierId ?? payment.floatAccount?.assignedEmployeeId),
    resolveOutletGlAccountId(tx, payment.toOutletId, payment.outletId),
  ]);

  const mainGl = await glAccounting.resolveGlAccount(
    {
      companyId: payment.companyId,
      explicitGlAccountId: mainCashierEmpGlId ?? payment.floatAccount?.glAccountId ?? null,
      mappingKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
    },
    tx,
  );

  const openingMap = new Map<string, Decimal>();
  let fallbackFloat = options?.openingFloatFallback ?? new Decimal(0);
  if (fallbackFloat.lte(0) && payment.floatAccount) {
    const baseLim = toDecimal(payment.floatAccount.baseLimit ?? 0);
    const curBal = toDecimal(payment.floatAccount.currentBalance ?? 0);
    if (baseLim.gt(0)) {
      fallbackFloat = Decimal.max(baseLim, curBal.plus(amountDec));
    } else if (curBal.gt(0)) {
      fallbackFloat = curBal.plus(amountDec);
    }
  }
  if (fallbackFloat.gt(0)) {
    openingMap.set(`${mainGl.id}:${payment.currency.code.toUpperCase()}`, fallbackFloat);
  }

  await glAccounting.postJournalEntry({
    postingDate: payment.paymentDate || payment.docDate,
    companyId: payment.companyId,
    branchId: payment.branchId,
    outletId: payment.outletId,
    sourceEntityType: 'main_cashier_payment',
    sourceEntityId: payment.id,
    sourceDocNo: payment.docNo,
    memo: `${options?.memoPrefix || 'Main Cashier Payment'} ${payment.paymentVoucherNo} — ${payment.vendorName} (${payment.cashAdvanceType})`,
    userId,
    enforceCashGlBalance: true,
    checkCashGlAcrossCompanies: true,
    openingFallbackByGlCurrency: openingMap,
    lines: [
      {
        glAccountId: targetOutletGlId ?? undefined,
        mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
        currencyCode: payment.currency.code,
        exRate: fxRate,
        debitAmount: amountDec,
        outletId: payment.toOutletId ?? payment.outletId,
        cashierId: payment.cashierId ?? null,
        floatAccountId: payment.floatAccountId ?? null,
        description: `Main Cashier Payout to ${payment.vendorName} (${payment.paymentVoucherNo})`,
      },
      {
        glAccountId: mainGl.id,
        currencyCode: payment.currency.code,
        exRate: fxRate,
        creditAmount: amountDec,
        outletId: payment.outletId,
        cashierId: payment.cashierId ?? null,
        floatAccountId: payment.floatAccountId ?? null,
        description: `Vault Cash Disbursed from ${mainGl.code} (${payment.paymentVoucherNo})`,
      },
    ],
    tx,
  });
}

/**
 * 4. Assistant Cashier Settlement (`cashier_settlement`) — posts GL only when Approved / Accepted.
 * Dr Cash in Transit (1015) / Cr From Cashier GL -> Float GL -> ASAC
 */
export async function postApprovedCashierSettlementGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  settlementId: number,
  userId: number,
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'cashier_settlement', settlementId)) return;

  const setDelegate = (tx as unknown as { cashierSettlement?: { findUnique?: Function } }).cashierSettlement;
  if (typeof setDelegate?.findUnique !== 'function') return;

  const settlement = await tx.cashierSettlement.findUnique({
    where: { id: settlementId },
    include: { lines: { include: { currency: true } }, floatAccount: true },
  });
  if (!settlement || !Array.isArray(settlement.lines) || settlement.lines.length === 0) return;

  const fromCashierGlId = await resolveEmployeeGlAccountId(tx, settlement.fromCashierId);
  const glLines: GlPostingLineInput[] = [];

  for (const l of settlement.lines) {
    const xfer = toDecimal(l.transferAmount);
    if (xfer.lte(0)) continue;
    const rate = toDecimal(l.exRate).gt(0) ? toDecimal(l.exRate) : new Decimal(1);
    const currencyCode = l.currency?.code || settlement.baseCurrencyCode || 'USD';
    glLines.push(
      {
        mappingKey: GL_MAPPING_KEYS.CASH_IN_TRANSIT,
        currencyCode,
        exRate: rate,
        debitAmount: xfer,
        cashierId: settlement.fromCashierId,
        floatAccountId: settlement.floatAccountId ?? null,
        description: `Cash Handover in Transit (${settlement.docNo}: ${settlement.fromCashierName} -> ${settlement.toCashierName})`,
      },
      {
        glAccountId: fromCashierGlId ?? settlement.floatAccount?.glAccountId ?? null,
        mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
        currencyCode,
        exRate: rate,
        creditAmount: xfer,
        cashierId: settlement.fromCashierId,
        floatAccountId: settlement.floatAccountId ?? null,
        description: `Cash Settled Out (${settlement.docNo}: ${settlement.fromCashierName})`,
      },
    );
  }

  if (glLines.length >= 2) {
    await glAccounting.postJournalEntry({
      postingDate: settlement.docDate,
      companyId: settlement.companyId,
      branchId: settlement.branchId,
      outletId: settlement.outletId,
      sourceEntityType: 'cashier_settlement',
      sourceEntityId: settlement.id,
      sourceDocNo: settlement.docNo,
      memo: `Cashier Settlement ${settlement.docNo} (${settlement.fromCashierName} -> ${settlement.toCashierName})`,
      userId,
      enforceCashGlBalance: true,
      checkCashGlAcrossCompanies: true,
      lines: glLines,
      tx,
    });
  }
}

/**
 * 5. Main Cash Collection Receipt (`main_cash_collection` / GL `cash_collection_receipt`) — posts GL only when Approved.
 * Linked Settlement: Dr Main Cashier GL -> MCASH [+ Dr/Cr 5190 Variance] / Cr 1015 Cash in Transit
 * Direct Receipt: Dr Main Cashier GL -> MCASH / Cr Outlet GL -> 1005 Outlet Cash Sales Clearing
 */
export async function postApprovedMainCashReceiptGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  receiptId: number,
  userId: number,
  receivingEmployeeIdOverride?: number | null,
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'cash_collection_receipt', receiptId)) return;

  const recDelegate = (tx as unknown as { cashCollectionReceipt?: { findUnique?: Function } })
    .cashCollectionReceipt;
  if (typeof recDelegate?.findUnique !== 'function') return;

  const receipt = await tx.cashCollectionReceipt.findUnique({
    where: { id: receiptId },
    include: {
      settlement: true,
      lines: { include: { currency: true } },
    },
  });
  if (!receipt || !Array.isArray(receipt.lines) || receipt.lines.length === 0) return;

  const isLinkedSettlement = Boolean(receipt.settlementId && receipt.settlement);
  const receivingMainCashierId =
    receipt.settlement?.toCashierId ?? receivingEmployeeIdOverride ?? null;

  const [mainCashierGlId, directOutletGlId] = await Promise.all([
    resolveEmployeeGlAccountId(tx, receivingMainCashierId),
    !isLinkedSettlement ? resolveOutletGlAccountId(tx, receipt.outletId) : Promise.resolve(null),
  ]);

  const glLines: GlPostingLineInput[] = [];
  for (const l of receipt.lines) {
    const recAmt = toDecimal(l.receiptAmount);
    const setAmt = toDecimal(l.settlementAmount);
    const diff = toDecimal(l.difference);
    const rate = toDecimal(l.exRate).gt(0) ? toDecimal(l.exRate) : new Decimal(1);
    const currencyCode = l.currency?.code || receipt.baseCurrencyCode || 'USD';

    if (recAmt.lte(0) && setAmt.lte(0)) continue;
    if (recAmt.gt(0)) {
      glLines.push({
        glAccountId: mainCashierGlId ?? undefined,
        mappingKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
        currencyCode,
        exRate: rate,
        debitAmount: recAmt,
        cashierId: receivingMainCashierId,
        description: `Main Cash Collection Receipt ${receipt.receiptVoucherNo}`,
      });
    }
    if (isLinkedSettlement) {
      const creditTransit = setAmt.gt(0) ? setAmt : recAmt;
      if (diff.abs().gt(0.009)) {
        if (diff.lt(0)) {
          glLines.push({
            mappingKey: GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE,
            currencyCode,
            exRate: rate,
            debitAmount: diff.abs(),
            description: `Receipt Shortage Variance (${receipt.receiptVoucherNo})`,
          });
        } else {
          glLines.push({
            mappingKey: GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE,
            currencyCode,
            exRate: rate,
            creditAmount: diff,
            description: `Receipt Overage Variance (${receipt.receiptVoucherNo})`,
          });
        }
      }
      if (creditTransit.gt(0)) {
        glLines.push({
          mappingKey: GL_MAPPING_KEYS.CASH_IN_TRANSIT,
          currencyCode,
          exRate: rate,
          creditAmount: creditTransit,
          description: `Clear Cash in Transit for ${receipt.settlement?.docNo || receipt.docNo}`,
        });
      }
    } else if (recAmt.gt(0)) {
      glLines.push({
        glAccountId: directOutletGlId ?? undefined,
        mappingKey: GL_MAPPING_KEYS.OUTLET_CASH_CLEARING,
        currencyCode,
        exRate: rate,
        creditAmount: recAmt,
        description: `Direct Vault Deposit Clearing (${receipt.receiptVoucherNo})`,
      });
    }
  }

  if (glLines.length >= 2) {
    await glAccounting.postJournalEntry({
      postingDate: receipt.receiptDate || receipt.docDate,
      companyId: receipt.companyId,
      branchId: receipt.branchId,
      outletId: receipt.outletId,
      sourceEntityType: 'cash_collection_receipt',
      sourceEntityId: receipt.id,
      sourceDocNo: receipt.docNo,
      memo: `Main Cash Collection Receipt ${receipt.receiptVoucherNo}${receipt.settlement ? ` (Settlement ${receipt.settlement.docNo})` : ''}`,
      userId,
      enforceCashGlBalance: isLinkedSettlement,
      checkCashGlAcrossCompanies: true,
      lines: glLines,
      tx,
    });
  }
}

/**
 * 6. Main Cashier Settlement (`main_cashier_settlement`) — posts GL only when Approved.
 * Dr Main Bank Account GL (selected To Bank GL -> BANK_MAIN_ACCOUNT) / Cr Main Cashier GL -> MCASH
 */
export async function postApprovedMainCashierSettlementGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  settlementId: number,
  userId: number,
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'main_cashier_settlement', settlementId)) return;

  const setDelegate = (tx as unknown as { mainCashierSettlement?: { findUnique?: Function } })
    .mainCashierSettlement;
  if (typeof setDelegate?.findUnique !== 'function') return;

  const settlement = await tx.mainCashierSettlement.findUnique({
    where: { id: settlementId },
    include: {
      lines: { include: { currency: true } },
      toBankAccount: true,
    },
  });
  if (!settlement || !Array.isArray(settlement.lines) || settlement.lines.length === 0) return;

  let toBankGlAccountId: number | null = settlement.toBankAccount?.glAccountId ?? null;
  let toBankAccountId: number | null = settlement.toBankAccountId ?? null;
  if (!toBankGlAccountId && settlement.toBankName?.trim()) {
    const bankDelegate = (tx as unknown as { bankAccount?: { findFirst?: Function } }).bankAccount;
    if (typeof bankDelegate?.findFirst === 'function') {
      const matchedBank = (await bankDelegate.findFirst({
        where: {
          OR: [
            { name: { equals: settlement.toBankName.trim(), mode: 'insensitive' } },
            { accountNo: { equals: settlement.toBankName.trim(), mode: 'insensitive' } },
          ],
          isActive: true,
        },
        select: { id: true, glAccountId: true },
      })) as { id: number; glAccountId: number | null } | null;
      if (matchedBank) {
        toBankAccountId = toBankAccountId ?? matchedBank.id;
        toBankGlAccountId = matchedBank.glAccountId ?? null;
      }
    }
  }

  const fromMainCashierGlId = await resolveEmployeeGlAccountId(tx, settlement.fromCashierId);
  const glLines: GlPostingLineInput[] = [];

  for (const l of settlement.lines) {
    const xfer = toDecimal(l.transferAmount);
    if (xfer.lte(0)) continue;
    const rate = toDecimal(l.exRate).gt(0) ? toDecimal(l.exRate) : new Decimal(1);
    const currencyCode = l.currency?.code || settlement.baseCurrencyCode || 'USD';
    glLines.push(
      {
        glAccountId: toBankGlAccountId ?? undefined,
        mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
        currencyCode,
        exRate: rate,
        debitAmount: xfer,
        cashierId: settlement.fromCashierId,
        bankAccountId: toBankAccountId,
        description: `Main Cashier Transfer to Bank (${settlement.docNo} -> ${settlement.toBankName})`,
      },
      {
        glAccountId: fromMainCashierGlId ?? undefined,
        mappingKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
        currencyCode,
        exRate: rate,
        creditAmount: xfer,
        cashierId: settlement.fromCashierId,
        description: `Main Vault Cash Settled to Bank (${settlement.docNo})`,
      },
    );
  }

  if (glLines.length >= 2) {
    await glAccounting.postJournalEntry({
      postingDate: settlement.docDate,
      companyId: settlement.companyId,
      branchId: settlement.branchId,
      outletId: settlement.outletId,
      sourceEntityType: 'main_cashier_settlement',
      sourceEntityId: settlement.id,
      sourceDocNo: settlement.docNo,
      memo: `Main Cashier Settlement ${settlement.docNo} (${settlement.fromCashierName} -> ${settlement.toBankName})`,
      userId,
      enforceCashGlBalance: true,
      checkCashGlAcrossCompanies: true,
      lines: glLines,
      tx,
    });
  }
}

/**
 * 7. Outlet Cash Sales - Bank Settlement / Carry Forward (`outlet_bank_deposit`) — posts GL only when Approved.
 * Supports Bank-to-Bank (`From Bank -> To Bank`), Outlet-Wise Bank Routing (`useOutletWiseBank`),
 * Deposit Control -> Bank, and Next-Day Carry Forward (`1018`), plus Bank Reconciliation staging.
 */
export async function postApprovedOutletBankDepositGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  bankDepositId: number,
  userId: number,
  actorEmployeeId?: number | null,
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'outlet_bank_deposit', bankDepositId)) return;

  const bdDelegate = (tx as unknown as { outletBankDeposit?: { findUnique?: Function } }).outletBankDeposit;
  if (typeof bdDelegate?.findUnique !== 'function') return;

  const bankDep = await tx.outletBankDeposit.findUnique({
    where: { id: bankDepositId },
    include: {
      currency: true,
      fromBankAccount: true,
      bankAccount: true,
      collectionItems: {
        include: {
          cashDeposit: {
            include: { fromOutlet: true, outlet: true },
          },
        },
      },
    },
  });
  if (!bankDep || !bankDep.currency) return;

  const isBank = bankDep.processFlowDecision === 'bank';
  const totalAmount = toDecimal(bankDep.settledAmount);
  if (totalAmount.lte(0)) return;
  const currencyCode = bankDep.currency.code;
  const resolvedFromBank = bankDep.fromBankAccount || null;
  const resolvedToBank = bankDep.bankAccount || null;
  const depositAccountName = bankDep.depositAccountName || resolvedToBank?.name || 'Corporate Bank';
  const fromBankAccountName = bankDep.fromBankAccountName || resolvedFromBank?.name || null;
  const bankRefNo = bankDep.depositBankRefNo;

  let glLines: GlPostingLineInput[] = [];

  if (isBank) {
    const creditSourceLine = (amt: Decimal, desc: string, outletTag?: number | null): GlPostingLineInput => ({
      glAccountId: resolvedFromBank?.glAccountId ?? null,
      mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
      currencyCode,
      creditAmount: amt,
      outletId: outletTag ?? bankDep.outletId,
      bankAccountId: resolvedFromBank?.id ?? null,
      description: desc,
    });

    if (bankDep.useOutletWiseBank && Array.isArray(bankDep.collectionItems) && bankDep.collectionItems.length > 0) {
      const bankAccDelegate = (tx as unknown as { bankAccount?: { findMany?: Function } }).bankAccount;
      const outletBanksList =
        typeof bankAccDelegate?.findMany === 'function'
          ? await tx.bankAccount.findMany({
              where: { isActive: true, outletId: { not: null } },
              include: { glAccount: true, outlet: true },
              orderBy: { id: 'asc' },
            })
          : [];
      const bankByOutletId = new Map<number, (typeof outletBanksList)[number]>();
      for (const ob of outletBanksList) {
        if (ob.outletId && !bankByOutletId.has(ob.outletId)) {
          bankByOutletId.set(ob.outletId, ob);
        }
      }

      const groupedByOutlet = new Map<
        number,
        { outletId: number; outletName: string; amount: Decimal; docs: string[] }
      >();
      for (const item of bankDep.collectionItems) {
        const setAmt = toDecimal(item.settledAmount);
        if (setAmt.lte(0)) continue;
        const ld = item.cashDeposit;
        const srcOutId = ld?.fromOutletId ?? ld?.outletId ?? bankDep.outletId ?? 0;
        const srcOutName = ld?.fromOutlet?.name || ld?.outlet?.name || `Outlet #${srcOutId}`;
        const bucket = groupedByOutlet.get(srcOutId) || {
          outletId: srcOutId,
          outletName: srcOutName,
          amount: new Decimal(0),
          docs: [],
        };
        bucket.amount = roundMoney(bucket.amount.plus(setAmt));
        bucket.docs.push(item.collectionDocNo);
        groupedByOutlet.set(srcOutId, bucket);
      }

      for (const grp of groupedByOutlet.values()) {
        const targetBank = bankByOutletId.get(grp.outletId) || resolvedToBank || null;
        glLines.push({
          glAccountId: targetBank?.glAccountId ?? null,
          mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
          currencyCode,
          debitAmount: grp.amount,
          outletId: grp.outletId || bankDep.outletId,
          bankAccountId: targetBank?.id ?? null,
          description: `Outlet Bank Settlement → ${targetBank?.name || depositAccountName} (${grp.outletName}: ${grp.docs.join(', ')}, Ref: ${bankRefNo})`,
        });
        glLines.push(
          creditSourceLine(
            grp.amount,
            resolvedFromBank
              ? `Bank Transfer Out from ${resolvedFromBank.name} for ${grp.outletName} (${bankDep.docNo})`
              : `Clear Deposit Control for ${grp.outletName} Bank Settlement (${bankDep.docNo})`,
            grp.outletId || bankDep.outletId,
          ),
        );
      }
    } else {
      glLines = [
        {
          glAccountId: resolvedToBank?.glAccountId ?? null,
          mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
          currencyCode,
          debitAmount: totalAmount,
          outletId: resolvedToBank?.outletId ?? bankDep.outletId,
          bankAccountId: resolvedToBank?.id ?? bankDep.bankAccountId ?? null,
          description: `Bank Deposit to ${depositAccountName} (Ref: ${bankRefNo})`,
        },
        creditSourceLine(
          totalAmount,
          resolvedFromBank
            ? `Bank Settlement Transfer Out from ${resolvedFromBank.name} (${bankDep.docNo})`
            : `Clear Deposit Control for Bank Settlement ${bankDep.docNo}`,
          bankDep.outletId,
        ),
      ];
    }
  } else {
    const carryCashierGlId = await resolveEmployeeGlAccountId(tx, actorEmployeeId ?? null);
    glLines = [
      {
        mappingKey: GL_MAPPING_KEYS.NEXT_DAY_VAULT_FLOAT,
        currencyCode,
        debitAmount: totalAmount,
        description: `Carry Forward Next Day Opening Vault (${bankDep.docNo})`,
      },
      {
        glAccountId: carryCashierGlId ?? undefined,
        mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
        currencyCode,
        creditAmount: totalAmount,
        description: `Outlet Cash Carried Forward (${bankDep.docNo})`,
      },
    ];
  }

  if (glLines.length >= 2) {
    const statusLabel = isBank ? 'Completed Deposit' : 'Carried Forward';
    const postedJe = await glAccounting.postJournalEntry({
      postingDate: bankDep.depositDate || bankDep.docDate,
      companyId: bankDep.companyId,
      branchId: bankDep.branchId,
      outletId: bankDep.outletId,
      sourceEntityType: 'outlet_bank_deposit',
      sourceEntityId: bankDep.id,
      sourceDocNo: bankDep.docNo,
      memo: `${statusLabel} ${bankDep.docNo} (${fromBankAccountName ? `${fromBankAccountName} → ` : ''}${depositAccountName})`,
      userId,
      enforceCashGlBalance: !isBank,
      checkCashGlAcrossCompanies: !isBank,
      lines: glLines,
      tx,
    });
    if (postedJe?.lines?.length && typeof (tx.outletBankDeposit as { update?: Function })?.update === 'function') {
      await tx.outletBankDeposit.update({
        where: { id: bankDep.id },
        data: {
          glAccounting: postedJe.lines.map((l) => ({
            account: l.account,
            code: l.code,
            type: l.type,
            amount: l.amount,
            currency: l.currency,
            entryNo: postedJe.entry.entryNo,
          })) as Prisma.InputJsonValue,
        },
      });
    }
  }

  // Create Bank Reconciliation staging row once Bank Deposit is approved (idempotent)
  if (isBank && bankDep.outletId) {
    const brecDelegate = (tx as unknown as { bankReconciliation?: { findFirst?: Function; create?: Function } })
      .bankReconciliation;
    if (typeof brecDelegate?.create === 'function') {
      const existingBrec =
        typeof brecDelegate.findFirst === 'function'
          ? await brecDelegate.findFirst({ where: { bankDepositId: bankDep.id }, select: { id: true } })
          : null;
      if (!existingBrec) {
        const brecSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
        await tx.bankReconciliation.create({
          data: {
            docCode: `BREC-${new Date().getUTCFullYear()}-${brecSuffix}`,
            companyId: bankDep.companyId,
            branchId: bankDep.branchId,
            outletId: bankDep.outletId,
            bankDepositId: bankDep.id,
            depositBankRefNo: bankDep.depositBankRefNo,
            depositDate: bankDep.depositDate,
            settledAmount: bankDep.settledAmount,
            currencyId: bankDep.currencyId,
            depositBankName: depositAccountName,
            statementAmount: toPrismaDecimal(0),
            variance: toPrismaDecimal(totalAmount.negated()),
            status: 'Pending Statement Match',
            matchingMethod: 'Awaiting Bank Statement',
            createUserId: userId,
            updateUserId: userId,
          },
        });
      }
    }
  }
}

/**
 * 8. Cashier Payout Reimbursement (`payout_reimbursement` / GL `cashier_payout_reimbursement`) —
 * finalizes source vouchers, replenishes funded imprest float (baseLimit > 0), and posts GL only when Approved.
 */
export async function finalizeAndPostApprovedPayoutReimbursementGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  reimbursementId: number,
  userId: number,
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'cashier_payout_reimbursement', reimbursementId)) return;

  const reimbDelegate = (tx as unknown as { cashierPayoutReimbursement?: { findUnique?: Function } })
    .cashierPayoutReimbursement;
  if (typeof reimbDelegate?.findUnique !== 'function') return;

  const reimb = await tx.cashierPayoutReimbursement.findUnique({
    where: { id: reimbursementId },
    include: { items: true },
  });
  if (!reimb || !Array.isArray(reimb.items) || reimb.items.length === 0) return;

  const glLines: GlPostingLineInput[] = [];

  for (const item of reimb.items) {
    const settleDec = toDecimal(item.settleAmount);
    if (settleDec.lte(0)) continue;

    let floatAccountId: number | null = null;
    let targetOutletGlId: number | null = null;
    let cashierGlId: number | null = null;

    if (item.sourceTable === 'cashier_payment') {
      const p = await tx.cashierPayment.findUnique({ where: { id: item.sourcePaymentId } });
      if (p) {
        floatAccountId = p.floatAccountId;
        [targetOutletGlId, cashierGlId] = await Promise.all([
          resolveOutletGlAccountId(tx, p.toOutletId, p.outletId),
          resolveEmployeeGlAccountId(tx, p.cashierId),
        ]);
        if (!p.isReimbursed) {
          const nextTotalReimb = roundMoney(toDecimal(p.reimbursedAmount || 0).plus(settleDec));
          const isFullyReimbursed = nextTotalReimb.gte(toDecimal(p.amount).minus(0.009));
          await tx.cashierPayment.updateMany({
            where: { id: p.id, isReimbursed: false },
            data: {
              isReimbursed: isFullyReimbursed,
              reimbursedAmount: toPrismaDecimal(nextTotalReimb),
              reimbursementId: reimb.id,
              ...(isFullyReimbursed ? { approvalStatus: 'Reimbursed' } : {}),
              updateUserId: userId,
            },
          });
        }
      }
    } else if (item.sourceTable === 'main_cashier_payment') {
      const p = await tx.mainCashierPayment.findUnique({ where: { id: item.sourcePaymentId } });
      if (p) {
        floatAccountId = p.floatAccountId;
        [targetOutletGlId, cashierGlId] = await Promise.all([
          resolveOutletGlAccountId(tx, p.toOutletId, p.outletId),
          resolveEmployeeGlAccountId(tx, p.cashierId),
        ]);
        if (!p.isReimbursed) {
          const nextTotalReimb = roundMoney(toDecimal(p.reimbursedAmount || 0).plus(settleDec));
          const isFullyReimbursed = nextTotalReimb.gte(toDecimal(p.amount).minus(0.009));
          await tx.mainCashierPayment.updateMany({
            where: { id: p.id, isReimbursed: false },
            data: {
              isReimbursed: isFullyReimbursed,
              reimbursedAmount: toPrismaDecimal(nextTotalReimb),
              reimbursementId: reimb.id,
              ...(isFullyReimbursed ? { approvalStatus: 'Reimbursed' } : {}),
              updateUserId: userId,
            },
          });
        }
      }
    }

    let floatGlAccountId: number | null = null;
    let actualFloatReplenish = new Decimal(0);
    if (floatAccountId && tx.floatAccount?.findUnique) {
      const existingFloat = await tx.floatAccount.findUnique({ where: { id: floatAccountId } });
      floatGlAccountId = existingFloat?.glAccountId ?? null;
      if (existingFloat) {
        const baseLim = toDecimal(existingFloat.baseLimit ?? 0);
        const curBal = toDecimal(existingFloat.currentBalance ?? 0);
        const maxReplenish = baseLim.gt(0) ? Decimal.max(0, baseLim.minus(curBal)) : new Decimal(0);
        actualFloatReplenish = roundMoney(Decimal.min(settleDec, maxReplenish));
        if (actualFloatReplenish.gt(0) && tx.floatAccount?.update) {
          await tx.floatAccount.update({
            where: { id: floatAccountId },
            data: {
              currentBalance: { increment: toPrismaDecimal(actualFloatReplenish) },
              updateUserId: userId,
            },
          });
        }
      }
    }

    if (item.sourceTable === 'cashier_payment' || item.sourceTable === 'main_cashier_payment') {
      const targetCashMapping =
        item.sourceTable === 'main_cashier_payment'
          ? GL_MAPPING_KEYS.MAIN_CASHIER_CASH
          : GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH;
      const salesCashDepositPortion = roundMoney(settleDec.minus(actualFloatReplenish));
      if (salesCashDepositPortion.gt(0)) {
        glLines.push(
          {
            glAccountId: reimb.glAccountId ?? undefined,
            mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
            currencyCode: item.currencyCode,
            debitAmount: salesCashDepositPortion,
            bankAccountId: reimb.bankAccountId ?? null,
            description: `Payout Reimbursement Deposit via ${reimb.bankAccountName} (${item.paymentDocNo})`,
          },
          {
            glAccountId: targetOutletGlId ?? undefined,
            mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
            currencyCode: item.currencyCode,
            creditAmount: salesCashDepositPortion,
            floatAccountId,
            description: `Clear Reimbursed Cashier Payout Voucher (${item.paymentDocNo})`,
          },
        );
      }
      if (actualFloatReplenish.gt(0)) {
        glLines.push(
          {
            glAccountId: cashierGlId ?? floatGlAccountId,
            mappingKey: targetCashMapping,
            currencyCode: item.currencyCode,
            debitAmount: actualFloatReplenish,
            floatAccountId,
            description: `Imprest Float Replenishment (${item.paymentDocNo})`,
          },
          {
            glAccountId: targetOutletGlId ?? undefined,
            mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
            currencyCode: item.currencyCode,
            creditAmount: actualFloatReplenish,
            floatAccountId,
            description: `Clear Imprest Float Payout Voucher (${item.paymentDocNo})`,
          },
        );
      }
    } else if (item.sourceTable === 'float_reimbursement') {
      const fr = await tx.floatReimbursement.findUnique({
        where: { id: item.sourcePaymentId },
        include: { bankAccount: true, floatAccount: true },
      });
      if (fr && !fr.isPayoutReimbursed) {
        const nextTotalReimb = roundMoney(toDecimal(fr.reimbursedAmount || 0).plus(settleDec));
        const isFullyReimbursed = nextTotalReimb.gte(toDecimal(fr.reimburseAmount).minus(0.009));
        await tx.floatReimbursement.updateMany({
          where: { id: fr.id, isPayoutReimbursed: false },
          data: {
            reimbursedAmount: toPrismaDecimal(nextTotalReimb),
            isPayoutReimbursed: isFullyReimbursed,
            updateUserId: userId,
          },
        });
      }
      const sourceCreditGlId =
        fr?.bankAccount?.glAccountId ?? fr?.floatAccount?.glAccountId ?? null;
      glLines.push(
        {
          glAccountId: reimb.glAccountId ?? undefined,
          mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
          currencyCode: item.currencyCode,
          debitAmount: settleDec,
          bankAccountId: reimb.bankAccountId ?? null,
          description: `Direct Petty Cash Payout Reimbursement via ${reimb.bankAccountName} (${item.paymentDocNo})`,
        },
        {
          ...(sourceCreditGlId
            ? { glAccountId: sourceCreditGlId }
            : { mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT }),
          currencyCode: item.currencyCode,
          creditAmount: settleDec,
          bankAccountId: fr?.bankAccountId ?? null,
          floatAccountId: fr?.floatAccountId ?? null,
          description: `Settle Direct Petty Cash Float Reimbursement (${item.paymentDocNo})`,
        },
      );
    } else if (item.sourceTable === 'cashier_settlement') {
      glLines.push(
        {
          glAccountId: reimb.glAccountId ?? undefined,
          mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
          currencyCode: item.currencyCode,
          debitAmount: settleDec,
          bankAccountId: reimb.bankAccountId ?? null,
          description: `Cashier Settlement Reimbursement (${item.paymentDocNo})`,
        },
        {
          mappingKey: GL_MAPPING_KEYS.CASH_IN_TRANSIT,
          currencyCode: item.currencyCode,
          creditAmount: settleDec,
          description: `Clear Cash in Transit via Reimbursement (${item.paymentDocNo})`,
        },
      );
    } else {
      glLines.push(
        {
          glAccountId: reimb.glAccountId ?? undefined,
          mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
          currencyCode: item.currencyCode,
          debitAmount: settleDec,
          bankAccountId: reimb.bankAccountId ?? null,
          description: `Main Settlement Reimbursement (${item.paymentDocNo})`,
        },
        {
          mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
          currencyCode: item.currencyCode,
          creditAmount: settleDec,
          description: `Clear Deposit Control via Reimbursement (${item.paymentDocNo})`,
        },
      );
    }
  }

  if (glLines.length >= 2) {
    await glAccounting.postJournalEntry({
      postingDate: reimb.docDate,
      companyId: reimb.companyId,
      branchId: reimb.branchId,
      sourceEntityType: 'cashier_payout_reimbursement',
      sourceEntityId: reimb.id,
      sourceDocNo: reimb.docNo,
      memo: `Cashier Payout Reimbursement ${reimb.docNo} (${reimb.items.length} item(s) via ${reimb.bankAccountName})`,
      userId,
      enforceCashGlBalance: false,
      lines: glLines,
      tx,
    });
  }
}

/**
 * 9. Petty Cash Advance Payment (`petty_cash_advance_payment`) — posts GL only when Approved.
 * Dr Employee Petty Cash Advance (1220) / Cr Float GL or Bank Main Account or Petty Cash Float (1020)
 */
export async function postApprovedPettyCashAdvanceGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  advanceId: number,
  userId: number,
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'petty_cash_advance_payment', advanceId)) return;

  const advDelegate = (tx as unknown as { pettyCashAdvance?: { findUnique?: Function } }).pettyCashAdvance;
  if (typeof advDelegate?.findUnique !== 'function') return;

  const adv = await tx.pettyCashAdvance.findUnique({
    where: { id: advanceId },
    include: { currency: true, floatAccount: true },
  });
  if (!adv || !adv.currency) return;

  const amtDec = toDecimal(adv.amountPaid);
  if (amtDec.lte(0)) return;
  const rate = toDecimal(adv.exRate).gt(0) ? toDecimal(adv.exRate) : new Decimal(1);
  const isBankMode = String(adv.paymentType || '').toLowerCase().includes('bank');

  await glAccounting.postJournalEntry({
    postingDate: adv.docDate,
    documentDate: adv.docDate,
    companyId: adv.companyId,
    branchId: adv.branchId,
    outletId: adv.outletId,
    sourceEntityType: 'petty_cash_advance_payment',
    sourceEntityId: adv.id,
    sourceDocNo: adv.docNo,
    sourceEventKey: `petty_cash_advance_payment:${adv.id}:POST`,
    memo: `Petty Cash Advance Payment ${adv.docNo} (${adv.requesterName})`,
    userId,
    enforceCashGlBalance: false,
    lines: [
      {
        mappingKey: GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
        currencyCode: adv.currency.code,
        exRate: rate,
        debitAmount: amtDec,
        branchId: adv.branchId,
        outletId: adv.outletId,
        departmentId: adv.departmentId,
        description: `Employee Petty Cash Advance issued to ${adv.requesterName} (${adv.docNo})`,
      },
      {
        ...(adv.floatAccount?.glAccountId
          ? { glAccountId: adv.floatAccount.glAccountId }
          : {
              mappingKey: isBankMode
                ? GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT
                : GL_MAPPING_KEYS.PETTY_CASH_FLOAT,
            }),
        currencyCode: adv.currency.code,
        exRate: rate,
        creditAmount: amtDec,
        branchId: adv.branchId,
        outletId: adv.outletId,
        floatAccountId: adv.floatAccountId || null,
        description: `Disbursement from ${adv.bankOrCashAccount} for ${adv.docNo}`,
      },
    ],
    tx,
  });
}

/**
 * 10. Petty Cash Return (`petty_cash_return`) — posts GL only when Approved.
 * Dr Bank / Float GL / Petty Cash Float (1020) / Cr Employee Petty Cash Advance (1220)
 */
export async function postApprovedPettyCashReturnGl(
  tx: Prisma.TransactionClient,
  glAccounting: GlAccountingService | undefined,
  returnId: number,
  userId: number,
): Promise<void> {
  if (!glAccounting) return;
  if (await hasActivePostedJournal(tx, 'petty_cash_return', returnId)) return;

  const retDelegate = (tx as unknown as { pettyCashReturn?: { findUnique?: Function } }).pettyCashReturn;
  if (typeof retDelegate?.findUnique !== 'function') return;

  const ret = await tx.pettyCashReturn.findUnique({
    where: { id: returnId },
    include: { currency: true, advance: { include: { floatAccount: true } } },
  });
  if (!ret || !ret.currency) return;

  const amtDec = toDecimal(ret.returnAmount);
  if (amtDec.lte(0)) return;
  const rate = toDecimal(ret.exRate).gt(0) ? toDecimal(ret.exRate) : new Decimal(1);
  const isBankReturn = String(ret.receiptType || '').toLowerCase().includes('bank');
  const retFloat = ret.advance?.floatAccount ?? null;

  await glAccounting.postJournalEntry({
    postingDate: ret.docDate,
    documentDate: ret.docDate,
    companyId: ret.companyId,
    branchId: ret.branchId,
    outletId: ret.outletId,
    sourceEntityType: 'petty_cash_return',
    sourceEntityId: ret.id,
    sourceDocNo: ret.docNo,
    sourceEventKey: `petty_cash_return:${ret.id}:POST`,
    memo: `Petty Cash Unused Return ${ret.docNo} (${ret.requesterName})`,
    userId,
    enforceCashGlBalance: false,
    lines: [
      {
        ...(isBankReturn
          ? { mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT }
          : retFloat?.glAccountId
            ? { glAccountId: retFloat.glAccountId }
            : { mappingKey: GL_MAPPING_KEYS.PETTY_CASH_FLOAT }),
        currencyCode: ret.currency.code,
        exRate: rate,
        debitAmount: amtDec,
        branchId: ret.branchId,
        outletId: ret.outletId,
        floatAccountId: retFloat?.id || null,
        description: `Unused Petty Cash returned to ${ret.bankOrCashAccount} (${ret.docNo})`,
      },
      {
        mappingKey: GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
        currencyCode: ret.currency.code,
        exRate: rate,
        creditAmount: amtDec,
        branchId: ret.branchId,
        outletId: ret.outletId,
        departmentId: ret.departmentId,
        description: `Clear Employee Advance via Return Receipt ${ret.docNo}`,
      },
    ],
    tx,
  });
}
