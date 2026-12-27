export const groupColors = ['cyan', 'blue', 'purple', 'orange', 'green', 'pink', 'yellow', 'red', 'grey'];

// One three-way trajectory setting replaces the former overlay switch, pointer
// motion style and status-bar switch. The old keys are migrated once and then
// removed, so no contradictory switches can survive an upgrade.
export const trajectoryValues = ['full', 'reduced', 'off'];
export const legacySettingKeys = ['overlay', 'pointerMotion', 'showPresenceBar'];
// A one-time hint for users of the retired quick pointer style. It is not a
// setting, never changes a tier and is removed on dismissal or on an explicit
// tier choice.
export const trajectoryNoticeKey = 'trajectoryNotice';

const defaults = {
  autoGroup: true,
  defaultNewTabFront: false,
  hideOverlayOnScreenshot: true,
  groupPrefix: 'AI',
  groupColor: 'auto',
  trajectory: 'full',
  reuseTaskPage: true,
  taskIdleMinutes: 15,
};

export function defaultSettings(adapter) {
  const trajectory = adapter === 'camoufox' ? 'off' : 'full';
  return { ...defaults, trajectory, overlay: trajectory !== 'off', trajectoryExplicit: false };
}

// Legacy choices are honoured, never silently upgraded:
//   overlay:false or showPresenceBar:false -> off (least visual tier that still
//   keeps the stop key and required prompts)
//   pointerMotion:'off'                   -> reduced (static pointer, no motion)
//   anything else                         -> the adapter default
export function migrateTrajectory(stored, fallback) {
  if (stored.overlay === false) return 'off';
  if (stored.showPresenceBar === false) return 'off';
  if (stored.pointerMotion === 'off') return 'reduced';
  return fallback;
}

export function normalizeSetting(key, value, fallback = defaults[key]) {
  switch (key) {
    case 'groupPrefix':
      return typeof value === 'string' ? Array.from(value.trim()).slice(0, 12).join('').trimEnd() || fallback : fallback;
    case 'groupColor':
      return value === 'auto' || groupColors.includes(value) ? value : fallback;
    case 'trajectory':
      return trajectoryValues.includes(value) ? value : fallback;
    case 'taskIdleMinutes':
      return [5, 15, 30, 60].includes(value) ? value : fallback;
    default:
      return typeof value === 'boolean' ? value : fallback;
  }
}

export const settingsChanged = (changes, area) => area === 'local' &&
  Object.keys(defaults).some(key => changes[key] && changes[key].oldValue !== changes[key].newValue);

export function createSettingsStore(api, adapter) {
  const recommendations = defaultSettings(adapter), keys = Object.keys(defaults), storage = api.storage.local;
  const normalize = (key, value) => normalizeSetting(key, value, recommendations[key]);
  const read = async () => {
    const stored = await storage.get([...keys, ...legacySettingKeys, trajectoryNoticeKey]);
    let trajectory = stored.trajectory;
    let trajectoryExplicit = trajectoryValues.includes(trajectory);
    let notice = typeof stored[trajectoryNoticeKey] === 'string' ? stored[trajectoryNoticeKey] : undefined;
    if (!trajectoryExplicit) {
      const legacy = legacySettingKeys.some(key => stored[key] !== undefined);
      trajectory = migrateTrajectory(stored, recommendations.trajectory);
      if (legacy) {
        // The retired quick pointer style now falls back to the adapter default,
        // so say so once. An old off choice or an explicit tier is never
        // touched, and no tier is added.
        const retired = stored.pointerMotion === 'snappy' && trajectory === recommendations.trajectory;
        await storage.set({ trajectory, ...(retired && { [trajectoryNoticeKey]: 'snappy' }) });
        await storage.remove(legacySettingKeys);
        trajectoryExplicit = true;
        if (retired) notice = 'snappy';
      }
    }
    const settings = Object.fromEntries(keys.map(key => [key, normalize(key, key === 'trajectory' ? trajectory : stored[key])]));
    // overlay is derived, never stored; trajectoryExplicit lets the page honour
    // the system reduced-motion preference without rewriting user settings.
    return { ...settings, overlay: settings.trajectory !== 'off', trajectoryExplicit, ...(notice && { trajectoryNotice: notice }) };
  };
  let pending = Promise.resolve();

  function handleMessage(message, sender) {
    if (!['setSettings', 'resetSettings', 'dismissTrajectoryNotice'].includes(message?.type) ||
        sender.id !== api.runtime.id || !sender.url?.startsWith(api.runtime.getURL(''))) return;

    const write = pending.then(async () => {
      if (message.type === 'resetSettings') await storage.remove([...keys, ...legacySettingKeys, trajectoryNoticeKey]);
      else if (message.type === 'dismissTrajectoryNotice') await storage.remove(trajectoryNoticeKey);
      else {
        const patch = message.settings;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('设置格式无效。');
        const legacy = Object.keys(patch).filter(key => legacySettingKeys.includes(key));
        if (legacy.length) throw Error(`设置项已合并为“操作轨迹”：${legacy.join('、')} 不再单独保存。`);
        await storage.set(Object.fromEntries(keys.filter(key => Object.hasOwn(patch, key)).map(key => [key, normalize(key, patch[key])])));
        // An explicit tier choice ends the one-time hint.
        if (Object.hasOwn(patch, 'trajectory')) await storage.remove(trajectoryNoticeKey);
      }
      return { settings: await read() };
    });
    pending = write.catch(() => {});
    return write;
  }

  return { read, handleMessage };
}
