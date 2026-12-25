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
import { NumberSeriesService } from './number-series.service';
import { SaveFormMasterDto, SaveNumberSeriesDto } from './dto/number-series.dto';

@ApiTags('Number Series & Form Master')
@ApiBearerAuth('JWT-auth')
@Controller()
export class NumberSeriesController {
  constructor(private readonly service: NumberSeriesService) {}

  @Get('number-series')
  @ApiOperation({ summary: 'List configured document number series (optionally filtered by formId / branchId)' })
  listSeries(
    @Query('formId') formId?: string,
    @Query('branchId') branchId?: string,
    @Query('activeOnly') activeOnly?: string,
  ) {
    return this.service.listSeries({
      formId: formId?.trim() || undefined,
      branchId: branchId ? Number(branchId) : undefined,
      activeOnly: activeOnly === 'true' || activeOnly === '1',
    });
  }

  @Get('number-series/by-form/:formId')
  @ApiOperation({ summary: 'Get active number series (auto + manual) and live preview numbers for a document formId' })
  listSeriesByForm(
    @Param('formId') formId: string,
    @Query('branchId') branchId?: string,
  ) {
    return this.service.listSeriesByForm(
      formId,
      branchId ? Number(branchId) : undefined,
    );
  }

  @Post('number-series/ensure-manual')
  @RequirePermission('masterData', 'create')
  @ApiOperation({ summary: 'Provision a Manual number series for every active transactional Form Master that lacks one' })
  ensureManualSeries(@CurrentUser() actor: AuthenticatedUser) {
    return this.service.ensureManualSeriesForAllForms(actor);
  }

  @Post('number-series')
  @RequirePermission('masterData', 'create')
  @ApiOperation({ summary: 'Create a new document number series' })
  createSeries(@CurrentUser() actor: AuthenticatedUser, @Body() dto: SaveNumberSeriesDto) {
    return this.service.createSeries(actor, dto);
  }

  @Patch('number-series/:id')
  @RequirePermission('masterData', 'update')
  @ApiOperation({ summary: 'Update a document number series' })
  updateSeries(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SaveNumberSeriesDto,
  ) {
    return this.service.updateSeries(actor, id, dto);
  }

  @Delete('number-series/:id')
  @RequirePermission('masterData', 'delete')
  @ApiOperation({ summary: 'Delete an unlocked document number series' })
  deleteSeries(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.deleteSeries(actor, id);
  }

  @Patch('number-series/:id/lock')
  @RequirePermission('masterData', 'update')
  @ApiOperation({ summary: 'Lock or unlock a document number series' })
  toggleLock(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.toggleLock(actor, id);
  }

  @Patch('number-series/:id/default')
  @RequirePermission('masterData', 'update')
  @ApiOperation({ summary: 'Set a number series as default for its Form ID' })
  setDefault(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.setDefault(actor, id);
  }

  @Post('number-series/:id/next')
  @RequirePermission('masterData', 'update')
  @ApiOperation({ summary: 'Atomically allocate and increment the next document number' })
  incrementNext(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.service.incrementNext(actor, id);
  }

  @Get('form-masters')
  @ApiOperation({ summary: 'List all registered Form Masters' })
  listFormMasters() {
    return this.service.listFormMasters();
  }

  @Post('form-masters')
  @RequirePermission('masterData', 'create')
  @ApiOperation({ summary: 'Create or update a Form Master record' })
  saveFormMaster(@CurrentUser() actor: AuthenticatedUser, @Body() dto: SaveFormMasterDto) {
    return this.service.saveFormMaster(actor, dto);
  }
}
