import assert from 'node:assert/strict';
import test from 'node:test';
import { createSettingsStore, defaultSettings, settingsChanged } from '../adapters/shared/settings.js';

const expected = {
  autoGroup: true, defaultNewTabFront: false, hideOverlayOnScreenshot: true,
  groupPrefix: 'AI', groupColor: 'auto', trajectory: 'full', reuseTaskPage: true, taskIdleMinutes: 15,
  overlay: true, trajectoryExplicit: false,
};

function fixture(stored = {}) {
  const runtime = { id: 'extension', getURL: () => 'extension://emao/' };
  const api = { runtime, storage: { local: {
    async get(keys) { return Object.fromEntries(keys.map(key => [key, stored[key]])); },
    async set(patch) { Object.assign(stored, patch); },
    async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete stored[key]; },
  } } };
  return { api, sender: { id: runtime.id, url: 'extension://emao/panel.html' }, stored };
}

test('the trajectory setting has three validated values and the Camoufox default stays off', async () => {
  assert.deepEqual(defaultSettings('chromium'), expected);
  assert.deepEqual(defaultSettings('firefox'), expected);
  assert.deepEqual(defaultSettings('camoufox'), { ...expected, trajectory: 'off', overlay: false });
  const { api } = fixture({ autoGroup: false, groupPrefix: ' ', groupColor: 'navy', trajectory: 'turbo' });
  assert.deepEqual(await createSettingsStore(api, 'chromium').read(), { ...expected, autoGroup: false });
  assert.equal(settingsChanged({ trajectory: { oldValue: 'full', newValue: 'reduced' } }, 'local'), true);
  assert.equal(settingsChanged({ pointerMotion: { oldValue: 'off' } }, 'local'), false);
});

test('legacy switches migrate once into one trajectory value and are then removed', async () => {
  const off = fixture({ overlay: false, pointerMotion: 'smooth', showPresenceBar: true });
  assert.deepEqual(await createSettingsStore(off.api, 'chromium').read(), { ...expected, trajectory: 'off', overlay: false, trajectoryExplicit: true });
  assert.deepEqual(off.stored, { trajectory: 'off' });

  const reduced = fixture({ overlay: true, pointerMotion: 'off', showPresenceBar: true });
  assert.equal((await createSettingsStore(reduced.api, 'chromium').read()).trajectory, 'reduced');
  assert.deepEqual(reduced.stored, { trajectory: 'reduced' });

  const hidden = fixture({ overlay: true, pointerMotion: 'smooth', showPresenceBar: false });
  assert.equal((await createSettingsStore(hidden.api, 'chromium').read()).trajectory, 'off');

  const smooth = fixture({ overlay: true, pointerMotion: 'snappy', showPresenceBar: true });
  assert.equal((await createSettingsStore(smooth.api, 'chromium').read()).trajectory, 'full');

  // An explicit new choice is never overwritten by a later legacy read.
  const chosen = fixture({ trajectory: 'reduced', pointerMotion: 'off', overlay: false });
  assert.equal((await createSettingsStore(chosen.api, 'chromium').read()).trajectory, 'reduced');

  // Nothing stored means no preference: the page may honour the system
  // reduced-motion setting at runtime without any write.
  const fresh = fixture({});
  const read = await createSettingsStore(fresh.api, 'chromium').read();
  assert.equal(read.trajectoryExplicit, false);
  assert.deepEqual(fresh.stored, {});
});

