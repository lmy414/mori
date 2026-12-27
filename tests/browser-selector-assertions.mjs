import assert from 'node:assert/strict';
export { describe, it } from 'node:test';

// The pinned upstream file only imports these Vitest matchers.
export function expect(actual) {
  return {
    toBe: expected => assert.strictEqual(actual, expected),
    toBeUndefined: () => assert.strictEqual(actual, undefined),
    toContain: expected => assert.ok(actual.includes(expected)),
    toMatch: pattern => assert.match(actual, pattern),
    not: { toContain: expected => assert.ok(!actual.includes(expected)) }
  };
}
