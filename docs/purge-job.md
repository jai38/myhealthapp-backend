# The purge job (Plan v2 Phase 10, D10)

One idempotent job removes accounts whose 30-day restore window has passed, and expires data exports older than 7 days.

## What it does

For each user with `account_state = PENDING_DELETION` and `purge_after <= now`, oldest first and one at a time:

1. delete every object under `documents/<patientProfileId>/` (fail closed);
2. delete every object under `exports/<patientProfileId>/` (fail closed);
3. in one transaction, write the `ACCOUNT_PURGED` audit row (user id, code and time; no foreign key, so it survives), then
   delete the patient profile (every patient row cascades) and the user.

If a step fails, the account stays `PENDING_DELETION` and the next run tries again. The job counts the failure and carries
on with the next account. Afterwards it expires ready exports past `expires_at` (object deleted, row set to `expired`).

Logs hold user ids and counts only.

## Where it runs

- **Scheduled:** `node dist/jobs/purge.js` (`npm run job:purge`) with the API image and the command overridden, started by
  an EventBridge Scheduler rule through ECS RunTask. The task definitions, schedules and alarms live in the private
  infrastructure repository.
- **Inside the API:** on start and then hourly (`startPurgeRunner`), so an account that fell due while the environment was
  stopped is purged within an hour of the next start.
- **By hand on dev only**, through the same one-off task pattern as the dev seed.

## Exit codes and metrics

Each run writes one CloudWatch Embedded Metric Format line on stdout, namespace `Ayoreni/Jobs`, dimension `Environment`
(from `DEPLOYMENT_ENV`): `PurgeAccountsPurged`, `PurgeFailures`, `ExportsExpired`. No AWS SDK call and no extra IAM are
needed for metrics.

- Exit 0: the run finished. Failures are in `PurgeFailures`, and the alarm watches that metric.
- Exit 0 with `PurgeSkippedNoDatabase = 1`: the database could not be reached within 30 seconds (for example, it is
  stopped while the environment is idle). This is not a failure.
- Exit 1: the job itself crashed. The infrastructure alarms on a non-zero exit of the purge task.
