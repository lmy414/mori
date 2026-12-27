// Only report facts from Core and the program executor. Never forward guest
// console output or page-controlled error strings as trusted host warnings.
export function programWarnings(data, steps, partialRead) {
  const warnings = [];
  if (partialRead) warnings.push('READ_TRUNCATED');
  if (data.valueCut) warnings.push('VALUE_TRUNCATED');
  if (steps.some(step => step.pendingNavigation)) warnings.push('READ_DURING_NAVIGATION');
  if (data.stopNote) warnings.push('PROGRAM_STOPPED');
  if (data.stateNote || data.stopNote) warnings.push('STATE_NOT_SAVED');
  return warnings;
}

// A new live message is evidence, never an assertion that the task succeeded.
// Compare text, not positions. Do not promote reordered or disappearing entries.
export function statusEvidence(before, feedback) {
  const { settled, status, busy, choices } = feedback;
  const indices = Array.isArray(before)
    ? status.flatMap((text, i) => before.includes(text) ? [] : [i]) : [];
  const statusChange = busy ? 'busy' : !settled ? 'unsettled' : !Array.isArray(before) ? 'uncompared'
    : indices.length ? 'updated' : 'unchanged';
  return { statusChange, newStatusIndices: statusChange === 'updated' ? indices : [], status, busy, choices };
}
