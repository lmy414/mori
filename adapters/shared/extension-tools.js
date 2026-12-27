import messages from './background-en.js';
import { translator } from './locale.js';
export const { tr, watchLanguage } = translator(messages);

export { bridgeRevision, compatiblePeer, compatibilityWarning } from '../../lib/bridge-version.mjs';
export { createTabGroups, groupedActions } from './tab-groups.js';
export { warmupPreferences } from './agent-options.js';
export { installWorkspaceTabs } from './workspace-tabs.js';
export { createTaskTabs, taskActions, maxWorkingPages, idleTimeout } from './task-tabs.js';
export { createOverlayController } from './overlay-controller.js';
export { createSettingsStore, defaultSettings, settingsChanged } from './settings.js';
export { createHoverListenerCache } from './input-safety.js';
