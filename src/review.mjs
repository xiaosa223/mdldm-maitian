// 单期复盘（发布后第 1/3/7 天）和周报：只用麦田自己攒的数据（流量采样、每日流量、粉丝、站点）
import { db, getMeta, episodes, getTasks, NAMES } from './db.mjs';
import { SITE, matchesSiteData } from './site.mjs';

const PL = ['bilibili', 'douyin', 'xhs', 'channels', 'kuaishou', 'zhihu', 'youtube', 'x', 'instagram', 'threads', 'zsz'].filter(p => p !== 'zsz' || !SITE?.salesOnly);
const DAY = 864e5;
const fmt = (n) => n == null ? '–' : Math.round(n).toLocaleString('en-US');
const pct = (a, b, d = 1) => b ? (a / b * 100).toFixed(d) + '%' : '–';
const bj = (t) => new Date(t + 8 * 3600e3).toISOString();           // 北京时间的 ISO 串
const dayOf = (t) => bj(t).slice(0, 10);
const publicTime = task => task.state === 'published' && task.public_evidence && task.url
  ? Date.parse(task.published_at) : NaN;
const publicTimes = ep => getTasks(ep.id).map(publicTime).filter(Number.isFinite);
const earliest = ep => Math.min(...publicTimes(ep));
const short = (n) => (n || '').split(/[｜|]/)[0].trim();
const pjOf = (id) => { try { return JSON.parse((db.prepare('SELECT project FROM snapshots WHERE episode_id=?').get(id) || {}).project || '{}'); } catch { return {}; } };
// 和网页一致：publish.json 里写了 nick 就用它，否则取标题第一个标点前那段
const nickOf = (e) => pjOf(e.id).nick || (short(e.name).split(/[，,？?！!：:。]/)[0].trim() || short(e.name)).slice(0, 16);

// 某期某平台在时间 t 时的数据：优先用 6 小时一次的采样，没有就用每日流量里不晚于那天的最后一条
function at(eid, p, t) {
  const s = db.prepare('SELECT * FROM samples WHERE episode_id=? AND platform=? AND ts<=? ORDER BY ts DESC LIMIT 1').get(eid, p, new Date(t).toISOString().slice(0, 16));
  const m = db.prepare('SELECT * FROM metrics WHERE episode_id=? AND platform=? AND day<=? ORDER BY day DESC LIMIT 1').get(eid, p, dayOf(t));
  const r = s && (!m || s.ts.slice(0, 10) >= m.day) ? s : m;
  return r ? { views: r.views || 0, likes: r.likes || 0, comments: r.comments || 0, favorites: r.favorites || 0, shares: r.shares || 0 } : null;
}
const inter = m => m ? m.likes + m.comments + m.favorites + m.shares : 0;

function sameAgeSample(eid, task, publishedAt, cutoff) {
  const from = new Date(publishedAt).toISOString();
  const to = new Date(cutoff).toISOString();
  const row = db.prepare(`SELECT *, collected_at AS observed FROM metrics
    WHERE episode_id=? AND platform=? AND collected_at BETWEEN ? AND ? AND views IS NOT NULL
    ORDER BY collected_at DESC LIMIT 1`).get(eid, task.platform, from, to);
  const sample = db.prepare(`SELECT *, ts || ':00.000Z' AS observed FROM samples
    WHERE episode_id=? AND platform=? AND ts BETWEEN ? AND ? AND views IS NOT NULL
    ORDER BY ts DESC LIMIT 1`).get(eid, task.platform, from.slice(0, 16), to.slice(0, 16));
  // samples.ts 只有分钟，起始分钟无法确定先采样还是先发布。
  const eligible = sample?.observed >= from && sample.observed <= to ? sample : null;
  const selected = eligible && (!row || eligible.observed >= row.observed) ? eligible : row;
  if (!selected) return null;
  return {
    views: selected.views, likes: selected.likes || 0, comments: selected.comments || 0,
    favorites: selected.favorites || 0, shares: selected.shares || 0,
    ageHours: (Date.parse(selected.observed) - publishedAt) / 3600e3,
  };
}

