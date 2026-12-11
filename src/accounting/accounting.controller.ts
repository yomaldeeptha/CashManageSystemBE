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
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { AccountingService } from './accounting.service';
import {
  CreateFiscalYearPeriodsDto,
  CreateOpeningBalanceBatchDto,
  JournalActionReasonDto,
  PeriodStatusChangeDto,
  SaveCoaAccountDto,
  SaveManualJournalDto,
  UpsertDeterminationRuleDto,
} from './dto/accounting.dto';

@ApiTags('General Ledger, Journals & Trial Balance (SAP B1 Accounting)')
@ApiBearerAuth('JWT-auth')
@Controller('accounting')
export class AccountingController {
  constructor(private readonly service: AccountingService) {}

  // ==========================================================================
  // 1. CHART OF ACCOUNTS (COA)
  // ==========================================================================

  @Get('coa')
  @ApiOperation({ summary: 'List Chart of Accounts with hierarchy and live ledger opening/period/closing balances' })
  listCoa(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('accountType') accountType?: string,
    @Query('status') status?: 'all' | 'active' | 'inactive',
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listCoa(user, {
      companyId: companyId ? Number(companyId) : undefined,
      accountType,
      status,
      fromDate,
      toDate,
      search,
    });
  }

  @Post('coa')
  @ApiOperation({ summary: 'Create a new Chart of Accounts entry' })
  createCoaAccount(@CurrentUser() user: AuthenticatedUser, @Body() dto: SaveCoaAccountDto) {
    return this.service.createCoaAccount(user, dto);
  }

  @Patch('coa/:id')
  @ApiOperation({ summary: 'Update an existing Chart of Accounts entry (post-usage invariants enforced)' })
  updateCoaAccount(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SaveCoaAccountDto,
  ) {
    return this.service.updateCoaAccount(user, id, dto);
  }

  @Patch('coa/:id/toggle-status')
  @ApiOperation({ summary: 'Soft activate or deactivate a Chart of Accounts entry' })
  toggleCoaStatus(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.toggleCoaStatus(user, id);
  }

  // ==========================================================================
  // 2. ACCOUNT DETERMINATION & POSTING RULES
  // ==========================================================================

  @Get('determination')
  @ApiOperation({ summary: 'List Account Determination posting rules and missing required mappings' })
  listDetermination(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
  ) {
    return this.service.listDeterminationRules(
      user,
      companyId ? Number(companyId) : undefined,
    );
  }

  @Post('determination')
  @ApiOperation({ summary: 'Configure or update an Account Determination posting rule' })
  upsertDetermination(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpsertDeterminationRuleDto,
  ) {
    return this.service.upsertDeterminationRule(user, dto);
  }

  @Get('determination/preview')
  @ApiOperation({ summary: 'Dry-run preview resolved Debit and Credit GL accounts for a document type' })
  previewDetermination(
    @CurrentUser() user: AuthenticatedUser,
    @Query('sourceDocType') sourceDocType: string,
    @Query('companyId') companyId?: string,
  ) {
    return this.service.previewDetermination(user, {
      sourceDocType,
      companyId: companyId ? Number(companyId) : undefined,
    });
  }

  // ==========================================================================
  // 3. JOURNAL ENTRIES (MANUAL + SYSTEM)
  // ==========================================================================

