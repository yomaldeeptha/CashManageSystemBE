import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class StageApproverInputDto {
  @Type(() => Number)
  @IsInt()
  userId!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  maxLimit!: number;
}

export class SaveApprovalStageDto {
  @IsString()
  @IsNotEmpty()
  code!: string;

  @IsString()
  @IsNotEmpty()
  name!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  noOfApproval = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  noOfReject = 1;

  @IsOptional()
  @IsString()
  description?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StageApproverInputDto)
  users!: StageApproverInputDto[];
}

export class TemplateStageInputDto {
  @Type(() => Number)
  @IsInt()
  stageId!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  order!: number;
}

export class TemplateOriginatorInputDto {
  @Type(() => Number)
  @IsInt()
  userId!: number;
}

export class TemplateTermInputDto {
  @IsString()
  @IsNotEmpty()
  field!: string;

  @IsString()
  @IsNotEmpty()
  operator!: string;

  @IsString()
  value!: string;

  @IsOptional()
  @IsString()
  description?: string;
}

export class SaveApprovalTemplateDto {
  @IsString()
  @IsNotEmpty()
  code!: string;

  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  status?: number;

  /** SAP B1 Terms Mode: "always" (Unconditional) or "conditional" (When the Following Applies) */
  @IsOptional()
  @IsIn(['always', 'conditional'])
  termMode?: 'always' | 'conditional';

  /** SAP B1 Multi-Term Combination Logic: "AND" (All conditions) or "OR" (Any condition) */
  @IsOptional()
  @IsIn(['AND', 'OR'])
  termLogic?: 'AND' | 'OR';

  /** SAP B1 "Active When Updating Documents" flag */
  @IsOptional()
  @IsBoolean()
  triggerOnUpdate?: boolean;

  @IsObject()
  documents!: Record<string, boolean>;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TemplateStageInputDto)
  stages!: TemplateStageInputDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TemplateOriginatorInputDto)
  originators?: TemplateOriginatorInputDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TemplateTermInputDto)
  terms?: TemplateTermInputDto[];
}

export class ApprovalDecisionDto {
  @IsIn(['approve', 'clarify', 'hold', 'reject'])
  decision!: 'approve' | 'clarify' | 'hold' | 'reject';

  @IsOptional()
  @IsString()
  comment?: string;
}

export class BatchDecisionItemDto {
  @Type(() => Number)
  @IsInt()
  instanceId!: number;

  @IsIn(['approve', 'clarify', 'hold', 'reject'])
  decision!: 'approve' | 'clarify' | 'hold' | 'reject';

  @IsOptional()
  @IsString()
  comment?: string;
}

export class BatchApprovalDecisionDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BatchDecisionItemDto)
  decisions!: BatchDecisionItemDto[];
}

export class ApprovalCancelDto {
  @IsOptional()
  @IsString()
  reason?: string;
}

export class SimulateApprovalDto {
  @IsString()
  @IsNotEmpty()
  documentKey!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  originatorUserId?: number;

  @Type(() => Number)
  @IsNumber()
  amountBase!: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  varianceBase?: number;

  @IsOptional()
  @IsString()
  department?: string;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  iouAgeDays?: number;

  @IsOptional()
  @IsBoolean()
  isUpdate?: boolean;
}