function snapshot(ep, ageDays, now) {
  const rows = [], pending = [];
  for (const task of getTasks(ep.id)) {
    if (!PL.includes(task.platform) || task.state === 'skipped') continue;
    const p = task.platform, publishedAt = publicTime(task), cutoff = publishedAt + ageDays * DAY;
    const m = Number.isFinite(publishedAt) && cutoff <= now ? sameAgeSample(ep.id, task, publishedAt, cutoff) : null;
    if (m) rows.push({ p, m, publishedAt });
    else pending.push({ p, state: !Number.isFinite(publishedAt) ? 'missing-publication' : cutoff > now ? 'not-due' : 'missing-sample' });
  }
  return { rows, pending, views: rows.reduce((sum, r) => sum + r.m.views, 0), ints: rows.reduce((sum, r) => sum + inter(r.m), 0) };
}
const fansGain = (from, to) => {
  const out = {}; let sum = 0;
  for (const p of PL) {
    const a = db.prepare('SELECT total FROM followers WHERE platform=? AND day<=? ORDER BY day DESC LIMIT 1').get(p, dayOf(from));
    const b = db.prepare('SELECT total FROM followers WHERE platform=? AND day<=? ORDER BY day DESC LIMIT 1').get(p, dayOf(to));
    if (a && b && p !== 'zsz') { out[p] = b.total - a.total; sum += out[p]; }
  }
  return { out, sum };
};
const siteSum = (from, to, includeStart = false) => !matchesSiteData(getMeta('siteShopName')) ? null : db.prepare(`SELECT SUM(reg) reg, SUM(vip) vip, SUM(orders) orders, SUM(revenue) revenue${SITE?.salesOnly ? ', SUM(refund) refund' : ''} FROM site_daily WHERE day${includeStart ? '>=' : '>'}? AND day<=?`).get(dayOf(from), dayOf(to));
const money = n => n == null ? '–' : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const campaignOf = (ep) => (JSON.stringify(pjOf(ep.id).platforms || {}).match(/utm_campaign=([\w-]+)/) || [])[1] || '';

// 结构化复盘：网页和飞书卡片共用
export function review(ep, ageDays, now = Date.now()) {
  const cur = snapshot(ep, ageDays, now);
  const other = episodes().filter(e => e.id !== ep.id && (ep.episode == null || e.episode == null || e.episode < ep.episode));
  const histories = other.map(e => ({ e, rows: snapshot(e, ageDays, now).rows }));
  const paired = cur.rows.flatMap(current => {
    const previous = histories.flatMap(({ e, rows }) => rows.filter(row => row.p === current.p && row.publishedAt < current.publishedAt)
      .map(row => ({ ...row, id: e.id, nick: nickOf(e), episode: e.episode })))
      .sort((a, b) => (b.episode ?? 0) - (a.episode ?? 0) || b.publishedAt - a.publishedAt)[0];
    return previous ? [previous] : [];
  });
  const prev = paired.length ? {
    rows: paired, views: paired.reduce((sum, r) => sum + r.m.views, 0),
    currentViews: cur.rows.filter(row => paired.some(p => p.p === row.p)).reduce((sum, row) => sum + row.m.views, 0),
  } : null;
  const from = earliest(ep), to = Math.min(now, from + ageDays * DAY);
  const fans = Number.isFinite(from) && to >= from ? fansGain(from, to) : { sum: 0, out: {} };
  const camp = campaignOf(ep), conv = SITE?.salesOnly ? null : camp && db.prepare('SELECT * FROM site_campaigns WHERE campaign=?').get(camp);
  const site = SITE && Number.isFinite(from) && to >= from ? siteSum(from, to) : null;
  return { ep: { id: ep.id, episode: ep.episode, name: ep.name, nick: nickOf(ep) }, ageDays, cur, prev, fans, conv, site };
}