  @Get('journals')
  @ApiOperation({ summary: 'List General Ledger Journal Entries with filters and pagination' })
  listJournals(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('branchId') branchId?: string,
    @Query('status') status?: string,
    @Query('sourceEntityType') sourceEntityType?: string,
    @Query('isManual') isManual?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listJournals(user, {
      companyId: companyId ? Number(companyId) : undefined,
      branchId: branchId ? Number(branchId) : undefined,
      status,
      sourceEntityType,
      isManual: isManual === 'true' ? true : isManual === 'false' ? false : undefined,
      fromDate,
      toDate,
      search,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('journals/:id')
  @ApiOperation({ summary: 'Get full Journal Entry detail, lines, related reversal, and audit trail' })
  getJournal(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.getJournalById(user, id);
  }

  @Post('journals')
  @ApiOperation({ summary: 'Create a Draft Manual Journal Entry' })
  createManualJournal(@CurrentUser() user: AuthenticatedUser, @Body() dto: SaveManualJournalDto) {
    return this.service.createManualJournal(user, dto);
  }

  @Patch('journals/:id')
  @ApiOperation({ summary: 'Edit a Draft Manual Journal Entry (posted journals are immutable)' })
  updateManualJournal(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SaveManualJournalDto,
  ) {
    return this.service.updateManualJournal(user, id, dto);
  }

  @Get('journals/:id/preview')
  @ApiOperation({ summary: 'Dry-run validation and posting preview for a Manual Journal Entry' })
  previewManualJournal(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.previewManualJournal(user, id);
  }

  @Post('journals/:id/submit')
  @ApiOperation({ summary: 'Submit a balanced Draft Manual Journal for approval' })
  submitManualJournal(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.submitManualJournal(user, id);
  }

  @Post('journals/:id/approve')
  @ApiOperation({ summary: 'Approve a pending Manual Journal Entry' })
  approveManualJournal(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: JournalActionReasonDto,
  ) {
    return this.service.approveManualJournal(user, id, dto);
  }

  @Post('journals/:id/reject')
  @ApiOperation({ summary: 'Reject a pending Manual Journal Entry with mandatory reason' })
  rejectManualJournal(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: JournalActionReasonDto,
  ) {
    return this.service.rejectManualJournal(user, id, dto);
  }

  @Post('journals/:id/post')
  @ApiOperation({ summary: 'Post an Approved Manual Journal Entry to the immutable General Ledger' })
  postManualJournal(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.postManualJournal(user, id);
  }

  @Post('journals/:id/reverse')
  @ApiOperation({ summary: 'Reverse a Posted Journal Entry by creating a linked equal-and-opposite reversal journal' })
  reverseJournal(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: JournalActionReasonDto,
  ) {
    return this.service.reverseJournal(user, id, dto);
  }

  @Post('journals/:id/duplicate')
  @ApiOperation({ summary: 'Duplicate an existing Journal Entry into a new Draft Manual Journal' })
  duplicateJournal(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.duplicateManualJournal(user, id);
  }

  // ==========================================================================
  // 4. GENERAL LEDGER & TRIAL BALANCE
  // ==========================================================================

  @Get('general-ledger')
  @ApiOperation({ summary: 'Account-wise General Ledger transactions and running balances from posted journal lines' })
  getGeneralLedger(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('branchId') branchId?: string,
    @Query('outletId') outletId?: string,
    @Query('glAccountId') glAccountId?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('sourceEntityType') sourceEntityType?: string,
    @Query('sourceDocNo') sourceDocNo?: string,
    @Query('currencyCode') currencyCode?: string,
    @Query('cashierId') cashierId?: string,
    @Query('departmentId') departmentId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.getGeneralLedger(user, {
      companyId: companyId ? Number(companyId) : undefined,
      branchId: branchId ? Number(branchId) : undefined,
      outletId: outletId ? Number(outletId) : undefined,
      glAccountId: glAccountId ? Number(glAccountId) : undefined,
      fromDate,
      toDate,
      sourceEntityType,
      sourceDocNo,
      currencyCode,
      cashierId: cashierId ? Number(cashierId) : undefined,
      departmentId: departmentId ? Number(departmentId) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('trial-balance')
  @ApiOperation({ summary: 'Ledger-derived 6-column SAP B1 Trial Balance (Opening, Period, Closing Dr/Cr)' })
  getTrialBalance(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('branchId') branchId?: string,
    @Query('outletId') outletId?: string,
    @Query('fiscalYear') fiscalYear?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('fromAccountCode') fromAccountCode?: string,
    @Query('toAccountCode') toAccountCode?: string,
    @Query('accountType') accountType?: string,
    @Query('accountStatus') accountStatus?: 'all' | 'active' | 'inactive',
    @Query('includeZeroBalances') includeZeroBalances?: string,
    @Query('includeYearEndClosing') includeYearEndClosing?: string,
  ) {
    return this.service.getTrialBalance(user, {
      companyId: companyId ? Number(companyId) : undefined,
      branchId: branchId ? Number(branchId) : undefined,
      outletId: outletId ? Number(outletId) : undefined,
      fiscalYear: fiscalYear ? Number(fiscalYear) : undefined,
      fromDate,
      toDate,
      fromAccountCode,
      toAccountCode,
      accountType,
      accountStatus,
      includeZeroBalances: includeZeroBalances === 'false' ? false : true,
      includeYearEndClosing: includeYearEndClosing === 'false' ? false : true,
    });
  }

  // ==========================================================================
  // 5. ACCOUNTING PERIODS
  // ==========================================================================

  @Get('periods')
  @ApiOperation({ summary: 'List Accounting Periods by company and fiscal year' })
  listPeriods(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
    @Query('fiscalYear') fiscalYear?: string,
  ) {
    return this.service.listPeriods(user, {
      companyId: companyId ? Number(companyId) : undefined,
      fiscalYear: fiscalYear ? Number(fiscalYear) : undefined,
    });
  }

  @Post('periods/generate')
  @ApiOperation({ summary: 'Generate 12 monthly Open Accounting Periods for a company & fiscal year' })
  createFiscalYearPeriods(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateFiscalYearPeriodsDto,
  ) {
    return this.service.createFiscalYearPeriods(user, dto);
  }

  @Post('periods/:id/close')
  @ApiOperation({ summary: 'Close an Accounting Period (requires Finance/Controller authority & reason)' })
  closePeriod(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PeriodStatusChangeDto,
  ) {
    return this.service.closePeriod(user, id, dto);
  }

  @Post('periods/:id/reopen')
  @ApiOperation({ summary: 'Reopen a Closed Accounting Period (audited, Controller/Admin only)' })
  reopenPeriod(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PeriodStatusChangeDto,
  ) {
    return this.service.reopenPeriod(user, id, dto);
  }

  // ==========================================================================
  // 6. CONTROLLED OPENING BALANCE MIGRATION
  // ==========================================================================

  @Get('opening-balances')
  @ApiOperation({ summary: 'List staged, approved, and posted Opening Balance migration batches' })
  listOpeningBatches(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
  ) {
    return this.service.listOpeningBatches(user, companyId ? Number(companyId) : undefined);
  }

  @Post('opening-balances')
  @ApiOperation({ summary: 'Stage and validate a new Opening Balance batch (debit = credit, valid accounts)' })
  createOpeningBatch(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateOpeningBalanceBatchDto,
  ) {
    return this.service.createOpeningBatch(user, dto);
  }

  @Post('opening-balances/:id/approve')
  @ApiOperation({ summary: 'Finance approval for a validated Opening Balance batch' })
  approveOpeningBatch(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.approveOpeningBatch(user, id);
  }

  @Post('opening-balances/:id/post')
  @ApiOperation({ summary: 'Post an approved Opening Balance batch to the General Ledger (idempotent)' })
  postOpeningBatch(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.postOpeningBatch(user, id);
  }

  // ==========================================================================
  // 7. OPERATIONAL-TO-GL RECONCILIATION WORKSPACE
  // ==========================================================================

  @Get('reconciliation')
  @ApiOperation({ summary: 'Compare operational cash/bank/advance subledgers to GL control accounts and inspect unposted/failed posting events' })
  getReconciliation(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
  ) {
    return this.service.getReconciliation(user, companyId ? Number(companyId) : undefined);
  }
}
