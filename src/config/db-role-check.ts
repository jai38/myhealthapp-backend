/**
 * Row-level security only binds a role that is neither a superuser nor BYPASSRLS. In production the
 * API refuses to start as such a role (Phase 6 task 3), beside validateProductionConfig(). It names
 * the attribute only, never the role or any connection detail.
 */
export interface RoleAttributes {
  rolsuper: boolean;
  rolbypassrls: boolean;
}

export async function assertDatabaseRoleRespectsRls(read: () => Promise<RoleAttributes[]>): Promise<void> {
  const rows = await read();
  const role = rows[0];
  if (!role) throw new Error('[FATAL] Could not read the database role attributes.');
  const problems = [
    role.rolsuper ? 'is a superuser' : null,
    role.rolbypassrls ? 'has BYPASSRLS' : null,
  ].filter(Boolean);
  if (problems.length > 0) {
    throw new Error(`[FATAL] Production startup refused: the database role ${problems.join(' and ')}, so row-level security would not apply. Connect as a role without these attributes.`);
  }
}

export const READ_ROLE_SQL = 'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user';
