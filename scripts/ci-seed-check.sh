#!/usr/bin/env bash
# CI proof that the dev seed works on a real Postgres as the API's kind of database role: a
# non-superuser that owns the tables and does not bypass row-level security (plan v2, B10).
# Needs ADMIN_URL: a superuser URL to a THROWAWAY, migrated database. SEED_FILES_FLAG=--no-files skips MinIO.
# Synthetic data only.
set -euo pipefail

: "${ADMIN_URL:?ADMIN_URL must point at a throwaway, migrated database}"
ROLE=rls_test
PASSWORD="$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
APP_URL="$(node -e "const u=new URL(process.env.ADMIN_URL); u.username='$ROLE'; u.password='$PASSWORD'; console.log(u.toString())")"

psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$ROLE') THEN CREATE ROLE $ROLE LOGIN; END IF;
END \$\$;
ALTER ROLE $ROLE WITH LOGIN PASSWORD '$PASSWORD' NOSUPERUSER NOBYPASSRLS;
GRANT ALL ON SCHEMA public TO $ROLE;
DO \$\$ DECLARE t text; BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE %I OWNER TO $ROLE', t);
  END LOOP;
END \$\$;
SQL

ROLE_INFO="$(psql "$APP_URL" -Atc "SELECT current_user || ' superuser=' || rolsuper || ' bypassrls=' || rolbypassrls FROM pg_roles WHERE rolname = current_user")"
echo "Seeding as: $ROLE_INFO"
if [ "$(psql "$APP_URL" -Atc "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user")" != "f" ]; then
  echo "The seed role must not bypass row-level security" >&2
  exit 1
fi

# Seed as the non-bypass role, twice: the second run is a re-seed over existing data (--reset), the
# case that failed on the dev deploy. set -e makes any seed failure fail this script.
for run in first second; do
  echo "Seed run: $run"
  DATABASE_URL="$APP_URL" NODE_ENV=test npm run --silent seed:dev -- --target dev --reset ${SEED_FILES_FLAG:-} --users 5 --max-rx 3 --dose-days 14
done

# Counts as the superuser (a superuser sees every row despite FORCE RLS), so a policy gap that
# silently dropped writes still shows up as an empty table.
FAIL=0
for t in users patient_profiles patient_access documents prescriptions prescription_items courses schedule_versions intake_entries timeline_events; do
  n="$(psql "$ADMIN_URL" -Atc "SELECT count(*) FROM \"$t\"")"
  echo "rows in $t: $n"
  if [ "$n" -le 0 ]; then echo "No rows in $t after the seed" >&2; FAIL=1; fi
done
exit $FAIL