export function reviewText(r) {
  const { ep, ageDays, cur, prev, fans, conv, site } = r;
  const L = [`📈 第 ${ep.episode ?? '?'} 期发布 ${ageDays} 天复盘｜${ep.nick}`];
  L.push(cur.rows.length ? `可比样本播放 ${fmt(cur.views)}，互动 ${fmt(cur.ints)}，互动率 ${pct(cur.ints, cur.views)}` : '当前没有满足时间条件的样本');
  if (prev && prev.views) {
    const k = prev.currentViews / prev.views;
    L.push(`同龄对比：可配对平台第 ${ageDays} 天合计 ${fmt(prev.views)}，这一期是它的 ${k >= 1 ? k.toFixed(1) + ' 倍' : pct(prev.currentViews, prev.views, 0)}`);
  }
  L.push('');
  const sorted = [...cur.rows].sort((a, b) => b.m.views - a.m.views);
  for (const { p, m } of sorted) {
    const pm = prev && prev.rows.find(x => x.p === p);
    const cmp = pm ? `，第 ${pm.episode ?? '?'} 期同龄 ${fmt(pm.m.views)}（${pm.m.ageHours.toFixed(1)} 小时采样）` : '';
    L.push(`${NAMES[p]}：播放 ${fmt(m.views)}（${m.ageHours.toFixed(1)} 小时采样，占 ${pct(m.views, cur.views, 0)}）${p === 'zsz' || !inter(m) ? '' : `｜互动率 ${pct(inter(m), m.views)}`}${cmp}`);
  }
  const reasons = { 'missing-publication': '缺公开时间证据', 'not-due': '未满龄', 'missing-sample': '缺测' };
  for (const row of cur.pending) L.push(`${NAMES[row.p]} ${reasons[row.state]}`);
  const best = sorted[0], bestRate = [...cur.rows].filter(x => x.m.views >= 100).sort((a, b) => inter(b.m) / b.m.views - inter(a.m) / a.m.views)[0];
  L.push('');
  if (best) L.push(`结论：播放主要来自 ${NAMES[best.p]}${bestRate && bestRate.p !== best.p ? `，互动最好的是 ${NAMES[bestRate.p]}（${pct(inter(bestRate.m), bestRate.m.views)}）` : ''}。`);
  if (Object.keys(fans.out).length) L.push(`发布后各平台涨粉 ${fans.sum >= 0 ? '+' : ''}${fmt(fans.sum)}（${Object.entries(fans.out).sort((a, b) => b[1] - a[1]).map(([p, v]) => `${NAMES[p]} ${v >= 0 ? '+' : ''}${fmt(v)}`).join('、')}）`);
  if (SITE?.salesOnly && site && site.orders != null) L.push(`${SITE.name}同期：订单 ${fmt(site.orders)}｜支付 ¥${money(site.revenue)}｜退款 ¥${money(site.refund)}`);
  else if (!SITE?.salesOnly && conv) L.push(`转化（按期归因）：注册 ${fmt(conv.reg)}｜会员 ${fmt(conv.vip)}｜订单 ${fmt(conv.orders)}｜收入 ¥${fmt(conv.revenue)}`);
  else if (!SITE?.salesOnly && site && site.reg != null) L.push(`${SITE.name}同期：新注册 ${fmt(site.reg)}｜新会员 ${fmt(site.vip)}｜收入 ¥${fmt(site.revenue)}（站点还没按期记录来源，这是同期总数）`);
  return L.join('\n');
}

