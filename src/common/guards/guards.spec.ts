import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PermissionsGuard } from './permissions.guard';
import {
  IS_PUBLIC_KEY,
  PERMISSION_KEY,
  ROLES_KEY,
} from '../decorators/auth.decorators';
import { AuthenticatedUser } from '../interfaces/authenticated-user.interface';

function createMockContext(user?: Partial<AuthenticatedUser>): ExecutionContext {
  const handler = jest.fn();
  class DummyController {}
  return {
    getHandler: () => handler,
    getClass: () => DummyController,
    switchToHttp: () => ({
      getRequest: () => ({ user }),
    }),
  } as unknown as ExecutionContext;
}

describe('JwtAuthGuard', () => {
  it('allows immediate access when route is marked @Public()', () => {
    const reflector = {
      getAllAndOverride: jest.fn((key) => key === IS_PUBLIC_KEY),
    } as unknown as Reflector;
    const guard = new JwtAuthGuard(reflector);
    const ctx = createMockContext();

    expect(guard.canActivate(ctx)).toBe(true);
    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
  });

  it('delegates to passport AuthGuard when route is not public', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as unknown as Reflector;
    const guard = new JwtAuthGuard(reflector);
    const superSpy = jest
      .spyOn(Object.getPrototypeOf(JwtAuthGuard.prototype), 'canActivate')
      .mockReturnValue(true);

    const ctx = createMockContext();
    expect(guard.canActivate(ctx)).toBe(true);
    expect(superSpy).toHaveBeenCalledWith(ctx);
    superSpy.mockRestore();
  });
});

describe('PermissionsGuard', () => {
  const baseUser: AuthenticatedUser = {
    id: 10,
    empNo: 'EMP-010',
    username: 'cashier1',
    fullName: 'Aishath Cashier',
    email: 'cashier@bnf.mv',
    designation: 'Outlet Cashier',
    roleId: 2,
    roleCode: 'CSH',
    roleName: 'Outlet Cashier',
    employeeId: 10,
    companyIds: [1],
    branchIds: [1],
    outletIds: [1],
    departmentIds: [],
    permissions: {
      cashDeposit: { read: true, create: true, update: false, delete: false, approve: false, unblock: false },
      pettyCash: { read: true, create: false, update: false, delete: false, approve: false, unblock: false },
    },
    screenAuthorizations: {},
  };

  it('allows access when route is marked @Public()', () => {
    const reflector = {
      getAllAndOverride: jest.fn((key) => key === IS_PUBLIC_KEY),
    } as unknown as Reflector;
    const guard = new PermissionsGuard(reflector);
    expect(guard.canActivate(createMockContext(undefined))).toBe(true);
  });

  it('denies access (returns false) when request has no authenticated user', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(undefined),
    } as unknown as Reflector;
    const guard = new PermissionsGuard(reflector);
    expect(guard.canActivate(createMockContext(undefined))).toBe(false);
  });

  it('bypasses role and module checks for System Administrator (ADM)', () => {
    const reflector = {
      getAllAndOverride: jest.fn((key) => {
        if (key === IS_PUBLIC_KEY) return false;
        if (key === ROLES_KEY) return ['FIN'];
        if (key === PERMISSION_KEY) return { module: 'reports', action: 'export' };
        return undefined;
      }),
    } as unknown as Reflector;
    const guard = new PermissionsGuard(reflector);
    const adminUser = { ...baseUser, roleCode: 'ADM', roleName: 'System Administrator', permissions: {} };

    expect(guard.canActivate(createMockContext(adminUser))).toBe(true);
  });

  it('allows access when user roleCode or roleName matches @Roles()', () => {
    const reflector = {
      getAllAndOverride: jest.fn((key) => {
        if (key === ROLES_KEY) return ['MGR', 'Outlet Cashier'];
        return undefined;
      }),
    } as unknown as Reflector;
    const guard = new PermissionsGuard(reflector);

    expect(guard.canActivate(createMockContext(baseUser))).toBe(true);
  });

  it('throws ForbiddenException when user lacks required role', () => {
    const reflector = {
      getAllAndOverride: jest.fn((key) => {
        if (key === ROLES_KEY) return ['FIN', 'AUD'];
        return undefined;
      }),
    } as unknown as Reflector;
    const guard = new PermissionsGuard(reflector);

    expect(() => guard.canActivate(createMockContext(baseUser))).toThrow(ForbiddenException);
  });

  it('allows access when user possesses required module permission action', () => {
    const reflector = {
      getAllAndOverride: jest.fn((key) => {
        if (key === PERMISSION_KEY) return { module: 'cashDeposit', action: 'create' };
        return undefined;
      }),
    } as unknown as Reflector;
    const guard = new PermissionsGuard(reflector);

    expect(guard.canActivate(createMockContext(baseUser))).toBe(true);
  });

  it('throws ForbiddenException when user lacks required module action or module entry', () => {
    const reflector = {
      getAllAndOverride: jest.fn((key) => {
        if (key === PERMISSION_KEY) return { module: 'cashDeposit', action: 'approve' };
        return undefined;
      }),
    } as unknown as Reflector;
    const guard = new PermissionsGuard(reflector);

    expect(() => guard.canActivate(createMockContext(baseUser))).toThrow(
      'Permission denied: requires "approve" on module "cashDeposit".',
    );
  });

  it('allows access when authenticated and no roles or permissions metadata is attached', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(undefined),
    } as unknown as Reflector;
    const guard = new PermissionsGuard(reflector);

    expect(guard.canActivate(createMockContext(baseUser))).toBe(true);
  });
});
