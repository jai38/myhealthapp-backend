import { describe, it, expect } from 'vitest';
import { assertDatabaseRoleRespectsRls } from '../src/config/db-role-check.js';

describe('production database role check (row-level security must bind)', () => {
  it('accepts a role that is neither superuser nor BYPASSRLS', async () => {
    await expect(assertDatabaseRoleRespectsRls(async () => [{ rolsuper: false, rolbypassrls: false }])).resolves.toBeUndefined();
  });
  it.each([
    [{ rolsuper: true, rolbypassrls: false }, /superuser/],
    [{ rolsuper: false, rolbypassrls: true }, /BYPASSRLS/],
    [{ rolsuper: true, rolbypassrls: true }, /superuser and has BYPASSRLS/],
  ])('refuses %j', async (role, message) => {
    await expect(assertDatabaseRoleRespectsRls(async () => [role])).rejects.toThrow(message);
  });
  it('refuses when the attributes cannot be read', async () => {
    await expect(assertDatabaseRoleRespectsRls(async () => [])).rejects.toThrow(/Could not read/);
  });
});
