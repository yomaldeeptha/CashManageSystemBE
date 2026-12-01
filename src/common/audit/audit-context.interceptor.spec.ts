import { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AuditContextInterceptor } from './audit-context.interceptor';
import { getAuditContext } from './audit-context';

describe('AuditContextInterceptor', () => {
  const interceptor = new AuditContextInterceptor();

  it('bypasses non-HTTP execution contexts', async () => {
    const ctx = { getType: () => 'rpc' } as unknown as ExecutionContext;
    const next: CallHandler = { handle: () => of('rpc-ok') };

    const res = await lastValueFrom(interceptor.intercept(ctx, next));
    expect(res).toBe('rpc-ok');
  });

  it('strips client-supplied audit fields and binds authenticated request context to AsyncLocalStorage', async () => {
    const body: Record<string, unknown> = {
      amount: 1500,
      createUserId: 999,
      updateUserId: 999,
      createdAt: '2020-01-01',
      nested: { updateUserId: 888, note: 'keep' },
    };

    const req = {
      body,
      headers: {
        'x-forwarded-for': '203.0.113.10, 10.0.0.1',
        'user-agent': 'BNF-Test-Agent/1.0',
      },
      ip: '127.0.0.1',
      user: {
        id: 7,
        fullName: 'Pramuditha Bandara',
        empNo: 'EMP-001',
      },
    };

    const ctx = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;

    let capturedCtx: ReturnType<typeof getAuditContext>;
    const next: CallHandler = {
      handle: () => {
        capturedCtx = getAuditContext();
        return of({ ok: true });
      },
    };

    const res = await lastValueFrom(interceptor.intercept(ctx, next));
    expect(res).toEqual({ ok: true });
    expect(body.createUserId).toBeUndefined();
    expect(body.updateUserId).toBeUndefined();
    expect(body.createdAt).toBeUndefined();
    expect((body.nested as Record<string, unknown>).updateUserId).toBeUndefined();
    expect((body.nested as Record<string, unknown>).note).toBe('keep');
    expect(capturedCtx).toEqual({
      userId: 7,
      userName: 'Pramuditha Bandara (EMP-001)',
      ipAddress: '203.0.113.10',
      userAgent: 'BNF-Test-Agent/1.0',
      isSystem: false,
    });
  });

  it('propagates errors from downstream handlers cleanly', async () => {
    const req = {
      body: null,
      headers: {},
      ip: '127.0.0.1',
    };
    const ctx = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    const next: CallHandler = {
      handle: () => throwError(() => new Error('boom')),
    };

    await expect(lastValueFrom(interceptor.intercept(ctx, next))).rejects.toThrow('boom');
  });
});
