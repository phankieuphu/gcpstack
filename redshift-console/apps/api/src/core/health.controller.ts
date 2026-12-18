import { Controller, Get, Inject } from '@nestjs/common';
import { PrismaClient } from '@redshift-console/database';
import { Public } from '../auth/decorators';
import { AppError } from '../common/errors';
import { PRISMA } from './tokens';

@Controller('health')
export class HealthController {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  @Public()
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Public()
  @Get('ready')
  async ready() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { status: 'ready' };
    } catch {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'The database is unavailable.', { retryable: true });
    }
  }
}
