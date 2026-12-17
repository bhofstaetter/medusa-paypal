// Medusa-Workflows werfen den Fehler eines Schritts als einfaches Objekt weiter (workflows-sdk workflow-export.js)
export function errorMessageOf(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? error.message : undefined;
  return typeof message === 'string' ? message : 'unknown';
}
