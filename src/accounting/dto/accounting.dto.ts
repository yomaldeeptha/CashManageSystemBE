import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class SaveCoaAccountDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  companyId?: number | null;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  parentAccountId?: number | null;

  @IsOptional()
  @IsBoolean()
  isHeader?: boolean;

  @IsIn(['Asset', 'Liability', 'Equity', 'Revenue', 'Expense'])
  accountType!: 'Asset' | 'Liability' | 'Equity' | 'Revenue' | 'Expense';

  @IsOptional()
  @IsString()
  @MaxLength(60)
  accountSubType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  category?: string;

  @IsIn(['Debit', 'Credit'])
  normalBalance!: 'Debit' | 'Credit';

  @IsOptional()
  @IsBoolean()
  isControlAccount?: boolean;

  @IsOptional()
  @IsBoolean()
  isCashBank?: boolean;

  @IsOptional()
  @IsBoolean()
  isBankAccount?: boolean;

  @IsOptional()
  @IsBoolean()
  isReconciliationAccount?: boolean;

  @IsOptional()
  @IsBoolean()
  isReimbursementAccount?: boolean;

  @IsOptional()
  @IsBoolean()
  allowManualPosting?: boolean;

  @IsOptional()
  @IsBoolean()
  allowNegativeBalance?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  currencyCode?: string | null;

  @IsOptional()
  @IsString()
  effectiveFrom?: string | null;

  @IsOptional()
  @IsString()
  effectiveTo?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpsertDeterminationRuleDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  companyId?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number | null;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  mappingKey!: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  sourceDocType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  eventType?: string;

  @IsOptional()
  @IsIn(['Debit', 'Credit', 'Both'])
  debitOrCredit?: 'Debit' | 'Credit' | 'Both';

  @Type(() => Number)
  @IsInt()
  glAccountId!: number;

  @IsOptional()
  @IsBoolean()
  allowManualOverride?: boolean;

  @IsOptional()
  @IsString()
  effectiveFrom?: string | null;

  @IsOptional()
  @IsString()
  effectiveTo?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  description?: string;
}

export class ManualJournalLineDto {
  @Type(() => Number)
  @IsInt()
  glAccountId!: number;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  currencyCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  exRate?: number;

  @IsOptional()
  @IsString()
  rateDate?: string;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  debitAmount!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  creditAmount!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  outletId?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  departmentId?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  costCenter?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  cashierId?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  floatAccountId?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  bankAccountId?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  sourceLineRef?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  description?: string;
}

export class SaveManualJournalDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  entryNo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  seriesId?: string;

  @Type(() => Number)
  @IsInt()
  companyId!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  outletId?: number | null;

  @IsString()
  @IsNotEmpty()
  postingDate!: string;

  @IsOptional()
  @IsString()
  documentDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  externalRef?: string;

  @IsString()
  @IsNotEmpty()
  memo!: string;

  @IsOptional()
  @IsBoolean()
  isYearEndClosing?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  version?: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ManualJournalLineDto)
  lines!: ManualJournalLineDto[];
}

export class JournalActionReasonDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;

  @IsOptional()
  @IsString()
  postingDate?: string;
}

export class CreateFiscalYearPeriodsDto {
  @Type(() => Number)
  @IsInt()
  companyId!: number;

  @Type(() => Number)
  @IsInt()
  @Min(2000)
  fiscalYear!: number;
}

export class PeriodStatusChangeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

export class OpeningBalanceLineInputDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  accountCode!: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  currencyCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  exRate?: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  debitAmount!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  creditAmount!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  outletId?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  departmentId?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  narration?: string;
}

export class CreateOpeningBalanceBatchDto {
  @Type(() => Number)
  @IsInt()
  companyId!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  batchCode?: string;

  @IsString()
  @IsNotEmpty()
  asOfDate!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  sourceFileName?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OpeningBalanceLineInputDto)
  lines!: OpeningBalanceLineInputDto[];
}
