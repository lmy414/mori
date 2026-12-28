#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { BATCH_STEP_ACTIONS, MAX_BATCH_STEPS } from '../lib/batch.mjs';
import { browserRequest } from '../lib/client.mjs';
import { browserInstructions } from '../lib/browser-use/guidance.mjs';
import { registerBrowserUse } from '../lib/browser-use/mcp.mjs';
import { applyStateDirectoryOption } from '../lib/paths.mjs';
import metadata from '../package.json' with { type: 'json' };

const string = description => z.string().optional().describe(description);
const number = description => z.number().optional().describe(description);
const flag = description => z.boolean().optional().describe(description);
const conditionSchema = z.strictObject({
  ref: z.string().optional(), selector: z.string().optional(), role: z.string().optional(), name: z.string().optional(),
  state: z.enum(['ready', 'value', 'selected', 'bold', 'italic', 'center']), text: z.string().optional(),
});

const actionNames = [
  'browsers', 'bind', 'unbind', 'status', 'sequence', 'batch', 'observe', 'run', 'result', 'task_end', 'task_keep', 'task_pause', 'task_cleanup', 'task_touch',
  'open_browser', ...BATCH_STEP_ACTIONS,
];

// Local program interface: a versioned, data-only plan. The host validates and
// interprets it; the extension never receives a plan or any dynamic code.
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const targetFields = { ref: z.string().optional(), selector: z.string().optional(), role: z.string().optional(), name: z.string().optional() };
const targetSchema = z.strictObject(targetFields);
const planConditionSchema = z.strictObject({
  ...targetFields, target: targetSchema.optional(),
  state: z.enum(['ready', 'value', 'text', 'checked', 'selectedOption', 'selected', 'bold', 'italic', 'center', 'hidden']).optional(),
  text: z.string().optional(), gone: z.boolean().optional(), checked: z.boolean().optional(),
  var: z.string().optional(), equals: scalar.optional(), notEquals: scalar.optional(), contains: z.string().optional(),
  in: z.array(scalar).max(50).optional(), truthy: z.boolean().optional(), exists: z.boolean().optional(),
});
const planActionSchema = z.strictObject({
  type: z.literal('action').optional(), action: z.enum(['click', 'fill', 'type', 'insert_text', 'clear', 'select', 'check', 'hover', 'press', 'scroll']),
  ...targetFields, target: targetSchema.optional(), text: z.string().optional(), key: z.string().optional(), checked: z.boolean().optional(),
  x: z.number().optional(), y: z.number().optional(), timeout: z.number().int().min(0).max(30000).optional(),
  frameId: z.number().int().optional(), frameRef: z.string().optional(), frame: z.string().optional(),
  expect: planConditionSchema.optional(), skipIfSatisfied: z.boolean().optional(), spend: z.boolean().optional(), costSummary: z.string().optional(),
});
const planNodeSchema = z.lazy(() => z.union([
  planActionSchema,
  z.strictObject({ type: z.literal('if'), condition: planConditionSchema, then: z.array(planNodeSchema).min(1), else: z.array(planNodeSchema).min(1).optional() }),
  z.strictObject({ type: z.literal('foreach'), list: z.union([z.array(scalar).min(1).max(20), z.strictObject({ var: z.string() })]),
    item: z.string(), index: z.string().optional(), maxIterations: z.number().int().min(1).max(20).optional(), steps: z.array(planNodeSchema).min(1) }),
  z.strictObject({ type: z.literal('waitFor'), condition: planConditionSchema, timeout: z.number().int().min(0).max(30000).optional() }),
  z.strictObject({ type: z.literal('assert'), condition: planConditionSchema }),
  z.strictObject({ type: z.literal('extract'), name: z.string(),
    from: z.union([z.strictObject({ var: z.string() }), z.strictObject({ ...targetFields, target: targetSchema.optional(),
      property: z.enum(['value', 'name', 'text', 'checked', 'selectedOption', 'visible', 'role']).optional() })]) }),
]));
const planSchema = z.strictObject({ version: z.literal(1), timeoutMs: z.number().int().min(100).max(60000).optional(), steps: z.array(planNodeSchema).min(1) });

