import { Global, Module } from '@nestjs/common';
import { ExchangeRateResolverService } from './exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from './number-series-generator.service';
import { GlAccountingService } from './gl-accounting.service';

@Global()
@Module({
  providers: [ExchangeRateResolverService, NumberSeriesGeneratorService, GlAccountingService],
  exports: [ExchangeRateResolverService, NumberSeriesGeneratorService, GlAccountingService],
})
export class CommonServicesModule {}
