import './_env.mjs';
import { DATA } from './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

// 测试自己的迷你词库（数据目录优先于随仓库带的快照，所以真快照不会被碰到）
const tdb = new DatabaseSync(join(DATA, 'memes.db'));
tdb.exec('CREATE TABLE memes (title TEXT PRIMARY KEY, slug TEXT, tags TEXT, usage TEXT, origin TEXT, other TEXT, summary TEXT)');
tdb.prepare('INSERT INTO memes VALUES (?,?,?,?,?,?,?)').run('本地梗', 'ben-di', '测试、本地', '本地梗的用法说明', '本地梗的出处说明', '', '');
tdb.close();

const meme = await import('../qq/meme.mjs');

// 假的 cnmeme.wiki：搜索按词给不同结果，详情给带小标题的 HTML
let calls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  calls++;
  const u = String(url);
  const json = (o) => ({ ok: true, status: 200, json: async () => o });
  if (u.includes('?q=')) return json({ items: decodeURIComponent(u).includes('在线梗') ? [{ title: '在线梗', slug: 'zai-xian' }] : [{ title: '不相干的', slug: 'nope' }] });
  if (u.endsWith('/zai-xian')) return json({ item: { title: '在线梗', slug: 'zai-xian', tags: ['网络'], content_html: '<h2>怎么用</h2><p>用来接话的用法</p><h2>出处</h2><p>某个直播间</p>' } });
  return json({ item: { title: '不相干的', slug: 'nope', content_html: '' } });
};

test('黑话优先：号主教的词直接命中，句子里的完整词也算', async () => {
  const r = meme.addTerm('烧钱', '形容某项爱好花费极高');
  assert.equal(r.ok, true);
  assert.match(await meme.lookup('烧钱'), /【群内黑话】烧钱/);
  assert.match(await meme.lookup('这游戏也太烧钱了吧'), /【群内黑话】烧钱/);
  assert.equal(meme.listTerms().length, 1);
  assert.equal(meme.addTerm('这个标题长得离谱肯定超过十六个字了吧', 'x').ok, false);
  assert.equal(meme.delTerm('没有的词'), false);
});

test('在线命中：按「怎么用/出处」拆节，详情落盘后第二次不再拉详情', async () => {
  const n0 = calls;
  const t = await meme.lookup('在线梗');
  assert.match(t, /【梗百科】在线梗/);
  assert.match(t, /【怎么用 \/ 怎么接】\n用来接话的用法/);
  assert.match(t, /【出处（只用来理解，别照搬）】\n某个直播间/);
  assert.match(t, /cnmeme\.wiki\/词条\/zai-xian$/);
  assert.equal(calls, n0 + 2, '搜索 + 详情各一次');
  const t2 = await meme.lookup('在线梗');
  assert.equal(calls, n0 + 3, '第二次只搜索，详情走本地缓存');
  assert.match(t2, /怎么用/);
});

test('在线没有 → 本地全量词库兜底（完整标题出现在句子里也算）', async () => {
  const t = await meme.lookup('这什么本地梗啊');
  assert.match(t, /【梗百科】本地梗/);
  assert.match(t, /没有同名条目，这条标题是「本地梗」/);
  assert.match(t, /本地梗的用法说明/);
  assert.match(t, /（本地词库）$/);
  const exact = await meme.lookup('本地梗'); // 精确命中就不带「没有同名条目」注
  assert.match(exact, /【梗百科】本地梗/);
  assert.doesNotMatch(exact, /没有同名条目/);
});

test('memeText：没教过就是空的；教过的黑话给聊天提示带意思', async () => {
  // 只清小词库，不动 memes.db（本文件其它用例建的本地快照）
  const { writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const f = join(DATA, 'meme-terms.json');
  rmSync(f, { force: true });
  // 模块在 import 时缓存了 db 句柄，但 terms 每次现读，这里清掉后就是「没教过」
  assert.equal(meme.memeText(), '');
  meme.addTerm('上船', '指加入了某个坑');
  try {
    const t = meme.memeText();
    assert.match(t, /上船/);
    assert.match(t, /指加入了某个坑/);
    assert.match(t, /接得住/, '提示里带「接梗」分寸');
    assert.ok(!/别硬塞|一场最多一个/.test(t), '不再压着不让用');
  } finally { rmSync(f, { force: true }); }
});

test('memeText：未用过的黑话按日期覆盖轮换，全用过之后才转口癖措辞', async () => {
  const { writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const f = join(DATA, 'meme-terms.json');
  const terms = Object.fromEntries(['甲词', '乙词', '丙词', '丁词', '戊词', '己词', '庚词', '辛词', '壬词', '癸词']
    .map((n) => [n, { meaning: '意思', by: '号主', at: '2026-11-01' }]));
  writeFileSync(f, JSON.stringify(terms));
  try {
    const a = meme.memeText(3, '2026-11-20');
    const b = meme.memeText(3, '2026-11-21');
    assert.match(a, /先都认熟/);
    assert.notEqual(a, b, '不同日期轮换，不固定前 3 个');
    assert.equal(meme.memeText(3, '2026-11-20'), a, '同一天稳定（前缀缓存友好）');
    writeFileSync(f, JSON.stringify(Object.fromEntries(Object.entries(terms).map(([n, e]) => [n, { ...e, used: 1 }]))));
    assert.match(meme.memeText(3, '2026-11-20'), /已经是你自己会用的词了/);
  } finally { rmSync(f, { force: true }); }
});

test('memeQuestion：只直通明确的词义问句，不误伤普通聊天', () => {
  assert.equal(meme.memeQuestion('上船是什么梗'), '上船');
  assert.equal(meme.memeQuestion('「大水理论」啥意思'), '大水理论');
  assert.equal(meme.memeQuestion('他说的上船是什么意思'), '上船');
  assert.equal(meme.memeQuestion('[小零同学] 上船是什么梗啊'), '上船');
  assert.equal(meme.memeQuestion('你什么意思'), '');
  assert.equal(meme.memeQuestion('这个梗什么意思'), '');
  assert.equal(meme.memeQuestion('随便聊聊'), '');
});

test('在线连不上 → 本地兜底；本地也没有 → 未收录 + 10 分钟不重查', async () => {
  globalThis.fetch = async () => { throw new Error('网络炸了'); };
  assert.match(await meme.lookup('说个本地梗'), /【梗百科】本地梗/);
  const miss = await meme.lookup('查无此词xyz');
  assert.match(miss, /没有收录「查无此词xyz」/);
  assert.match(miss, /按画面和上下文的意思直接接住他/, '只给正向动作：直接接意思');
  assert.doesNotMatch(miss, /给你自己看的|别在回复里说|脑子里/, '不给元指令——教她审视自己输出反而诱发元自我检讨');
  let net = 0;
  globalThis.fetch = async () => { net++; throw new Error('网络炸了'); };
  await meme.lookup('查无此词xyz');
  assert.equal(net, 0, '刚查过没有的词不打接口');
  globalThis.fetch = realFetch;
});
