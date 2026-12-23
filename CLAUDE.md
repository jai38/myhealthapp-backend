# Ayoreni backend: rules for Claude sessions

This is the **backend session's** repo. Before you work, read the private shared repo `jai38/ayoreni-docs`: its `CLAUDE.md` holds the full non-negotiable rules, and `docs/STATUS.md`, `docs/WORKING-AGREEMENT.md`, the current phase brief and `docs/contracts/api.md` hold the rest. Also check the open issues labelled `from-ui` here. When you stop, update the backend section of `docs/STATUS.md` there.

**This repo is public.** No owner details, emails, account numbers, plans or patient data in code, commits, issues or PRs.

## Stack and commands

Node 22, Express 4, TypeScript strict, Prisma 5, PostgreSQL. ESM with `.js` import specifiers.

```bash
npm ci
npx prisma generate
npm run typecheck
npm test                 # needs Postgres (docker compose up -d postgres); runs as the non-bypass role rls_test. The MinIO suite skips without MinIO
docker compose up -d     # local Postgres on 5433, MinIO on 9000/9001
npm run dev              # port 4000
npm run seed:dev -- --target dev --reset   # synthetic dev data; refuses prod; keeps testers' accounts
```

## Deploys and infrastructure

- A push to `main` runs CI only. Production deploys are the manual `deploy-aws.yml` workflow; the dev copy uses `deploy-aws-dev.yml`. Inside a phase, the lead session merges to `main` and runs deploys once typecheck, tests and CI are green and its review is clean; the owner approves each finished phase.
- Terraform lives only in the private infra repo, not here. **Never** use AWS credentials or open `.env`.
- ECS container settings come from the infra repo. Its pipeline applies them, then the deploy workflow runs.
- `APP_MIN_VERSION` and `APP_LATEST_VERSION` must be `x.y.z`, with the minimum no higher than the latest. A blank or invalid value stops the API at startup.
- Extraction uses Gemini `gemini-3.5-flash-lite` with no sampling parameters. The model id is `DEFAULT_GEMINI_MODEL` in `src/modules/ai-extraction/gemini-provider.ts` and the `gemini_model` variable in the infra repo.

## Rules you will touch most here

- Identity comes from the verified JWT only. Cross-patient access returns 404.
- Storage keys are `documents/<patientProfileId>/<uuid>`. Signed URLs last 15 minutes at most. Uploads fail closed.
- No health data in logs or audit records. `validateProductionConfig()` stays intact.
- AI output is a draft until the patient confirms it. Historical prescriptions are not active and never create reminders.
- Any change to an endpoint updates `docs/contracts/api.md` in `ayoreni-docs` in the same piece of work.
- Touching a security or clinical rule requires a regression test.
