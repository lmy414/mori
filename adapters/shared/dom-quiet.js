/*!
 * Portions adapted from MiniMax Code and browser-use. See docs/browser-feedback.md.
 * MIT License
 *
 * Copyright (c) 2026 MiniMax Code
 * Copyright (c) 2024 Gregor Zunic
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const options = { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true };

// Adapted from browser-use 1.0.11, browser_use/ax.py (DOM watch).
// An identical attribute write is not a new state. Keep real style changes.
function meaningful(record) {
  return record.type !== 'attributes' ||
    record.oldValue !== record.target.getAttributeNS(record.attributeNamespace, record.attributeName);
}

// Adapt MiniMax Code 83d6ef8 browser-actions.ts start/finishClickEffectProbe.
// Observe across dispatch in the isolated world, retaining just a signal from a
// live output. No page globals, field values, extra CDP requests or retries.
export function watchClickOutput(roots, relevant, visible) {
  let changed = false;
  const collect = records => {
    if (changed) return;
    changed = records.some(record => {
      if (record.type === 'attributes' || !relevant(record)) return false;
      const element = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      const output = element?.closest('output,[role="status"],[role="alert"],[aria-live="polite"],[aria-live="assertive"]');
      return !!output && visible(output);
    });
  };
  const observer = new MutationObserver(collect);
  for (const root of roots) observer.observe(root, { subtree: true, childList: true, characterData: true });
  // A cancelled native click can lose its release message.
  const expiry = setTimeout(() => observer.disconnect(), 1500);
  return () => {
    clearTimeout(expiry);
    collect(observer.takeRecords());
    observer.disconnect();
    return changed;
  };
}

// A quiet window can include a synchronous change observed during the click
// (browser-use AxHelpers.settle/state). Busy output must still become idle.
// The deadline bounds both constant churn and a page that never clears busy.
export function waitForDomQuiet(roots, relevant, {
  initialMs = 60, quietMs = 45, timeoutMs = 360, outputChanged = false, busy,
} = {}) {
  return new Promise(resolve => {
    let changed = outputChanged, idle, deadline, done = false;
    const started = performance.now();
    let sawBusy = busy?.() === true;
    const finish = expired => {
      if (done) return;
      const waiting = busy?.() === true;
      if (!expired && waiting) {
        sawBusy = true;
        return;
      }
      done = true;
      clearTimeout(idle);
      clearTimeout(deadline);
      observer.disconnect();
      const reason = waiting ? 'busy' : expired ? 'deadline' : changed ? 'quiet' : 'no_change';
      // A transient progress announcement and its replacement can both be
      // quiet. Expose evidence of a cleared busy state, never business success.
      resolve({ changed, ...(busy && {
        reason, pending: waiting || expired,
        ...(sawBusy && !waiting && !expired && { busyCleared: true }),
        elapsedMs: Math.round(performance.now() - started),
      }) });
    };
    const observer = new MutationObserver(records => {
      if (!records.some(record => relevant(record) && meaningful(record))) return;
      changed = true;
      if (!sawBusy && records.some(record => record.attributeName === 'aria-busy')) sawBusy = busy?.() === true;
      clearTimeout(idle);
      idle = setTimeout(() => finish(false), quietMs);
    });
    for (const root of roots) observer.observe(root, options);
    idle = setTimeout(() => finish(false), changed ? quietMs : initialMs);
    deadline = setTimeout(() => finish(true), timeoutMs);
  });
}
