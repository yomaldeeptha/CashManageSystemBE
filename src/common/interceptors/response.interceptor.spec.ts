import { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { ResponseInterceptor } from './response.interceptor';

function createContext(url: string): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ url }),
    }),
  } as unknown as ExecutionContext;
}

describe('ResponseInterceptor', () => {
  const interceptor = new ResponseInterceptor();

  it('bypasses wrapping for binary /download endpoints', async () => {
    const buffer = Buffer.from('pdf-bytes');
    const next: CallHandler = { handle: () => of(buffer) };

    const result = await lastValueFrom(
      interceptor.intercept(createContext('/api/v1/attachments/5/download'), next),
    );
    expect(result).toBe(buffer);
  });

  it('passes through responses already shaped with { success, data }', async () => {
    const payload = { success: true, message: 'Already formatted', data: { id: 1 } };
    const next: CallHandler = { handle: () => of(payload) };

    const result = await lastValueFrom(
      interceptor.intercept(createContext('/api/v1/cash-deposits'), next),
    );
    expect(result).toEqual(payload);
  });

  it('wraps paginated { items, meta } responses into standard envelope', async () => {
    const payload = {
      items: [{ id: 1 }, { id: 2 }],
      meta: { total: 2, page: 1, limit: 20, totalPages: 1 },
    };
    const next: CallHandler = { handle: () => of(payload) };

    const result = await lastValueFrom(
      interceptor.intercept(createContext('/api/v1/users'), next),
    );
    expect(result).toEqual({
      success: true,
      message: 'Records retrieved successfully',
      data: payload.items,
      meta: payload.meta,
    });
  });

  it('wraps plain objects and primitives into standard envelope', async () => {
    const next: CallHandler = { handle: () => of({ docNo: 'CCD-001' }) };

    const result = await lastValueFrom(
      interceptor.intercept(createContext('/api/v1/cash-deposits/1'), next),
    );
    expect(result).toEqual({
      success: true,
      message: 'Operation completed successfully',
      data: { docNo: 'CCD-001' },
    });
  });
});
