import {
  Body,
  Controller,
  Delete,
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
import { ApprovalsService } from './approvals.service';
import {
  ApprovalCancelDto,
  ApprovalDecisionDto,
  BatchApprovalDecisionDto,
  SaveApprovalStageDto,
  SaveApprovalTemplateDto,
  SimulateApprovalDto,
} from './dto/approvals.dto';

@ApiTags('Governance & SAP B1 Multi-Stage Approvals')
@ApiBearerAuth('JWT-auth')
@Controller('approvals')
export class ApprovalsController {
  constructor(private readonly service: ApprovalsService) {}

  @Get('queue')
  @ApiOperation({ summary: 'SAP B1 Approval Decision Report: actionable pending approvals across all governed modules' })
  getQueue(
    @CurrentUser() user: AuthenticatedUser,
    @Query('type') type?: string,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
    @Query('mineOnly') mineOnly?: string,
    @Query('search') search?: string,
  ) {
    return this.service.getQueue(
      user,
      type,
      companyId ? Number(companyId) : undefined,
      outletId,
      mineOnly === 'true',
      search,
    );
  }

  @Get('status-report')
  @ApiOperation({ summary: 'SAP B1 Approval Status Report: full lifecycle tracker across Pending, Approved, Rejected, Clarification, and Cancelled requests' })
  getStatusReport(
    @CurrentUser() user: AuthenticatedUser,
    @Query('status') status?: string,
    @Query('type') type?: string,
    @Query('originatorId') originatorId?: string,
    @Query('templateId') templateId?: string,
    @Query('mineOriginated') mineOriginated?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('search') search?: string,
    @Query('companyId') companyId?: string,
    @Query('outletId') outletId?: string,
  ) {
    return this.service.getStatusReport(user, {
      status,
      type,
      originatorId: originatorId ? Number(originatorId) : undefined,
      templateId: templateId ? Number(templateId) : undefined,
      mineOriginated: mineOriginated === 'true',
      fromDate,
      toDate,
      search,
      companyId: companyId ? Number(companyId) : undefined,
      outletId,
    });
  }

  @Post('batch-decide')
  @ApiOperation({ summary: 'SAP B1 Batch Decision Update: submit multiple approval/rejection/rework decisions at once' })
  batchDecide(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: BatchApprovalDecisionDto,
  ) {
    return this.service.batchDecide(user, dto);
  }

  @Post('simulate')
  @RequirePermission('approvals', 'read')
  @ApiOperation({ summary: 'SAP B1 Approval Procedure Simulator: dry-run evaluate which template and stage chain would trigger' })
  simulate(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SimulateApprovalDto,
  ) {
    return this.service.simulateApproval(user, dto);
  }

  @Get(':id/document-preview')
  @ApiOperation({ summary: 'Rich live source-document preview for any governed approval instance (all 16 transaction types + master data)' })
  getDocumentPreview(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.getDocumentPreview(user, id);
  }

  @Post(':id/decide')
  @ApiOperation({ summary: 'Approve, return for clarification, or reject an approval workflow instance' })
  decide(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApprovalDecisionDto,
  ) {
    return this.service.decide(user, id, dto);
  }

  @Post(':id/cancel')
  @ApiOperation({ summary: 'SAP B1 Cancel Approval Request: withdraw a pending approval request and revert source document to Draft' })
  cancelRequest(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApprovalCancelDto,
  ) {
    return this.service.cancelApprovalRequest(user, id, dto?.reason);
  }

  @Post(':id/restore')
  @ApiOperation({ summary: 'SAP B1 Restore to Draft: reopen a rejected or cancelled approval document as Draft for resubmission' })
  restoreRequest(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.restoreApprovalRequest(user, id);
  }

  @Get('stages')
  @RequirePermission('approvals', 'read')
  @ApiOperation({ summary: 'List configured SAP B1 approval stages and authorizer signing limits' })
  listStages() {
    return this.service.listStages();
  }

  @Post('stages')
  @RequirePermission('approvals', 'create')
  @ApiOperation({ summary: 'Create an approval stage' })
  createStage(@CurrentUser() user: AuthenticatedUser, @Body() dto: SaveApprovalStageDto) {
    return this.service.saveStage(user, dto);
  }

  @Patch('stages/:id')
  @RequirePermission('approvals', 'update')
  @ApiOperation({ summary: 'Update an approval stage' })
  updateStage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SaveApprovalStageDto,
  ) {
    return this.service.saveStage(user, dto, id);
  }

  @Delete('stages/:id')
  @RequirePermission('approvals', 'delete')
  @ApiOperation({ summary: 'Delete an approval stage' })
  deleteStage(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.deleteStage(user, id);
  }

  @Get('templates')
  @RequirePermission('approvals', 'read')
  @ApiOperation({ summary: 'List configured SAP B1 multi-stage approval templates and conditional terms' })
  listTemplates() {
    return this.service.listTemplates();
  }

  @Post('templates')
  @RequirePermission('approvals', 'create')
  @ApiOperation({ summary: 'Create an approval template' })
  createTemplate(@CurrentUser() user: AuthenticatedUser, @Body() dto: SaveApprovalTemplateDto) {
    return this.service.saveTemplate(user, dto);
  }

  @Patch('templates/:id')
  @RequirePermission('approvals', 'update')
  @ApiOperation({ summary: 'Update an approval template' })
  updateTemplate(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SaveApprovalTemplateDto,
  ) {
    return this.service.saveTemplate(user, dto, id);
  }

  @Delete('templates/:id')
  @RequirePermission('approvals', 'delete')
  @ApiOperation({ summary: 'Delete an approval template' })
  deleteTemplate(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.deleteTemplate(user, id);
  }
}
