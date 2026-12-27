import assert from 'node:assert/strict';
import '../scripts/build-browser-programs.mjs';

const { createBrowserPrograms } = await import('../lib/browser-use/programs.js');

// Use the same real CDP page and Worker as the product. The test controls
// when options arrive and records input events independently of the result.
export async function checkBrowserSelect(page, bound) {
  const programs = createBrowserPrograms();
  const failures = [];
  try {
    // The test transport has no reconnect provider. Abort its last action only.
    for (const key of ['collision', 'delayed', 'ambiguous', 'missing', 'disabled', 'hidden', 'replaced', 'by-value', 'cancelled']) {
      await page.evaluate(key => {
        document.body.innerHTML = '<label>Category <select><option value="base">Choose</option></select></label>';
        const select = document.querySelector('select');
        window.changes = [];
        document.onchange = e => window.changes.push(e.target.value);
        if (key === 'collision' || key === 'by-value') select.add(new Option('Other', 'Amber'));
        if (['collision', 'ambiguous', 'disabled', 'hidden', 'by-value'].includes(key)) {
          const option = new Option('Amber', 'a');
          option.disabled = key === 'disabled';
          option.hidden = key === 'hidden';
          select.add(option);
        }
        if (key === 'ambiguous') select.add(new Option('Amber', 'b'));
      }, key);
      const byValue = key === 'by-value';
      const code = `const p = await browser.page();
        const field = p.getByLabel('Category', {exact:true});
        await field.selectOption(${byValue ? '"Amber"' : '{label:"Amber"}'}, {timeout:1200});
        return await field.inputValue();`;
      const controller = new AbortController();
      let pending;
      const report = await programs.run({
        sessionId: key, input: { code }, signal: controller.signal,
        runOp: async (op, signal) => {
          if (op.op === 'selectOption') {
            if (key === 'delayed' || key === 'replaced') {
              await page.evaluate(key => {
                const select = document.querySelector('select');
                setTimeout(() => {
                  if (!select.isConnected) return;
                  const next = key === 'replaced' ? select.cloneNode(true) : select;
                  if (next !== select) select.replaceWith(next);
                  next.add(new Option('Amber', 'a'));
                }, 350);
              }, key);
            }
            if (key === 'cancelled') setTimeout(() => controller.abort(), 180);
          }
          pending = bound.runOp(op, signal);
          return pending;
        }
      });
      await pending;
      const result = report.programmatic.data;
      const events = await page.evaluate(() => window.changes);
      const value = await page.inputValue('select');
      const success = ['collision', 'delayed', 'by-value'].includes(key);
      const expected = byValue ? 'Amber' : 'a';
      console.log('select', key, result.failure?.code ?? result.failure?.kind ?? 'ok', value, events.length);
      try {
        assert.equal(result.ok, success);
        assert.equal(value, success ? expected : 'base');
        assert.deepEqual(events, success ? [expected] : []);
        if (success) assert.equal(result.value, expected);
        else if (key === 'ambiguous') assert.equal(result.failure.code, 'SELECT_OPTION_AMBIGUOUS');
        else if (key === 'replaced') assert.equal(result.failure.code, 'STALE_ELEMENT_REF');
        else if (key === 'cancelled') assert.equal(controller.signal.aborted, true);
        else assert.equal(result.failure.code, 'SELECT_OPTION_NOT_FOUND');
      } catch (error) { failures.push({ key, message: error.message }); }
    }
    assert.deepEqual(failures, []);
  } finally { programs.clear(); }
}
