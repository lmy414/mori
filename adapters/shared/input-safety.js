// Only a positive hover listener proof is reusable. Absence can become
// invalid as soon as page script installs a delegated listener. A positive
// proof can conservatively require native movement until the next input or
// document change; it never authorizes skipping movement.
export function createHoverListenerCache() {
  const tabs = new Map();
  const key = (revision, proof, needsMove) => JSON.stringify([revision, proof.documentId, proof.ref || proof.operationId, needsMove]);
  return {
    get(tabId, revision, proof, needsMove) {
      const entry = tabs.get(tabId);
      if (entry?.key === key(revision, proof, needsMove)) return entry.reason;
    },
    remember(tabId, revision, proof, needsMove, reason) {
      if (reason === 'hover-listener') tabs.set(tabId, { key: key(revision, proof, needsMove), reason });
      else tabs.delete(tabId);
    },
    invalidate(tabId) { tabs.delete(tabId); },
  };
}
