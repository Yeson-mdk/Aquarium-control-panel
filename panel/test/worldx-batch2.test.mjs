import './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as store from '../store.mjs';
import * as memory from '../memory.mjs';

// 批次②：计划接线 + 挂起判定 + 三通道护栏。全程假模型/假数据，不碰线上。

// ─── 计划层：worldx_session 六步（白名单 / 日上限 / 不叠反馈 / 总开关）─────
test('plan：worldx_session 在白名单里；总开关关时撞上限直接变 rest，不排小镇', async () => {
  const llmQueue = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      llmQueue.push(JSON.parse(body));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ slots: [
        { key: '辰', type: 'worldx_session', goal: '去夜市逛逛' },
        { key: '午', type: 'worldx_session', goal: '再去一次' },
      ] }) } }], usage: { total_tokens: 50 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    store.writeConfig({
      llm: { baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fake' },
      enabled: true, windows: ['辰', '午'], morningPlan: true,
      worldx: { enableWorldXSession: false },
    });
    store.writeSecrets({ llmApiKey: 'test' });
    const auto = await import('../autopilot.mjs');
    const now = Date.now();
    const today = store.localDate(new Date(now));
    const slots = [
      { key: '辰', label: '辰时', start: now - 3600_000, end: now + 3600_000, at: now - 60_000, status: 'pending' },
      { key: '午', label: '午时', start: now, end: now + 7200_000, at: now + 60_000, status: 'pending' },
    ];
    const st = store.readState();
    st.plans = { [today]: slots }; st.plannedOn = null; st.replanCount = {};
    store.writeState(st);

    const plan = await auto.morningPlan();
    assert.equal(plan[0].type, 'rest', '总开关关，第一格 worldx_session 回退 rest');
    assert.equal(plan[0].goal, undefined, '歇着的格子不留 goal');
    assert.equal(plan[1].type, 'rest', '第二格同样回退');
    const sent = JSON.stringify(llmQueue[0]);
    assert.doesNotMatch(sent, /worldx_session/, '开关关时提示词白名单里不出现小镇（不白白占格）');

    // 打开开关：第一格落位、第二格撞 INNER_DAILY_MAX 变 rest
    const st2 = store.readState(); st2.plannedOn = null;
    for (const s of st2.plans[today]) { s.type = undefined; s.goal = undefined; s.status = 'pending'; }
    store.writeState(st2);
    store.writeConfig({ worldx: { enableWorldXSession: true } });
    // 垫一条今天的成功计数，模拟今天已经开过一场
    store.logAction({ kind: 'worldx_session', source: 'worldx', ok: true, detail: '已经去过一场' });
    const plan2 = await auto.morningPlan();
    assert.ok(plan2.every((s) => s.type === 'rest'), '撞每天 1 格上限，第二场也挡掉');
    const sent2 = JSON.stringify(llmQueue.at(-1));
    assert.match(sent2, /worldx_session/, '开关开时白名单里有小镇');
    assert.match(sent2, /每天最多排一个/, '上限规则进了提示词');

    // 三通道：世界格子不叠反馈记忆（PLAN_FB_KIND 不含它）
    const before = memory.memoryView(100).total;
    auto.recordSlotFeedback({ type: 'worldx_session', goal: '逛逛' }, '开了场会话');
    assert.equal(memory.memoryView(100).total, before, 'worldx_session 不叠反馈记忆');
  } finally { server.close(); }
});

// ─── 挂起判定：纯函数，覆盖四种原因 ──────────────────────────
test('worldxSuspendReason：叫停 > 3.5 约定 > 时辰到点 > 预算触顶 > 时长上限', async () => {
  const auto = await import('../autopilot.mjs');
  const now = Date.now();
  const cfg = { worldx: { enableWorldXSession: true, tokenBudgetPerSession: 8000, maxSessionMinutes: 40 } };
  const wx = { status: 'active', startedAt: new Date(now - 10 * 60_000).toISOString(), sessionEnd: now + 30 * 60_000, tokenBaseline: 1000 };

  assert.equal(auto.worldxSuspendReason({ ...wx, status: 'idle' }, now, cfg), null, '没会话不挂');
  assert.equal(auto.worldxSuspendReason(wx, now, cfg, { paused: true, due: true }), 'owner_pause', '叫停优先级最高');
  assert.equal(auto.worldxSuspendReason(wx, now, cfg, { due: true }), 'due_task_preempt', '约定抢占第二');
  assert.equal(auto.worldxSuspendReason(wx, now + 31 * 60_000, cfg), 'timeslot_end', '时辰到点第三');
  assert.equal(auto.worldxSuspendReason(wx, now, cfg, { wxTokens: 1000 + 8000 }), 'token_budget', '预算触顶第四');
  assert.equal(auto.worldxSuspendReason(
    { ...wx, sessionEnd: null, startedAt: new Date(now - 41 * 60_000).toISOString() }, now, cfg,
  ), 'session_timeout', '兜底：单场时长上限');
  assert.equal(auto.worldxSuspendReason(wx, now, cfg, { wxTokens: 1000 + 7999 }), null, '预算没到不挂');
  assert.equal(auto.worldxSuspendReason(wx, now, { ...cfg, worldx: { ...cfg.worldx, enableWorldXSession: false } }), 'config_off', '总开关中途关掉也要挂');
});

