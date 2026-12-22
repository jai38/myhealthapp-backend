import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { resetDb, sys, useDb } from './support/db.js';
import { buildWorld, uploadDocument, API } from './invariants/helpers.js';

// The test reset must not delete rows while a background reading is still writing them: Postgres deadlocks. Synthetic data only.

useDb();

describe('resetDb', () => {
  it('waits for a background reading before it empties the tables', async () => {
    let finished = false;
    class SlowProvider extends MockReadingProvider {
      override async extract(...args: Parameters<MockReadingProvider['extract']>) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        finished = true;
        return super.extract(...args);
      }
    }
    const w = await buildWorld(new SlowProvider());
    const doc = await uploadDocument(w, w.A);
    const res = await request(w.app).post(`${API}/records`).set('Authorization', w.A.token).send({ documentIds: [doc.documentId] });
    expect(res.status).toBe(201);
    expect(finished).toBe(false);

    await resetDb();
    expect(finished).toBe(true);
    expect(await sys(() => getPrismaClient().patientProfile.count())).toBe(0);
  });
});