const stepShape = {
  pageId: string('page ID'), revision: number('revision'), ref: string('current observe or snapshot ref'), selector: string('CSS selector'),
  index: number('match index'), frameId: number('frame ID'), frameRef: string('iframe ref'), frame: string('iframe selector'),
  role: string('ARIA role'), name: string('exact accessible name'), query: string('search text'), text: string('text/value'),
  url: string('URL'), key: string('key chord'), script: string('JavaScript'),
  world: z.enum(['isolated', 'main']).optional().describe('world'), compact: flag('compact snapshot'),
  condition: conditionSchema.optional().describe('postcondition'),
  guard: z.strictObject({ before: conditionSchema.optional(), after: conditionSchema.optional(), skipIfSatisfied: z.boolean().optional(), timeout: z.number().int().min(0).max(3000).optional() }).optional().describe('bounded guard'),
  diagnostics: flag('timing'), includeHidden: flag('include hidden'), offset: number('snapshot offset'), limit: number('snapshot limit'), maxText: number('text limit'),
  x: number('x'), y: number('y'), x2: number('x2'), y2: number('y2'), dx: number('horizontal delta'), dy: number('vertical delta'), ctrl: flag('Control wheel'),
  button: z.enum(['left', 'middle', 'right', 'back', 'forward']).optional().describe('mouse button'), files: z.array(z.string()).optional().describe('local files'),
  mode: z.enum(['input', 'cdp', 'drop']).optional().describe('upload mode'), src: string('download URL'), filename: string('download filename'),
  saveAs: string('save path'), saveTo: string('save path'), timeout: number('timeout'), gone: flag('wait for absence'), checked: flag('checked state'),
  raw: flag('screenshot：返回原始像素（PNG，不缩放不压缩）'),
  maxDimension: number('screenshot：长边上限，320–4096，默认 1280'),
  format: z.enum(['png', 'jpeg']).optional().describe('screenshot 输出格式，默认 jpeg'),
  quality: number('screenshot：JPEG 质量 20–95，默认 72'),
  observe: flag('open/new_page/navigate：false 时不附带当前观察'),
  accept: flag('accept dialog'), fullPage: flag('full page'), showOverlay: flag('show overlay'), double: flag('double click'), newTab: flag('new tab'),
  front: flag('foreground tab'), autoGroup: flag('auto group'), overlay: flag('visible pointer'), spend: flag('spend action'), costSummary: string('cost summary'), confirmId: string('confirmation ID'),
};

const stepSchema = z.strictObject({
  action: z.enum(BATCH_STEP_ACTIONS),
  // Top-level properties already explain the same arguments. Keep identical
  // accepted types, without transmitting the descriptions twice per turn.
  ...Object.fromEntries(Object.entries(stepShape).map(([key, schema]) => [key, schema.meta({ description: undefined })])),
});
const operationSchema = z.strictObject({
  action: z.enum(['fill', 'click', 'press', 'select', 'check', 'hover', 'scroll', 'wait', 'upload', 'verify', 'snapshot']),
  ref: z.string().optional(), selector: z.string().optional(), role: z.string().optional(), name: z.string().optional(),
  text: z.string().optional(), key: z.string().optional(), checked: z.boolean().optional(), timeout: z.number().int().min(0).max(3000).optional(),
  files: z.array(z.string()).optional(), mode: z.enum(['input', 'cdp', 'drop']).optional(), x: z.number().optional(), y: z.number().optional(),
});

const inputSchema = z.strictObject({
  action: z.enum(actionNames),
  browserId: string('浏览器身份，默认绑定时可省略'),
  ...stepShape,
  operations: z.array(operationSchema).min(1).max(MAX_BATCH_STEPS).optional().describe('Same-page steps by exact name or ref. Example: [{"action":"fill","name":"Title","text":"Draft"},{"action":"click","name":"Save"}]. A final click already waits and observes. Use wait only for a specific control by name/ref (0–3000 ms), never for a delay. Optional final snapshot.'),
  steps: z.array(stepSchema).min(1).max(MAX_BATCH_STEPS).optional().describe(`Serial actions, 1-${MAX_BATCH_STEPS} steps.`),
  taskId: string('task ID'), keepPageIds: z.array(z.string()).optional().describe('pages to keep'), waiting: flag('waiting for user'), paused: flag('pause task'),
  operationId: string('idempotent run ID'), observationId: string('bound observation'), baseline: string('"last", "none" or observationId'),
  viewport: flag('only controls inside the viewport'), within: targetSchema.optional().describe('container scope'),
  observation: flag('run: true to read the page once after completion. result: false to skip the read.'),
  plan: planSchema.optional().describe('version 1 plan for run'),
});

