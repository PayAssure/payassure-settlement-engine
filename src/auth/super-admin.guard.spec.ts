import assert = require('node:assert/strict');
import test = require('node:test');
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { SuperAdminGuard } from './super-admin.guard';

function createContext(role?: UserRole): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ user: role ? { role } : undefined }),
    }),
  } as ExecutionContext;
}

test('super-admin guard allows only super admins', () => {
  const guard = new SuperAdminGuard();

  assert.equal(guard.canActivate(createContext(UserRole.SUPER_ADMIN)), true);
  assert.throws(() => guard.canActivate(createContext(UserRole.ADMIN)), ForbiddenException);
  assert.throws(() => guard.canActivate(createContext(UserRole.USER)), ForbiddenException);
  assert.throws(() => guard.canActivate(createContext()), ForbiddenException);
});
