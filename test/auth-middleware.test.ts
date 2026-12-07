import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';

describe('Auth Middleware', () => {
  const app = createApp();

  it('rejects unauthenticated requests to protected endpoints with 401', async () => {
    const res = await request(app).get('/api/v1/medications');
    expect(res.status).toBe(401);
    expect(res.body.error).toHaveProperty('code', 'UNAUTHORIZED');
  });

  it('rejects invalid or forged bearer tokens with 401', async () => {
    const res = await request(app)
      .get('/api/v1/medications')
      .set('Authorization', 'Bearer invalid-forged-token');
    expect(res.status).toBe(401);
    expect(res.body.error).toHaveProperty('code', 'UNAUTHORIZED');
  });
});