export async function runMcpServer() {
  const fallbackSessionId = randomUUID();
  const configuredSessionId = typeof process.env.EMAO_AGENT_SESSION_ID === 'string'
    ? process.env.EMAO_AGENT_SESSION_ID.trim() : '';
  const defaultBrowserId = process.env.EMAO_BROWSER_DEFAULT_BROWSER || undefined;
  const bindings = new Map();
  const programs = process.env.MORI_BROWSER_TOOLS !== 'legacy';
  const server = new McpServer({ name: 'emao-browser-mcp-server', version: metadata.version },
    programs ? { instructions: browserInstructions } : undefined);
  server.server.onerror = error => console.error(error.message);

  // A single MCP process can serve several agent conversations. Bind and unbind
  // each conversation independently, while keeping the process default browser
  // for sessions that never bind one.
  function sessionIdFor(extra) {
    if (configuredSessionId) return configuredSessionId;
    const fromMeta = extra?._meta?.['ai.opencode/sessionID'];
    return typeof fromMeta === 'string' && fromMeta.trim() ? fromMeta.trim() : fallbackSessionId;
  }
  function bindingFor(sessionId) {
    if (!bindings.has(sessionId)) bindings.set(sessionId, defaultBrowserId);
    return bindings.get(sessionId);
  }

  if (programs) {
    registerBrowserUse(server, { sessionIdFor, bindingFor, bindings });
    await server.connect(new StdioServerTransport());
    return;
  }

  server.registerTool('emao_browser', {
    title: 'Mori',
    description: '操作已连接的浏览器。用户已明确给出当前页的控件名称时，直接用精确 name 或 role+name 操作，扩展会核验目标唯一。单步用 click、fill 等，同页已知多步优先一次 sequence，operations 按顺序列出动作，可在末尾加 snapshot。普通点击和序列末次点击自动等待并返回 observation。先读 alerts[].text 和正文，settle.busyCleared 表示已观察到页面结束忙碌。结果已符合请求时直接答复，不追加等待或重复读取。仅当结果缺失或 settle.pending 时按需复查，禁止重放。sequence 的 wait 必须指定要等的控件。单浏览器或已绑定时省略 browserId，单页或已有任务页时省略 pageId，无需先 status、browsers、list_pages。多页且没有任务页时先 list_pages 选定 pageId，不能猜测。目标未知先 observe，当前观察的 ref 可直接操作。open 和 navigate 默认附观察。复杂条件用 run，传 operationId 和 plan {version:1,steps:[...]}，run 需要页面结果时传 observation:true，result 只读回执。跨页用 batch。遇到 STALE_REF 或 STALE_TARGET 重新观察并核实，禁止重放已执行动作。花费确认须先征得用户同意，以相同 click 参数和 confirmId 单次重调。已知花费坐标点击须 spend:true。',
    inputSchema,
  }, async ({ action, browserId, ...params }, extra) => {
    const sessionId = sessionIdFor(extra);
    if (action === 'unbind') {
      bindings.set(sessionId, undefined);
      const result = { bound: null };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    }

    if (action === 'sequence') {
      if (!params.operations || params.steps !== undefined) throw Error('sequence 需要 operations。');
    } else if (params.operations !== undefined) throw Error('operations 只能用于 sequence。');
    if (action === 'run') {
      if (!params.plan) throw Error('run 需要 plan。');
      if (!params.operationId) throw Error('run 需要 operationId。');
    } else if (params.plan !== undefined) throw Error('plan 只能用于 run。');
    if (action === 'batch') {
      if (!Array.isArray(params.steps) || params.steps.length < 1 || params.steps.length > MAX_BATCH_STEPS) {
        throw Error(`batch 需要 steps，包含 1 至 ${MAX_BATCH_STEPS} 个动作。`);
      }
    } else if (params.steps !== undefined) {
      throw Error('steps 只能用于 batch。');
    }

    const result = await browserRequest({
      action, ...params, browserId: browserId || bindingFor(sessionId) || undefined, sessionId,
      clientName: server.server.getClientVersion()?.name,
    }, extra.signal);
    extra.signal.throwIfAborted();
    if (action === 'bind') bindings.set(sessionId, result.id);
    else if (!browserId && !bindingFor(sessionId) && typeof result.browserId === 'string') bindings.set(sessionId, result.browserId);

    const content = [{ type: 'text', text: JSON.stringify(result) }];
    if (action === 'screenshot' && result.file && result.saved !== true) {
      const image = await readFile(result.file, { signal: extra.signal });
      content.push({ type: 'image', data: image.toString('base64'), mimeType: result.mimeType || 'image/png' });
    }
    return { content, structuredContent: result };
  });

  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    applyStateDirectoryOption(process.argv.slice(2));
    await runMcpServer();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