test('a retired quick pointer style gets one hint and never overrides an old choice', async () => {
  // The retired style falls back to the adapter default and says so once.
  const snappy = fixture({ overlay: true, pointerMotion: 'snappy', showPresenceBar: true });
  const store = createSettingsStore(snappy.api, 'chromium');
  const first = await store.read();
  assert.equal(first.trajectory, 'full');
  assert.equal(first.trajectoryNotice, 'snappy');
  assert.deepEqual(snappy.stored, { trajectory: 'full', trajectoryNotice: 'snappy' });
  // A second read keeps the hint until it is dismissed; the tier never changes.
  assert.equal((await store.read()).trajectoryNotice, 'snappy');

  // An old off choice still wins and gets no hint.
  const off = fixture({ overlay: false, pointerMotion: 'snappy', showPresenceBar: true });
  const offRead = await createSettingsStore(off.api, 'chromium').read();
  assert.equal(offRead.trajectory, 'off');
  assert.equal(offRead.trajectoryNotice, undefined);
  assert.deepEqual(off.stored, { trajectory: 'off' });

  // A reduced legacy choice is preserved without a hint.
  const reduced = fixture({ overlay: true, pointerMotion: 'off', showPresenceBar: true });
  const reducedRead = await createSettingsStore(reduced.api, 'chromium').read();
  assert.equal(reducedRead.trajectory, 'reduced');
  assert.equal(reducedRead.trajectoryNotice, undefined);

  // An explicit new choice is never migrated and never hinted.
  const chosen = fixture({ trajectory: 'reduced', pointerMotion: 'snappy' });
  const chosenRead = await createSettingsStore(chosen.api, 'chromium').read();
  assert.equal(chosenRead.trajectory, 'reduced');
  assert.equal(chosenRead.trajectoryNotice, undefined);

  // Dismissing ends it, and so does choosing a tier.
  await store.handleMessage({ type: 'dismissTrajectoryNotice' }, snappy.sender);
  assert.equal((await store.read()).trajectoryNotice, undefined);
  assert.deepEqual(snappy.stored, { trajectory: 'full' });

  const again = fixture({ overlay: true, pointerMotion: 'snappy', showPresenceBar: true });
  const againStore = createSettingsStore(again.api, 'chromium');
  await againStore.read();
  await againStore.handleMessage({ type: 'setSettings', settings: { trajectory: 'off' } }, again.sender);
  const afterChoice = await againStore.read();
  assert.equal(afterChoice.trajectory, 'off');
  assert.equal(afterChoice.trajectoryNotice, undefined);
  assert.deepEqual(again.stored, { trajectory: 'off' });
});

test('settings writes validate patches, reject retired switches and serialize reset with edits', async () => {
  const { api, sender, stored } = fixture({ emaoPanelTheme: 'dark', paused: true });
  const store = createSettingsStore(api, 'camoufox');
  const set = settings => store.handleMessage({ type: 'setSettings', settings }, sender);
  assert.equal(store.handleMessage({ type: 'resetSettings' }, { ...sender, url: 'https://fixture.test' }), undefined);
  await assert.rejects(set(null), /设置格式/);
  await assert.rejects(set({ overlay: true }), /操作轨迹/);
  await assert.rejects(set({ pointerMotion: 'snappy' }), /操作轨迹/);
  await assert.rejects(set({ showPresenceBar: false }), /操作轨迹/);
  assert.deepEqual((await set({ groupPrefix: '  🐈1234567890终超出  ', groupColor: 'grey', trajectory: 'reduced',
    defaultNewTabFront: true, hideOverlayOnScreenshot: false, paused: false })).settings, {
    ...expected, trajectory: 'reduced', overlay: true, trajectoryExplicit: true, defaultNewTabFront: true, hideOverlayOnScreenshot: false,
    groupPrefix: '🐈1234567890终', groupColor: 'grey',
  });
  const reset = store.handleMessage({ type: 'resetSettings' }, sender);
  const edit = set({ groupPrefix: '  Emao  ' });
  assert.deepEqual((await reset).settings, { ...expected, trajectory: 'off', overlay: false });
  assert.deepEqual((await edit).settings, { ...expected, trajectory: 'off', overlay: false, groupPrefix: 'Emao' });
  assert.deepEqual(stored, { emaoPanelTheme: 'dark', paused: true, groupPrefix: 'Emao' });
});