test('dueTaskSoon：只认 bot 的 pending 约定，15 分钟窗口内（含刚过点的）才算', async () => {
  const auto = await import('../autopilot.mjs');
  const now = Date.now();
  const mk = (type, status, at, executor = 'bot') => ({ type, status, at, executor });
  assert.equal(auto.dueTaskSoon([mk('appointment', 'pending', now + 10 * 60_000)], now), true, '10 分钟后赴约 → 抢占');
  assert.equal(auto.dueTaskSoon([mk('job', 'pending', now - 30_000)], now), true, '刚过点还没执行 → 抢占');
  assert.equal(auto.dueTaskSoon([mk('appointment', 'pending', now + 30 * 60_000)], now), false, '半小时后不急');
  assert.equal(auto.dueTaskSoon([mk('appointment', 'done', now + 10 * 60_000)], now), false, '做完了不抢');
  assert.equal(auto.dueTaskSoon([mk('appointment', 'pending', now + 10 * 60_000, 'panel')], now), false, '面板派的不算约定');
});

// ─── 护栏②③：洞察隔离提示词 + 身份不接 + 对账陷阱域感知 ────────
test('护栏：insight 提示词有虚构隔离硬规则；maybeEvolvePersona 排除 physical 域', async () => {
  const mindSrc = (await import('node:fs')).readFileSync(new URL('../mind.mjs', import.meta.url), 'utf-8');
  const rule = mindSrc.slice(mindSrc.indexOf('- 只许归纳上面给出的记忆'), mindSrc.indexOf('- 洞察可以是关于朋友'));
  assert.match(rule, /小世界·/, '洞察提示词里点名小世界前缀');
  assert.match(rule, /不许从虚构互动里归纳关于真实朋友的结论/, '硬规则在：不许拿虚构社交归纳真人');
  assert.match(mindSrc, /const virtual = \(e\) => e\.domain === 'physical' \|\| String\(e\.text \|\| ''\)\.startsWith\('小世界·'\)/, '身份通道显式排除虚构记忆');
  assert.match(mindSrc, /&& !pub\(e\) && !virtual\(e\)/, '排除真的接进了证据白名单的 filter');
});

test('护栏：recall-check 虚构陷阱只抓泄漏进真实记忆的，小世界记忆被召回不算', async () => {
  const rc = await import('../recall-check.mjs');
  const fake = [
    { domain: 'physical', text: '小世界·摊主老王 说今天的鱼很新鲜' },
    { text: '小世界·摊主老王 请我喝了杯茶' }, // 没打 domain 但带前缀，也不算
  ];
  assert.equal(rc.fictionLeak(fake).length, 0, '正当的小世界记忆不算串场');
  const leak = [
    ...fake,
    { kind: 'self', text: '摊主老王 这样的朋友真热情' }, // 从虚构归纳出的 self 洞察泄漏了
  ];
  assert.equal(rc.fictionLeak(leak).length, 1, '不带前缀/非 physical 的泄漏被抓出来');
  const rcSrc = (await import('node:fs')).readFileSync(new URL('../recall-check.mjs', import.meta.url), 'utf-8');
  assert.match(rcSrc, /'摊主老王'/, '陷阱集里有虚构居民查询');
});

// ─── 前端静态约束 ────────────────────────────────────────────
test('UI：小镇状态卡挂上了、计划标签有线下小镇、记忆域图标区分 physical', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../public/app.js', import.meta.url), 'utf-8');
  assert.match(src, /renderWorldxCard\(\$\('#wxCard'\)\)/, '自动养号页挂了小镇状态卡');
  assert.match(src, /worldx_session: '🏘️ 线下小镇'/, '计划时间线有小镇标签');
  assert.match(src, /e\.domain === 'physical' \? '🏘️'/, '小世界记忆用 🏘️ 图标');
  assert.match(src, /worldxToken/, '设置页能把令牌存进 secrets');
});

test('面板：/worldx/ 回调放行 Docker 服务名 Host，别的路径仍只认 IP', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../panel.mjs', import.meta.url), 'utf-8');
  assert.match(src, /function hostOK\(h, allowServiceNames = false\)/, 'hostOK 支持服务名开关');
  assert.match(src, /allowServiceNames && \(s === 'yangyu-panel' \|\| s === 'worldx'\)/, '只放行两个已知服务名');
  assert.match(src, /const svc = path\.startsWith\('\/worldx\/'\)/, '仅 /worldx/ 路径启用');
  assert.match(src, /if \(!allowed\(req, p\)\)/, '鉴权时传入了路径');
});
