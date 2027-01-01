import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createNestApp } from './bootstrap';

async function bootstrap(): Promise<void> {
  const app = await createNestApp();
  app.enableShutdownHooks();
  const configService = app.get(ConfigService);
  const port = configService.get<number>('PORT') || 4000;
  await app.listen(port, '0.0.0.0');
  const logger = new Logger('Bootstrap');
  logger.log(`BNF Connect CMS API running on http://0.0.0.0:${port}/api/v1`);
  const isProduction = configService.get<string>('NODE_ENV') === 'production';
  if (!isProduction || configService.get<string>('ENABLE_SWAGGER') === 'true') {
    logger.log(`Swagger OpenAPI documentation available at http://localhost:${port}/api/docs`);
  }
}

void bootstrap();
