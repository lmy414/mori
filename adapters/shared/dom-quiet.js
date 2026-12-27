// Resolve after the first quiet interval, with a separate initial grace
// period for controls that may create an asynchronous menu or suggestions.
export function waitForDomQuiet(roots, relevant, { initialMs = 60, quietMs = 45, timeoutMs = 360 } = {}) {
  return new Promise(resolve => {
    let changed = false, idle, deadline, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(idle);
      clearTimeout(deadline);
      observer.disconnect();
      resolve({ changed });
    };
    const observer = new MutationObserver(records => {
      if (!records.some(relevant)) return;
      changed = true;
      clearTimeout(idle);
      idle = setTimeout(finish, quietMs);
    });
    for (const root of roots) observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
    idle = setTimeout(finish, initialMs);
    deadline = setTimeout(finish, timeoutMs);
  });
}
