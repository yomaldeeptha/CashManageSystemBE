import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RequirePermission } from '../common/decorators/auth.decorators';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { CashDepositService } from './cash-deposit.service';
import {
  CreateCashDepositDto,
  CreateCashierPaymentDto,
  CreateCashierSettlementDto,
  CreateCollectionReceiptDto,
  CreateMainCashierSettlementDto,
  CreateOutletBankDepositDto,
  CreatePayoutReimbursementDto,
  ExecuteDepositControlReconciliationDto,
  ImportBankStatementDto,
  UpsertGlMappingDto,
} from './dto/cash-deposit.dto';
import { ApprovalDecisionDto } from '../approvals/dto/approvals.dto';

@ApiTags('Process 01 — Cash Collection & Treasury Handover')
@ApiBearerAuth('JWT-auth')
@Controller()
export class CashDepositController {
  constructor(private readonly service: CashDepositService) { }

  // ---- Screen 01: Outlet Cash Collection ----
  @Get('cash-deposits/pending-envelopes')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List pending Security Envelopes from daily outlet shift/day-end closings' })
  listPendingEnvelopes(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
  ) {
    return this.service.listPendingEnvelopes(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
    });
  }

  @Get('cash-deposit/balance-in-hand')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'Get real-time cashier balance in hand by currency, cashier, and level' })
  getBalanceInHand(
    @CurrentUser() user: AuthenticatedUser,
    @Query('currency') currency?: string,
    @Query('companyId') companyId?: string,
    @Query('floatAccountId') floatAccountId?: string,
    @Query('cashierLevel') cashierLevel?: string,
    @Query('cashierId') cashierId?: string,
    @Query('cashierName') cashierName?: string,
  ) {
    return this.service.getBalanceInHand(user, {
      currency,
      companyId: companyId ? Number(companyId) : undefined,
      floatAccountId: floatAccountId ? Number(floatAccountId) : undefined,
      cashierLevel,
      cashierId: cashierId ? Number(cashierId) : undefined,
      cashierName,
    });
  }

  @Get('cash-deposits')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List Outlet Cash Collection slips (scoped & paginated)' })
  listDeposits(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listDeposits(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
      status,
      search,
      page: page ? Number(page) : 1,
      limit: limit ? Number(limit) : 100,
    });
  }

  @Get('cash-deposits/:id')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'Get a single Outlet Cash Collection slip with lines, denominations, and audit trail' })
  getDeposit(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.getDeposit(user, id);
  }

  @Post('cash-deposits')
  @RequirePermission('cashDeposit', 'create')
  @ApiOperation({ summary: 'Create a new Outlet Cash Collection slip with server-side FX & difference validation' })
  createDeposit(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateCashDepositDto) {
    return this.service.createDeposit(user, dto);
  }

  @Patch('cash-deposits/:id')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Update a Draft or Rejected Outlet Cash Collection slip in place' })
  updateDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateCashDepositDto,
  ) {
    return this.service.updateDeposit(user, id, dto);
  }

  @Post('cash-deposits/:id/submit')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Submit a Draft/Rejected Cash Collection slip into the multi-stage approval workflow' })
  submitDeposit(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.submitDeposit(user, id);
  }

  @Post('cash-deposits/:id/approve')
  @RequirePermission('cashDeposit', 'approve')
  @ApiOperation({ summary: 'Approve current approval stage of a Cash Collection slip' })
  approveDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { comment?: string },
  ) {
    return this.service.decideDeposit(user, id, { decision: 'approve', comment: body?.comment });
  }

  @Post('cash-deposits/:id/reject')
  @RequirePermission('cashDeposit', 'approve')
  @ApiOperation({ summary: 'Return/reject a Cash Collection slip with mandatory reason' })
  rejectDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { reason?: string; comment?: string },
  ) {
    return this.service.decideDeposit(user, id, {
      decision: 'reject',
      comment: body?.reason || body?.comment,
    });
  }

  @Post('cash-deposits/:id/decide')
  @RequirePermission('cashDeposit', 'approve')
  decideDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApprovalDecisionDto,
  ) {
    return this.service.decideDeposit(user, id, dto);
  }

  @Post('cash-deposits/:id/cancel')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Cancel a Draft/Submitted/Rejected Cash Collection slip with audit trail' })
  cancelDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() body?: { reason?: string },
  ) {
    return this.service.cancelDeposit(user, id, body?.reason);
  }

  @Post('cash-deposits/:id/post')
  @RequirePermission('cashDeposit', 'approve')
  @ApiOperation({ summary: 'Post an Approved Cash Collection slip to General Ledger' })
  postDeposit(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.postDeposit(user, id);
  }

  @Post('cash-deposits/:id/reverse')
  @RequirePermission('cashDeposit', 'unblock')
  @ApiOperation({ summary: 'Reverse a Posted Cash Collection slip with mandatory audit trail' })
  reverseDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() body?: { reason?: string },
  ) {
    return this.service.reverseDeposit(user, id, body?.reason);
  }
  // ---- Screen 02 & 07: Consolidated Cashier Payment & Main Cashier Payment ----
  @Get('cash-deposit/payments/consolidated')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List consolidated Assistant & Main Cashier Payments with cashierLevel & pending filters' })
  listConsolidatedPayments(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('cashierLevel') cashierLevel?: string,
    @Query('pendingOnly') pendingOnly?: string,
    @Query('status') status?: string,
    @Query('type') type?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listConsolidatedPayments(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
      cashierLevel,
      pendingOnly: pendingOnly === 'true',
      status,
      type,
      search,
    });
  }

  @Get('cash-deposit/payments')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List Cashier Payment / Spending Vouchers' })
  listPayments(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('status') status?: string,
    @Query('type') type?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listCashierPayments(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
      status,
      type,
      search,
    });
  }

  @Post('cash-deposit/payments')
  @RequirePermission('cashDeposit', 'create')
  @ApiOperation({ summary: 'Record Cashier Payment Voucher and deduct float balance atomically' })
  createPayment(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateCashierPaymentDto) {
    return this.service.createCashierPayment(user, dto);
  }

  @Patch('cash-deposit/payments/:id')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Update Assistant Cashier Payment Voucher (Draft/Submitted only)' })
  updatePayment(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateCashierPaymentDto,
  ) {
    return this.service.updateCashierPayment(user, id, dto);
  }

  // ---- Screen 03 & 04: Cashier Settlement & Pending Queue ----
  @Get('cash-deposit/settlements/auto-load')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({
    summary:
      'Auto-load currency-wise Opening Balance, Collection, and Cash Out for a Cashier Settlement by From Cashier and Date Range',
  })
  getSettlementAutoLoad(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('fromCashierId') fromCashierId?: string,
    @Query('fromCashier') fromCashier?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('cashierLevel') cashierLevel?: string,
  ) {
    return this.service.getSettlementAutoLoad(user, {
      companyId: companyId ? Number(companyId) : undefined,
      fromCashierId: fromCashierId ? Number(fromCashierId) : undefined,
      fromCashier,
      fromDate,
      toDate,
      cashierLevel,
    });
  }

  @Get('cash-deposit/settlements')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({
    summary:
      'List Cashier Settlements (pass pendingOnly=true for Screen 04 Queue or pendingCollectionOnly=true for Main Cash Collection)',
  })
  listSettlements(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('status') status?: string,
    @Query('pendingOnly') pendingOnly?: string,
    @Query('pendingCollectionOnly') pendingCollectionOnly?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listSettlements(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
      status,
      pendingOnly: pendingOnly === 'true',
      pendingCollectionOnly: pendingCollectionOnly === 'true',
      search,
    });
  }

  @Get('cash-deposit/settlements/:id')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'Get a single Cashier Settlement with currency lines and denominations' })
  getSettlementById(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.getSettlementById(user, id);
  }

  @Post('cash-deposit/settlements')
  @RequirePermission('cashDeposit', 'create')
  @ApiOperation({ summary: 'Create a Cashier Settlement' })
  createSettlement(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateCashierSettlementDto,
  ) {
    return this.service.createSettlement(user, dto);
  }

  @Post('cash-deposit/settlements/:id/accept')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Accept and settle a pending Cashier Settlement from Screen 04 Queue' })
  acceptSettlement(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.acceptSettlement(user, id);
  }

  // ---- Cashier Payout Reimbursement ----
  @Get('cash-deposit/payout-reimbursements/pending')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List pending (un-reimbursed) Cashier Payout Advances within a date range' })
  listPendingPayouts(
    @CurrentUser() user: AuthenticatedUser,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('companyId') companyId?: string,
    @Query('reimbursementType') reimbursementType?: string,
  ) {
    return this.service.listPendingPayoutsForReimbursement(user, {
      fromDate,
      toDate,
      companyId: companyId ? Number(companyId) : undefined,
      reimbursementType,
    });
  }

  @Get('cash-deposit/payout-reimbursements')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List completed Cashier Payout Reimbursements' })
  listPayoutReimbursements(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listPayoutReimbursements(user, {
      companyId: companyId ? Number(companyId) : undefined,
      search,
    });
  }

  @Post('cash-deposit/payout-reimbursements')
  @RequirePermission('cashDeposit', 'create')
  @ApiOperation({ summary: 'Settle selected Cashier Payout Advances by transferring to Main Bank Account' })
  createPayoutReimbursement(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreatePayoutReimbursementDto,
  ) {
    return this.service.createPayoutReimbursement(user, dto);
  }

  // ---- Screen 05: Main Cash Collection Receipt ----
  @Get('cash-deposit/receipts')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List Main Cashier Cash Collection Registry' })
  listReceipts(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listReceipts(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
      search,
    });
  }

  @Post('cash-deposit/receipts')
  @RequirePermission('cashDeposit', 'create')
  @ApiOperation({ summary: 'Post a Main Cash Collection Official Receipt with server-calculated variance' })
  createReceipt(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateCollectionReceiptDto,
  ) {
    return this.service.createReceipt(user, dto);
  }

  // ---- Screen 07: Main Cashier Payment ----
  @Get('cash-deposit/main-payments')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List Main Cashier Payments (Screen 07)' })
  listMainPayments(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('pendingOnly') pendingOnly?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listMainCashierPayments(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
      pendingOnly: pendingOnly === 'true',
      search,
    });
  }

  @Post('cash-deposit/main-payments')
  @RequirePermission('cashDeposit', 'create')
  @ApiOperation({ summary: 'Create Main Cashier Payment (Screen 07)' })
  createMainPayment(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateCashierPaymentDto,
  ) {
    return this.service.saveMainCashierPayment(user, dto);
  }

  @Patch('cash-deposit/main-payments/:id')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Update Main Cashier Payment (Screen 07)' })
  updateMainPayment(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateCashierPaymentDto,
  ) {
    return this.service.saveMainCashierPayment(user, dto, id);
  }

  // ---- Screen 08: Main Cashier Settlement ----
  @Get('cash-deposit/main-settlements')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List Main Cashier Settlements to Bank (Screen 08)' })
  listMainSettlements(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listMainCashierSettlements(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
      status,
      search,
    });
  }

  @Post('cash-deposit/main-settlements')
  @RequirePermission('cashDeposit', 'create')
  @ApiOperation({ summary: 'Create Main Cashier Settlement (Draft or Submitted)' })
  createMainSettlement(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateMainCashierSettlementDto,
  ) {
    return this.service.saveMainCashierSettlement(user, dto);
  }

  @Patch('cash-deposit/main-settlements/:id')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Update Main Cashier Settlement (Screen 08)' })
  updateMainSettlement(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateMainCashierSettlementDto,
  ) {
    return this.service.saveMainCashierSettlement(user, dto, id);
  }

  // ---- Screen 06: Outlet Cash Sales – Bank Settlement ----
  @Get('cash-deposit/bank-deposits/unsettled')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'Retrieve unsettled Cash Collection slips within a date range for Bank Settlement' })
  listUnsettledCollections(
    @CurrentUser() user: AuthenticatedUser,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
  ) {
    return this.service.listUnsettledCollections(user, {
      fromDate,
      toDate,
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
    });
  }

  @Get('cash-deposit/bank-deposits')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List Outlet Cash Sales – Bank Settlements' })
  listBankDeposits(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listBankDeposits(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
      search,
    });
  }

  @Post('cash-deposit/bank-deposits')
  @RequirePermission('cashDeposit', 'create')
  @ApiOperation({ summary: 'Post Outlet Cash Sales – Bank Settlement or Carry Forward with per-line settled amounts' })
  createBankDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateOutletBankDepositDto,
  ) {
    return this.service.createBankDeposit(user, dto);
  }

  // ---- Tab 9: Bank Reconciliation – Deposit Control Account ----
  @Get('cash-deposit/deposit-reconciliation/transactions')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'Load unreconciled Receive (Incoming) and Pay (Outgoing) Deposit Control Account transactions' })
  getDepositControlTransactions(
    @CurrentUser() user: AuthenticatedUser,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('companyId') companyId?: string,
    @Query('accountName') accountName?: string,
  ) {
    return this.service.getDepositControlTransactions(user, {
      fromDate,
      toDate,
      companyId: companyId ? Number(companyId) : undefined,
      accountName,
    });
  }

  @Post('cash-deposit/deposit-reconciliation/reconcile')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Reconcile selected Receive and Pay Deposit Control Account transactions atomically' })
  executeDepositControlReconciliation(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ExecuteDepositControlReconciliationDto,
  ) {
    return this.service.executeDepositControlReconciliation(user, dto);
  }

  @Get('cash-deposit/deposit-reconciliation/document')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'View full document details and GL entries for a reconciliation line item' })
  getDepositControlDocument(
    @CurrentUser() user: AuthenticatedUser,
    @Query('sourceType') sourceType: string,
    @Query('sourceId', ParseIntPipe) sourceId: number,
  ) {
    return this.service.getDepositControlDocument(user, sourceType, sourceId);
  }

  @Get('cash-deposit/settlement-control-report')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({
    summary:
      'As-of-date Cash Settlement Control Report: Pending Bank Settlement - Assistant Cashier On-Hand - Main Cashier On-Hand - Pending Reimbursement = 0',
  })
  getSettlementControlReport(
    @CurrentUser() user: AuthenticatedUser,
    @Query('toDate') toDate?: string,
    @Query('companyId') companyId?: string,
    @Query('includePending') includePending?: string,
  ) {
    return this.service.getSettlementControlReport(user, {
      toDate,
      companyId: companyId ? Number(companyId) : undefined,
      includePending: includePending === undefined ? true : includePending === 'true' || includePending === '1',
    });
  }

  @Get('cash-deposit/deposit-reconciliation/history')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List completed Deposit Control Account reconciliation batches' })
  listDepositControlHistory(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
  ) {
    return this.service.listDepositControlHistory(user, {
      companyId: companyId ? Number(companyId) : undefined,
    });
  }

  // ---- Legacy Bank Statement Auto-Match Reconciliation ----
  @Get('cash-deposit/bank-reconciliations')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List Outlet Bank Deposit Reconciliations' })
  listBankRecons(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listBankReconciliations(user, {
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
      status,
      search,
    });
  }

  @Post('cash-deposit/bank-reconciliations/import')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Import bank statement rows and auto-match against bank deposits' })
  importStatements(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ImportBankStatementDto,
  ) {
    return this.service.importBankStatements(user, dto);
  }

  // ---- Standard Accounting: GL Trial Balance, Journals, Balances & Account Determination ----
  @Get('cash-deposit/gl/trial-balance')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'Get Standard Accounting GL Trial Balance with per-currency cash/control balances' })
  getGlTrialBalance(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ) {
    return this.service.getGlTrialBalance(user, {
      companyId: companyId ? Number(companyId) : undefined,
      fromDate,
      toDate,
    });
  }

  @Get('cash-deposit/gl/journals')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List posted Double-Entry GL Journal Entries for Cash Collection transactions' })
  listGlJournalEntries(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('sourceEntityType') sourceEntityType?: string,
    @Query('sourceEntityId') sourceEntityId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listGlJournalEntries(user, {
      companyId: companyId ? Number(companyId) : undefined,
      sourceEntityType,
      sourceEntityId: sourceEntityId ? Number(sourceEntityId) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('cash-deposit/gl/balance')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'Get real-time GL account balance by glAccountId or standard mappingKey and currency' })
  getGlBalance(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('glAccountId') glAccountId?: string,
    @Query('mappingKey') mappingKey?: string,
    @Query('currency') currency?: string,
  ) {
    return this.service.getGlBalance(user, {
      companyId: companyId ? Number(companyId) : undefined,
      glAccountId: glAccountId ? Number(glAccountId) : undefined,
      mappingKey,
      currency,
    });
  }

  @Get('cash-deposit/gl/mappings')
  @RequirePermission('cashDeposit', 'read')
  @ApiOperation({ summary: 'List Standard Accounting GL Account Determination mappings' })
  listGlMappings(@Query('companyId') companyId?: string) {
    return this.service.listGlMappings(companyId ? Number(companyId) : undefined);
  }

  @Post('cash-deposit/gl/mappings')
  @RequirePermission('cashDeposit', 'update')
  @ApiOperation({ summary: 'Update a Standard Accounting GL Account Determination mapping' })
  upsertGlMapping(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpsertGlMappingDto) {
    return this.service.upsertGlMapping(user, dto);
  }
}
