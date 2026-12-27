// Keep the executor's cleanup diagnostic off MCP stdout. Never log guest data or session IDs.
export const logger = {
  warn() {
    process.emitWarning('QuickJS cleanup failed in a terminated Browser program Worker', {
      code: 'MORI_BROWSER_PROGRAM_DISPOSE'
    });
  }
};
