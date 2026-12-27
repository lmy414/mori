import { watchLanguage } from './i18n.js';
import { createTheme } from './theme.js';

const labels = {
  title: ['允许这次操作吗？', 'Allow this action?'],
  siteLabel: ['当前网站', 'Current site'],
  targetLabel: ['网页提供的目标名称', 'Target label from the page'],
  warning: ['此操作可能产生费用或对外提交信息。请先在原页面核对内容和金额。关闭窗口将取消操作。', 'This may incur charges or submit information. Review the details and amount on the original page. Closing this window cancels the action.'],
  cancel: ['取消', 'Cancel'],
  allow: ['仅允许这一次', 'Allow once']
};
const element = id => document.getElementById(id);
const request = choice => chrome.runtime.sendMessage({
  type: 'mori_browser_approval', nonce: location.hash.slice(1), choice
});
let decided = false;
async function decide(event, allow) {
  if (decided || !event.isTrusted || (allow && (element('allow').disabled || document.hidden))) return;
  decided = true;
  element('allow').disabled = element('cancel').disabled = true;
  try { await request(allow); } finally { window.close(); }
}
element('cancel').addEventListener('click', event => decide(event, false));
element('allow').addEventListener('click', event => decide(event, true));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') void decide(event, false);
});
async function open() {
  await createTheme(chrome).ready;
  await watchLanguage(chrome, language => {
    document.documentElement.lang = language;
    for (const [id, text] of Object.entries(labels)) element(id).textContent = text[language === 'en' ? 1 : 0];
  });
  const details = await request();
  if (!details?.origin || !details?.label) return window.close();
  element('site').textContent = details.origin;
  element('target').textContent = details.label;
  element('allow').disabled = false;
  element('cancel').focus();
}
void open().catch(() => window.close());
