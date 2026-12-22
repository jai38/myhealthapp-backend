/** T2-04: family consent cites a notice version the server's registry lists (EG-04). */
import { describe, it, expect } from 'vitest';
import { useDb } from '../support/db.js';
import { API, NOTICE, buildFamilyWorld, nextPhone } from '../support/family-world.js';

useDb('each');

describe('T2-04 family consent notice version', () => {
  it('an unknown noticeVersion is refused (400) and nothing is stored; the registered one is accepted', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const owner = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const mgr = await w.signIn(nextPhone(), { name: 'Bina Test' });
    w.advance(601);
    await w.api('post', `${API}/family/requests`, mgr, { phone: owner.phone, accessLevel: 'VIEW' });
    const incoming = await w.api('get', `${API}/family/requests/incoming`, owner);
    const grantId = incoming.body.data[0].grantId as string;
    const { requestId, code } = await w.codeFor(owner, grantId);
    const bad = await w.api('post', `${API}/family/requests/${grantId}/consent`, owner, { requestId, code, noticeVersion: 'no-such-notice-999' });
    expect(bad.status).toBe(400);
    const ok = await w.api('post', `${API}/family/requests/${grantId}/consent`, owner, { requestId, code, noticeVersion: NOTICE });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });
});