// 周报：上周一到周日
export function weekly(now = Date.now()) {
  const d = new Date(now + 8 * 3600e3); const dow = (d.getUTCDay() + 6) % 7;          // 周一 = 0
  const thisMon = Date.parse(d.toISOString().slice(0, 10) + 'T00:00:00+08:00') - dow * DAY;
  const from = thisMon - 7 * DAY, to = thisMon - 1;                                    // 上周
  const pFrom = from - 7 * DAY, pTo = from - 1;                                         // 上上周
  const gain = (a, b) => {
    let sum = 0; const per = {}; const byEp = [];
    for (const e of episodes()) {
      let es = 0;
      for (const p of PL) { const x = at(e.id, p, b), y = at(e.id, p, a); if (x) { const g = x.views - (y ? y.views : 0); per[p] = (per[p] || 0) + g; es += g; } }
      sum += es; if (es > 0) byEp.push({ e, es });
    }
    return { sum, per, byEp: byEp.sort((x, y) => y.es - x.es) };
  };
  const cur = gain(from, to), prv = gain(pFrom, pTo);
  const pubs = episodes().filter(e => publicTimes(e).some(t => t >= from && t <= to)).sort((a, b) => earliest(a) - earliest(b));
  const fans = fansGain(from, to), fansP = fansGain(pFrom, pTo);
  const site = SITE ? siteSum(from, to, SITE.salesOnly) : null, siteP = SITE ? siteSum(pFrom, pTo, SITE.salesOnly) : null;
  const vs = (a, b) => b ? `（上周 ${fmt(b)}，${a >= b ? '+' : ''}${pct(a - b, b, 0)}）` : '';
  const L = [`🗓 麦田周报｜${dayOf(from).slice(5)} ～ ${dayOf(to).slice(5)}`];
  L.push(`发了 ${pubs.length} 期${pubs.length ? '：' + pubs.map(e => `「${nickOf(e)}」`).join('、') : ''}`);
  const hasM = db.prepare('SELECT 1 FROM metrics WHERE day>=? AND day<=? LIMIT 1').get(dayOf(from), dayOf(to));
  L.push(hasM ? `全平台新增播放 ${fmt(cur.sum)}${vs(cur.sum, prv.sum)}` : '这一周麦田还没有流量数据（从接入麦田那天起才有）');
  L.push(`各平台涨粉 ${fans.sum >= 0 ? '+' : ''}${fmt(fans.sum)}${vs(fans.sum, fansP.sum)}`);
  if (SITE?.salesOnly && site && site.orders != null) L.push(`${SITE.name}：订单 ${fmt(site.orders)}｜支付 ¥${money(site.revenue)}｜退款 ¥${money(site.refund)}`);
  else if (!SITE?.salesOnly && site && site.reg != null) L.push(`${SITE.name}：新注册 ${fmt(site.reg)}${vs(site.reg, siteP && siteP.reg)}｜新会员 ${fmt(site.vip)}｜收入 ¥${fmt(site.revenue)}`);
  L.push('');
  for (const [p, v] of Object.entries(cur.per).sort((a, b) => b[1] - a[1])) L.push(`${NAMES[p]}：新增播放 ${fmt(v)}${fans.out[p] != null ? `｜涨粉 ${fans.out[p] >= 0 ? '+' : ''}${fmt(fans.out[p])}` : ''}`);
  if (cur.byEp[0]) { L.push(''); L.push(`这周最能打：「${nickOf(cur.byEp[0].e)}」新增 ${fmt(cur.byEp[0].es)} 播放`); }
  return { key: dayOf(from), text: L.join('\n') };
}

// 守护进程每天采完流量后调：到了第 1/3/7 天的期出复盘；周一出周报。done(key) 返回 true 表示这次第一次做
export function due(done) {
  const out = [];
  for (const ep of episodes()) {
    const times = publicTimes(ep);
    if (!times.length) continue;
    const last = Math.max(...times);
    for (const age of [1, 3, 7]) {
      if (Date.now() >= last + age * DAY && Date.now() < last + (age + 2) * DAY && done(`review:${ep.id}:${age}:${last}`)) {
        out.push(reviewText(review(ep, age)));
      }
    }
  }
  const d = new Date(Date.now() + 8 * 3600e3);
  if (d.getUTCDay() === 1) { const w = weekly(); if (done(`weekly:${w.key}`)) out.push(w.text); }
  return out;
}
