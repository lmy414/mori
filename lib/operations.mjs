// Short-lived operation receipt journal. Only hashes and minimal status are
// persisted; raw plan inputs, page text and confirmations never reach disk.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const OPERATION_TTL_MS = 15 * 60 * 1000;
const FILE_NAME = 'program-journal.json';

const hash = value => createHash('sha256').update(String(value)).digest('hex');

export function createOperationStore({ stateDir, persist = true, ttlMs = OPERATION_TTL_MS } = {}) {
  const records = new Map();
  const file = stateDir ? path.join(stateDir, FILE_NAME) : null;
  let writing = Promise.resolve();
  let closed = false;

  function scopeHash(scope) {
    return hash(JSON.stringify([scope.browserId ?? '', scope.sessionId ?? '', scope.taskId ?? 'default']));
  }
  function keyFor(scope, operationId) {
    return `${scopeHash(scope)}:${hash(operationId)}`;
  }
  function prune() {
    const now = Date.now();
    let changed = false;
    for (const [key, record] of records) {
      if (record.expiresAt > now) continue;
      records.delete(key);
      changed = true;
    }
    return changed;
  }
  function serialized() {
    return {
      version: 1,
      records: [...records.values()].filter(record => record.persisted).map(record => ({
        key: record.key,
        planHash: record.planHash,
        status: record.persistedStatus,
        completedCount: record.completedCount ?? 0,
        updatedAt: record.updatedAt,
      })),
    };
  }
  function scheduleSave() {
    if (!persist || !file) return writing;
    const snapshot = JSON.stringify(serialized());
    writing = writing.catch(() => {}).then(async () => {
      if (closed) return;
      const temp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(temp, snapshot, { mode: 0o600 });
      await fs.rename(temp, file);
    }).catch(() => {});
    return writing;
  }
  async function load() {
    if (!persist || !file) return;
    let parsed;
    try { parsed = JSON.parse(await fs.readFile(file, 'utf8')); } catch { return; }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records)) return;
    const now = Date.now();
    for (const row of parsed.records) {
      if (typeof row?.key !== 'string' || typeof row?.planHash !== 'string') continue;
      if (!Number.isFinite(row.updatedAt) || now - row.updatedAt > ttlMs) continue;
      // A new broker process never has the original in-memory receipt or a
      // live confirmation. Mark it receipt-lost so the same operationId is not
      // replayed blindly; a new session/operationId may re-observe and confirm.
      records.set(row.key, {
        key: row.key,
        operationIdHash: row.key.split(':').pop(),
        scopeHash: row.key.split(':')[0],
        planHash: row.planHash,
        status: 'receipt_lost',
        persistedStatus: 'receipt_lost',
        persisted: true,
        completedCount: Number.isInteger(row.completedCount) ? row.completedCount : 0,
        // A restarted process cannot verify which page or document the lost
        // receipt belonged to; the caller must not treat it as this page's.
        pageId: undefined,
        documentKey: null,
        createdAt: row.updatedAt,
        updatedAt: row.updatedAt,
        expiresAt: row.updatedAt + ttlMs,
        result: null,
        iterator: null,
      });
    }
  }
  function get(scope, operationId) {
    prune();
    return records.get(keyFor(scope, operationId));
  }
  function latest(scope) {
    prune();
    const prefix = `${scopeHash(scope)}:`;
    let newest = null;
    for (const record of records.values()) {
      if (!record.key.startsWith(prefix)) continue;
      if (!newest || record.updatedAt > newest.updatedAt) newest = record;
    }
    return newest;
  }
  function create(scope, operationId, data) {
    prune();
    const key = keyFor(scope, operationId);
    const record = {
      key,
      scopeHash: scopeHash(scope),
      operationIdHash: hash(operationId),
      operationId,
      planHash: data.planHash,
      pageId: data.pageId,
      frameId: data.frameId ?? 0,
      documentKey: data.documentKey ?? null,
      status: data.status ?? 'running',
      persistedStatus: data.status === 'confirmation_required' || data.status === 'running' ? 'in_flight' : 'unknown',
      persisted: true,
      completedCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
      result: null,
      iterator: null,
    };
    records.set(key, record);
    scheduleSave();
    return record;
  }
  function update(record, patch = {}) {
    Object.assign(record, patch, { updatedAt: Date.now(), expiresAt: Date.now() + ttlMs });
    if (record.status === 'running' || record.status === 'confirmation_required') record.persistedStatus = 'in_flight';
    else if (record.status === 'unknown') record.persistedStatus = 'unknown';
    else record.persistedStatus = record.status === 'completed' || record.status === 'stopped' || record.status === 'cancelled' ? 'terminal' : 'unknown';
    if (Array.isArray(record.result?.completed)) record.completedCount = record.result.completed.length;
    scheduleSave();
    return record;
  }
  async function cleanupScope(scope) {
    const prefix = `${scopeHash(scope)}:`;
    let changed = false;
    for (const key of [...records.keys()]) {
      if (!key.startsWith(prefix)) continue;
      const record = records.get(key);
      // Drop live iterators so a paused plan cannot resume after task end.
      record?.iterator?.return?.().catch?.(() => {});
      records.delete(key);
      changed = true;
    }
    if (changed) await scheduleSave();
  }
  async function flush() { prune(); await writing; }
  async function close() { prune(); closed = true; await writing.catch(() => {}); }
  return { load, get, latest, create, update, cleanupScope, prune, flush, close, scheduleSave, stats: () => ({ operations: records.size }) };
}
