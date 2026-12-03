import {
  ArgumentsHost,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AllExceptionsFilter } from './all-exceptions.filter';

function createMockHost() {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
    }),
  } as unknown as ArgumentsHost;
  return { host, status, json };
}

describe('AllExceptionsFilter', () => {
  let filter: AllExceptionsFilter;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    filter = new AllExceptionsFilter();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('formats string HttpException payload', () => {
    const { host, status, json } = createMockHost();
    filter.catch(new HttpException('Custom forbidden', HttpStatus.FORBIDDEN), host);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'Custom forbidden',
    });
  });

  it('formats class-validator array messages into structured field errors', () => {
    const { host, status, json } = createMockHost();
    filter.catch(
      new BadRequestException({
        message: ['amount must be a positive number', 'currencyCode should not be empty'],
      }),
      host,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'Validation failed',
      errors: [
        { field: 'amount', message: 'amount must be a positive number' },
        { field: 'currencyCode', message: 'currencyCode should not be empty' },
      ],
    });
  });

  it('preserves explicit custom errors array on HttpException', () => {
    const { host, status, json } = createMockHost();
    filter.catch(
      new BadRequestException({
        message: 'Line validation failed',
        errors: [{ field: 'lines[0].amount', message: 'Cannot exceed float' }],
      }),
      host,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'Line validation failed',
      errors: [{ field: 'lines[0].amount', message: 'Cannot exceed float' }],
    });
  });

  it.each([
    ['P2002', { target: ['docNo'] }, 409, 'A record with duplicate docNo already exists.'],
    ['P2003', { field_name: 'outletId' }, 409, 'Operation violates relational reference (outletId). Record may be in use or reference an invalid parent.'],
    ['P2003', {}, 409, 'Operation violates a relational foreign key reference.'],
    ['P2025', {}, 404, 'Requested record was not found.'],
    ['P2024', {}, 503, 'Database connection pool is temporarily busy. Please try again.'],
    ['P2028', {}, 503, 'Database transaction timed out under load. Please try saving again.'],
    ['P2034', {}, 409, 'Concurrent update conflict detected. Please refresh and try again.'],
    ['P2000', {}, 400, 'One or more field values exceed the maximum allowed length.'],
    ['P2011', {}, 400, 'A required field was missing when saving to the database.'],
    ['P2020', {}, 400, 'One or more numeric values exceed the allowed database range.'],
    ['P2999', {}, 400, 'Database request could not be processed.'],
  ])('maps PrismaClientKnownRequestError %s to HTTP %i', (code, meta, expectedStatus, expectedMsg) => {
    const { host, status, json } = createMockHost();
    const err = new Prisma.PrismaClientKnownRequestError('db error', {
      code,
      clientVersion: '6.5.0',
      meta,
    });
    filter.catch(err, host);

    expect(status).toHaveBeenCalledWith(expectedStatus);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        message: expectedMsg,
      }),
    );
  });

  it('maps PrismaClientValidationError to 400 Bad Request', () => {
    const { host, status, json } = createMockHost();
    const err = new Prisma.PrismaClientValidationError('bad field', { clientVersion: '6.5.0' });
    filter.catch(err, host);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'Invalid data format submitted to database layer.',
    });
  });

  it('sanitizes unexpected errors to generic 500 without leaking stack details', () => {
    const { host, status, json } = createMockHost();
    filter.catch(new Error('secret database password failure'), host);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'Internal server error',
    });
  });
});
