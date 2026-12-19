/**
 * Invariant: row-level security fails closed (plan v2, B5). With no patient context a query must not
 * be given the RLS bypass; only an explicit runAsSystem scope may. The Postgres-backed proof of the
 * same rule is in test/rls.postgres.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { rlsSettings, runAsPatient, runAsSystem, asSystem, currentPatientContext } from '../../src/modules/persistence/patient-context.js';

describe('Invariant: no patient context means no access', () => {
  it('outside any scope the settings carry no patient and no bypass', () => {
    expect(rlsSettings()).toEqual({ patientId: '', userId: '', bypass: 'off' });
  });

  it('a patient scope is bound to that patient with no bypass', () => {
    expect(runAsPatient('11111111-1111-4111-8111-111111111111', () => rlsSettings())).toEqual({
      patientId: '11111111-1111-4111-8111-111111111111',
      userId: '',
      bypass: 'off',
    });
  });

  it('only runAsSystem turns the bypass on, and only inside its scope', async () => {
    expect(runAsSystem(() => rlsSettings())).toEqual({ patientId: '', userId: '', bypass: 'on' });
    await runAsSystem(async () => {
      await new Promise((r) => setTimeout(r, 2));
      expect(rlsSettings().bypass).toBe('on');
    });
    expect(rlsSettings().bypass).toBe('off');
    expect(currentPatientContext()).toBeUndefined();
  });

  it('a patient scope entered inside system code drops the bypass', () => {
    const inner = runAsSystem(() => runAsPatient('22222222-2222-4222-8222-222222222222', () => rlsSettings()));
    expect(inner.bypass).toBe('off');
  });

  it('asSystem runs each method call as system and nothing else', async () => {
    const svc = asSystem({ n: 3, probe: async () => rlsSettings().bypass });
    expect(await svc.probe()).toBe('on');
    expect(svc.n).toBe(3);
    expect(rlsSettings().bypass).toBe('off');
  });
});
