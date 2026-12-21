/** Violations (names only, never values) for a Vertex AI setup. Shared by the API and the worker. */
export function vertexViolations(projectId?: string, location?: string, credentialsJson?: string): string[] {
  const out: string[] = [];
  if (!projectId?.trim()) out.push('VERTEX_PROJECT_ID is required when AI_PROVIDER is vertex.');
  if ((location?.trim() || 'asia-south1') !== 'asia-south1') out.push('VERTEX_LOCATION must be asia-south1 when AI_PROVIDER is vertex.');
  const raw = credentialsJson?.trim();
  if (!raw) {
    out.push('VERTEX_SERVICE_ACCOUNT_JSON is required when AI_PROVIDER is vertex.');
  } else if (raw === 'REPLACE_ME_BY_OWNER') {
    out.push('VERTEX_SERVICE_ACCOUNT_JSON is still the Parameter Store placeholder. Set the real key.');
  } else {
    try {
      const j = JSON.parse(raw) as Record<string, unknown>;
      if (typeof j.client_email !== 'string' || typeof j.private_key !== 'string') {
        out.push('VERTEX_SERVICE_ACCOUNT_JSON must be a service-account key (client_email and private_key).');
      }
    } catch {
      out.push('VERTEX_SERVICE_ACCOUNT_JSON must be valid JSON.');
    }
  }
  return out;
}
