#!/usr/bin/env node
// 发布中控：分批发布、状态落盘、防重、飞书通知、自动取链接
//   hub login [--only a,b]                      打开专用 Chrome 的平台登录页，供你登录（网页「系统 → 平台」按平台打开）
//   hub doctor [--only a,b] [--quiet]           检查平台登录态和上传页结构（不上传、不填写），结果给网页用
//   hub run <工程目录> [--only a,b] [--force]   发起（或续跑）一期
//   hub status [id] [--logs]                    看状态
//   hub sync <id> [--only a,b]                  取链接、更新状态，写回发布记录
//   hub mark <id> <平台> <状态> [备注] [--url 链接]   人工改状态
//   hub submit <id> <平台>                        Android 小红书与 X 需要当期单项授权和截图凭据
//   hub adopt <工程目录>                         登记一期已发过的（不上传）
//   hub metrics [id]                            采集流量并发日报
//   hub metrics-login <bilibili[@账号]>         打开指定 B站账号的流量浏览器
//   hub daemon                                  常驻：到点自动取链接、提醒还没点发布的平台
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { execFileSync, spawn } from 'node:child_process';
import { db, NAMES, LOCKED, STATE_CN, upsertEpisode, getTask, getTasks, setTask, log, episodes, getEpisode, recentLogs, getMeta, setMeta, saveMetric, prevMetric, saveSnapshot } from './db.mjs';
import { collectors } from './metrics.mjs';
import { boardSync, syncScheduledSales } from './board.mjs';
import { latestDailyDay, eveningCheckDue, linkCheckDue } from './schedules.mjs';
import { watchSchedule, watchScheduleFile } from './schedule-runtime.mjs';
const board = (o) => boardSync(o).then((r) => { if (r) console.log('看板已同步：' + JSON.stringify(r)); return r; }).catch((e) => { console.error('看板同步出错：' + e.message); });
import { config, notify } from './feishu.mjs';
import { collectFollowers } from './followers.mjs';
import * as drv from './driver.mjs';
import { SITE } from './site.mjs';
import { learnOn, learnUrl, GROUP_URL } from './learn.mjs';
import { validateProject } from './validate.mjs';
import { STORE_URL, pluginInfo } from './plugin.mjs';
import { xExisting, ytRows, ytSubmit, zszCourses, douyinTopics, igExisting, igSubmit, threadsExisting, threadsSubmit } from './checks.mjs';
import { holdPublishLock } from './publish-lock.mjs';
import { publishTransport } from './targets.mjs';
import { assertDomestic, domesticErrors } from './publish-content.mjs';
import { androidStep, androidJournal } from './android/hub.mjs';
import { phone, PhoneError } from './android/adb.mjs';
import { publicationManifest, MANAGED } from './publish-manifest.mjs';
import { publicationAttempt, assertPublicationAvailable, recordPublicationIntent, observePublication, PublicationHeld } from './publish-ledger.mjs';
import { bilibiliPrimary, BILIBILI_HOME, readBilibiliAccount, readBilibiliDraft, checkBilibiliDraft, readBilibiliPublic, videoId } from './bilibili-draft.mjs';
import { publicationPhase } from './publication-receipt.mjs';
import { androidAccount } from './android/flow.mjs';
import { handoff } from './android/materials.mjs';

const isAndroid = id => publishTransport(config, id) === 'android';
const chromeIds = ids => ids.filter(id => !isAndroid(id));
const androidRecorded = (eid, id = 'xhs') => {
  const journal = androidJournal(eid, id);
  return !!(journal?.sent || journal?.post || publicationAttempt(eid, id) && publishTransport(config, id) === 'android');
};
const xhsAndroidRecorded = androidRecorded;
function browserPublication(ep, pj, id, target) {
  const account = id === 'bilibili' ? target.uid : androidAccount(config.android, id);
  return publicationManifest(ep.dir, pj, id, id === 'xhs' ? account.id : account.toLowerCase(), {
    chromePort: target?.chromePort || config.chromePort || 9333,
    chromeProfile: target?.chromeProfile || config.chromeProfile || null,
    plugin: pluginInfo().version || null,
  });
}
const xChromeReady = eid => `x-chrome-ready:${eid}`;
// 出错时附一次交流群和教程入口；每天最多一次，不刷屏（config.learnLinks = false 关掉）
function helpTip() {
  if (!learnOn(config)) return '';
  const day = new Date().toLocaleDateString('sv-SE');
  if (getMeta('learnTipDay') === day) return '';
  setMeta('learnTipDay', day);
  return `\n\n💡 平台改版或卡住了：交流群和踩坑手册 ${GROUP_URL} ；完整教程 ${learnUrl('maitian-error')}`;
}

const args = process.argv.slice(2), cmd = args[0];
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const ZSZ_LEAD = 30;   // 知识站建课提前量（分钟）：上传 + 转码约 10 分钟
const strip = (s) => String(s || '').replace(/ *\d+%/, '');
const mapState = (s) => s === '待你发布' || s === '已填写' ? 'filled' : s === '异常' || s === '上传超时' ? 'failed' : s === '未登录' ? 'not_logged_in' : s === '已停止' ? 'stopped' : s === '跳过' ? 'skipped' : 'running';
const loadProject = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8'));
// 平台回传的发布时间：数字是毫秒/秒时间戳，字符串是「2026-11-19 09:00」或「2026年11月19日 09:00」
function bjTime(v) {
  if (v === null || v === undefined || v === '') return '';
  const s0 = String(v);
  if (/^(\d{10}|\d{13})$/.test(s0)) {
    const ms = s0.length === 13 ? Number(s0) : Number(s0) * 1000;
    return new Date(ms + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  }
  if (/T/.test(s0) && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s0)) {
    const ms = Date.parse(s0);
    return Number.isFinite(ms) ? new Date(ms + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ') : '';
  }
  const m = s0.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})\D+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return '';
  const p2 = (x) => String(x).padStart(2, '0');
  return `${m[1]}-${p2(m[2])}-${p2(m[3])} ${p2(m[4])}:${m[5]}:${m[6] || '00'}`;
}
// 每家平台各自记一份真实发布时间，取链接时顺手写回工程与快照
const normalizedPlatformTime = value => {
  if (typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
  }
  const stamp = bjTime(value);
  const ms = Date.parse(stamp.replace(' ', 'T') + '+08:00');
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
};
const projectOf = (ep, pj) => ({ dir: path.relative(config.rootPath, ep.dir), data: pj });
// 停用的平台：config.disabled（系统页里开关）。从登录、体检、保活、发布、采粉丝里都去掉
// 每次现读 config.disabled：网页「系统 → 平台」改的是同一个 config 对象，守护进程不用重启就生效
export const DISABLED = { has: (id) => (config.disabled || []).includes(id) };
const ALL_IDS = ['bilibili', 'xhs', 'douyin', 'channels', 'youtube', 'x', 'instagram', 'threads', ...(config.batches?.flat().includes('kuaishou') ? ['kuaishou'] : []), ...(config.batches?.flat().includes('zhihu') ? ['zhihu'] : []), ...(config.batches?.flat().includes('wechat') ? ['wechat'] : []), 'zsz'];
// 每次都重算：知识站可能在系统页停用（SITE 热更新），停用的平台由 config.disabled 决定
const canPublish = id => id !== 'zsz' || !SITE?.salesOnly;
const ALL = () => ALL_IDS.filter(id => (id !== 'zsz' || SITE) && !DISABLED.has(id) && canPublish(id));   // 没配自有站点就不管 zsz；停用的不管
const LOGIN_PAGES = { wechat: 'https://mp.weixin.qq.com/', bilibili: 'https://member.bilibili.com/platform/upload/video/frame', xhs: 'https://creator.xiaohongshu.com/publish/publish?source=official&target=video', douyin: 'https://creator.douyin.com/creator-micro/content/upload', channels: 'https://channels.weixin.qq.com/platform/post/create', kuaishou: 'https://cp.kuaishou.com/article/publish/video', zhihu: 'https://www.zhihu.com/upload-video', youtube: 'https://studio.youtube.com/', x: 'https://x.com/home', instagram: 'https://www.instagram.com/', threads: 'https://www.threads.com/', get zsz() { return SITE ? SITE.admin : ''; } };

// 上传批次：config.batches 里没写到的平台（比如新接入的 Threads）排在最后单独一批，避免被漏掉
const BATCHES = () => { const b = config.batches || []; const rest = ALL_IDS.filter(id => !b.flat().includes(id)); return rest.length ? [...b, rest] : b; };

function table(eid) {
  return getTasks(eid).map(t => `${NAMES[t.platform] || t.platform}：${STATE_CN[t.state] || t.state}${t.detail ? `（${t.detail.slice(0, 80)}）` : ''}${t.url ? ` ${t.url}` : ''}`).join('\n');
}

async function runBatch(ep, pj, batch, { bilibiliDraft = false } = {}) {
  assertDomestic(pj, ep.dir, batch);
  log(ep.id, batch.join(','), 'start-batch', drv.mode);
  const last = {};
  const onState = (s) => {
    const state = mapState(s.status), tail = (s.logs || []).filter(l => l.kind === 'err').slice(-1)[0];
    const detail = state === 'running' ? strip(s.status) : (state === 'filled' ? '' : (tail ? tail.msg : s.status));
    last[s.id] = { state, tabId: s.tabId, logs: s.logs || [] };
    if (setTask(ep.id, s.id, state, detail, { tabId: s.tabId })) {
      log(ep.id, s.id, 'state', `${s.status} ${detail}`);
      if (state === 'failed' || state === 'not_logged_in') {
        if (['bilibili', 'xhs', 'x'].includes(s.id)) console.log(JSON.stringify(handoff(ep.dir, pj, s.id, state, detail)));
        notify(`❌ ${ep.name}\n${NAMES[s.id]}：${STATE_CN[state]}，${detail}${helpTip()}`);
      }
    }
  };
  await drv.runBatch({ ...projectOf(ep, pj), ...(bilibiliDraft ? { bilibiliDraft } : {}) }, batch, onState, () => notify(`⚠️ ${ep.name}\n浏览器 2 分钟没响应，可能有弹窗卡住了，请看一眼`));
  return last;
}

async function bilibiliDraft(ep, pj, target, held) {
  const accountLock = holdPublishLock(`bilibili-draft:${target.uid}`);
  try {
    const publication = browserPublication(ep, pj, 'bilibili', target);
    assertPublicationAvailable(ep.id, publication);
    const manifest = publication.manifest;
    if (manifest.media.filter(m => m.role === 'video').length !== 1 || manifest.media.filter(m => m.role === 'cover').length > 1) {
      throw new Error('B站当前填稿适配器只支持单 P 和单主封面');
    }
    await drv.withBilibiliBrowser(target, async () => {
      const uid = await drv.withTab(BILIBILI_HOME, tab => drv.evaluate(tab, readBilibiliAccount), { wait: 2500 });
      if (uid !== target.uid) throw new Error('专用 Chrome 登录信息不足或与配置的 B站投稿 UID 不符');
      const done = await runBatch(ep, pj, ['bilibili'], { bilibiliDraft: true });
      if (done.bilibili?.state !== 'filled') throw new Error('B站插件未完成填稿');
      const rendered = await drv.evaluate(done.bilibili.tabId, readBilibiliDraft);
      checkBilibiliDraft(publication, rendered);
      const live = browserPublication(ep, loadProject(ep.dir), 'bilibili', target);
      if (live.hash !== publication.hash) throw new Error('B站工程或填稿配置已变化，重新核对草稿');
      const image = await drv.screenshot(done.bilibili.tabId);
      const archive = path.join(ep.dir, '发布档案');
      fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(archive, 'bilibili.jpg'), image, { mode: 0o600 });
      held.touch();
      accountLock.touch();
      recordPublicationIntent(ep.id, publication, 'chrome', 'handed_off');
      const detail = '主 UID、稿件字段和上传完成已回读。由 owner 核对封面与声明并手动投稿';
      setTask(ep.id, 'bilibili', 'handed_off', detail);
      console.log(JSON.stringify(handoff(ep.dir, pj, 'bilibili', 'draft', detail)));
    });
  } finally { accountLock.release(); }
}

async function bilibiliReceipt(ep, pj) {
  const target = bilibiliPrimary(config);
  const attempt = publicationAttempt(ep.id, 'bilibili');
  const proof = attempt && JSON.parse(attempt.manifest);
  const prior = getTask(ep.id, 'bilibili');
  if (attempt && attempt.account !== target.uid) return null;
  return drv.withBilibiliBrowser(target, async () => {
    const uid = await drv.withTab(BILIBILI_HOME, tab => drv.evaluate(tab, readBilibiliAccount), { wait: 2500 });
    if (uid !== target.uid) return null;
    const lookup = proof ? { ...pj, platforms: { ...pj.platforms, bilibili: { ...pj.platforms.bilibili, title: proof.fields.title } } } : pj;
    const detail = (await drv.links(projectOf(ep, lookup), ['bilibili']))?.bilibili;
    const id = videoId(detail?.url);
    if (!id || (attempt?.platform_id && attempt.platform_id !== id)) return null;
    const time = Date.parse(normalizedPlatformTime(detail.time));
    if (attempt && (!Number.isFinite(time) || time < Date.parse(attempt.created_at) - 1000)) return null;
    if (!attempt && prior?.url !== detail.url) return null;
    const phase = publicationPhase('bilibili', detail);
    if (phase !== 'verification_pending') return { ...detail, id };
    const publicPage = await drv.withGuestPage(`https://www.bilibili.com/video/${id}`, tab => drv.evaluate(tab, readBilibiliPublic));
    const fields = proof?.fields ?? pj.platforms.bilibili;
    if (!publicPage || !publicPage.playable || publicPage.uid !== target.uid || videoId(publicPage.url) !== id ||
        publicPage.title !== fields.title || publicPage.desc !== fields.desc) return { ...detail, id };
    const publicTime = normalizedPlatformTime(publicPage.time);
    if (!publicTime || Math.abs(Date.parse(publicTime) - time) >= 60_000) return { ...detail, id };
    return { ...detail, id, time: publicTime, publicEvidence: 'bilibili:guest-player+creator-record' };
  });
}

// 批次跑完后：自动平台回读核对并提交，手动平台交给你自己点
async function after(ep, pj, id, res) {
  if (!canPublish(id) || id === 'bilibili') return;
  const p = pj.platforms[id];
  if (res.state !== 'filled') return;
  // 存档：提交前把填好的页面截一张图
  try { if (id !== 'zsz') { const dir = path.join(ep.dir, '发布档案'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${id}.jpg`), await drv.screenshot(res.tabId)); } } catch (e) { log(ep.id, id, 'screenshot-error', e.message); }
  try {
    if (id === 'douyin') {
      const got = await douyinTopics(res.tabId).catch(() => []);
      if (got.length !== (p.topics || []).length) { setTask(ep.id, id, 'awaiting_user', `话题只识别了 ${got.length}/${p.topics.length} 个，发之前请补`); return; }
    }
    // 知乎和国内平台一样只填写。没写进 config.manual 也不走自动提交，避免误点发布。
    if (id === 'x') {
      recordPublicationIntent(ep.id, browserPublication(ep, pj, id), 'chrome', 'handed_off');
      setMeta(xChromeReady(ep.id), JSON.stringify({ at: Date.now(), text: p.text }));
      setTask(ep.id, id, 'awaiting_user', '请核对 X 账号、正文和排期后人工决定是否发布，随后从本人主页取证');
      console.log(JSON.stringify(handoff(ep.dir, pj, id, 'draft', 'X Chrome 编辑页等待人工处理')));
      return;
    }
    if (['xhs', 'zhihu'].includes(id) || config.manual?.includes(id)) {
      const detail = pj.schedule ? '核对排期后由 owner 点「定时发布」' : '核对后由 owner 点发布';
      if (id === 'xhs') recordPublicationIntent(ep.id, browserPublication(ep, pj, id), 'chrome', 'handed_off');
      setTask(ep.id, id, 'awaiting_user', detail);
      if (id === 'xhs') console.log(JSON.stringify(handoff(ep.dir, pj, id, 'draft', detail)));
      return;
    }
    if (id === 'zsz') {
      const cs = await zszCourses(p.title);
      if (cs.length === 1) setTask(ep.id, id, cs[0].vis === 'published' ? 'published' : 'scheduled', cs[0].vis === 'published' ? '已上线' : '转码中，完成后自动上线', { url: SITE.courseUrl(cs[0]) });
      else { setTask(ep.id, id, 'failed', `后台同名课程有 ${cs.length} 节`); await notify(`❌ ${ep.name}\n知识站：同名课程 ${cs.length} 节，请检查`); }
      return;
    }
    const r = id === 'instagram' ? await igSubmit(res.tabId, p.caption, pj.schedule) : id === 'threads' ? await threadsSubmit(res.tabId, p.text, pj.schedule) : await ytSubmit(res.tabId, p.title, pj.schedule);
    log(ep.id, id, 'submit', JSON.stringify(r));
    if (r.ok) setTask(ep.id, id, r.state, r.detail || '', { url: r.url });
    else { setTask(ep.id, id, 'awaiting_user', r.reason); await notify(`⚠️ ${ep.name}\n${NAMES[id]} 没能自动提交：${r.reason}`); }
  } catch (e) { setTask(ep.id, id, 'awaiting_user', `自动步骤出错：${e.message}`); await notify(`⚠️ ${ep.name}\n${NAMES[id]} 自动步骤出错：${e.message}`); }
}

// hub submit <id> <平台>：中控卡住时，把专用 Chrome 里已经填好的发帖页单独提交一次（只限 X / YouTube / Instagram / Threads）
// 先查重，页面必须恰好一个，然后走和自动流程一样的 after()：存档截图 → 核对 → 点一次 → 记状态
const SUBMIT_PAGES = {
  instagram: [/instagram\.com/, `!!document.querySelector('[role=dialog] [contenteditable=true]')`],
  threads: [/threads\.(com|net)/, `!![...document.querySelectorAll('div[role=dialog]')].find(d=>d.querySelector('[contenteditable=true]')&&d.querySelector('video'))`],
  youtube: [/studio\.youtube\.com/, `!!document.querySelector('ytcp-uploads-dialog')`],
};
const refuse = (m) => Object.assign(new Error(m), { quiet: true });   // 拒绝提交是正常保护，不发飞书
// 查重抛错，或 YouTube 列表根本没读到：停在待你点发布，不当成「没有重复」继续上传。
async function holdUnchecked(ep, id, why, verb = '没有上传') {
  const retry = verb === '没有上传' ? '用 hub run --force 重跑' : '再跑一次 hub submit';
  const detail = `查重失败，${verb}：${String(why || '没有结果').replace(/\s+/g, ' ').slice(0, 180)}。确认线上没有重复后，${retry}`;
  setTask(ep.id, id, 'awaiting_user', detail);
  console.log(`${NAMES[id] || id} ${detail}`);
  await notify(`⚠️ ${ep.name}\n${NAMES[id] || id} ${detail}`);
}
async function lookupExisting(ep, id, fn, { verb = '没有上传', fail } = {}) {
  try {
    const value = await fn();
    const why = fail && fail(value);
    if (why) { await holdUnchecked(ep, id, why, verb); return { ok: false }; }
    return { ok: true, value };
  } catch (e) {
    await holdUnchecked(ep, id, (e && e.message) || e, verb);
    return { ok: false };
  }
}
async function submitOne() {
  const ep = getEpisode(args[1]), id = args[2];
  if (!ep) throw refuse('没有这一期，先 hub status 看 id');
  if (id === 'x' || (id === 'xhs' && isAndroid(id))) return stepAndroidCommand(true);
  if (!SUBMIT_PAGES[id]) throw refuse(`hub submit 只支持 ${Object.keys(SUBMIT_PAGES).join(' / ')}；国内平台由你自己点发布`);
  const pj = loadProject(ep.dir), p = pj.platforms[id];
  if (!p || p.skip || DISABLED.has(id)) throw refuse(`publish.json 里没有 ${id}，或已设 skip`);
  const t = getTask(ep.id, id);
  if (t && ['scheduled', 'published'].includes(t.state)) throw refuse(`${NAMES[id]} 已经是「${STATE_CN[t.state]}」，不再提交`);
  await drv.ensure();
  const held = holdPublishLock(ep.id);
  try {
  if (id === 'instagram') { const r = await lookupExisting(ep, id, () => igExisting(p.caption, pj.schedule), { verb: '没有提交' }); if (!r.ok) throw refuse(`${NAMES[id]} 查重失败，没有提交`); if (r.value) throw refuse('Instagram 上已经有这一期（定时内容或主页），不再提交'); }
  if (id === 'threads') { const r = await lookupExisting(ep, id, () => threadsExisting(p.text), { verb: '没有提交' }); if (!r.ok) throw refuse(`${NAMES[id]} 查重失败，没有提交`); if (r.value) throw refuse('Threads 主页上已经有这条，不再提交'); }
  if (id === 'youtube') {
    const r = await lookupExisting(ep, id, () => ytRows(p.title), { verb: '没有提交', fail: (rows) => rows == null ? 'YouTube Studio 列表没读到' : '' });
    if (!r.ok) throw refuse(`${NAMES[id]} 查重失败，没有提交`);
    if (r.value.length > 1 || r.value.some(row => !/草稿|待处理|上传|处理中/.test(row))) throw refuse(`YouTube Studio 里已有：${r.value.join('；')}，不再提交`);
  }
  const [re, ready] = SUBMIT_PAGES[id], cands = [];
  for (const tab of await drv.adoptTabs(re)) if (await drv.evaluate(tab, ready).catch(() => false)) cands.push(tab);
  if (cands.length !== 1) throw refuse(`专用 Chrome 里填好的 ${NAMES[id]} 发帖页有 ${cands.length} 个，要恰好 1 个才提交`);
  log(ep.id, id, 'manual-submit', `tab ${cands[0]}`);
  await after(ep, pj, id, { state: 'filled', tabId: cands[0] });
  const now = getTask(ep.id, id);
  console.log(`${NAMES[id]}：${STATE_CN[now.state] || now.state}${now.detail ? `（${now.detail}）` : ''}`);
  if (['scheduled', 'published'].includes(now.state)) await notify(`✅ ${ep.name}\n${NAMES[id]}（hub submit）：${STATE_CN[now.state]}${now.detail ? `，${now.detail}` : ''}`);
  await board({ site: false }).catch(() => {});
  } finally { held.release(); }
}

async function run() {
  const dir = path.resolve(args[1] || '');
  if (!fs.existsSync(path.join(dir, 'publish.json'))) throw new Error(`${dir} 里没有 publish.json`);
  const selected = opt('--only');
  const only = selected ? selected.split(',') : null;
  // 只读销售站不是发布目标，不需要调用发布助手校验。
  if (only?.every(id => !canPublish(id))) { console.log('没有要跑的平台。'); return; }
  const pj = loadProject(dir), ep = { id: pj.id, episode: pj.episode, name: pj.name, dir, schedule: pj.schedule || null };
  const candidates = Object.keys(pj.platforms).filter(id => canPublish(id) && (!only || only.includes(id)));
  const bad = domesticErrors(pj, dir, candidates);
  if (bad.length) {
    for (const id of candidates.filter(id => id === 'bilibili' || id === 'xhs')) {
      const errors = domesticErrors(pj, dir, [id]);
      if (errors.length) console.log(JSON.stringify(handoff(dir, pj, id, 'content-gate', errors.join('；'))));
    }
    throw refuse(`校验没通过：\n${bad.join('\n')}`);
  }
  let bilibiliTarget, bilibiliBlock;
  if (candidates.includes('bilibili') && !DISABLED.has('bilibili') && !pj.platforms.bilibili.skip) {
    try {
      bilibiliTarget = bilibiliPrimary(config);
      const validation = await validateProject(dir, ['bilibili']);
      if (!validation.ok) throw new Error(validation.errors.join('；'));
    } catch (error) { bilibiliBlock = error.message; }
  }
  const v = await validateProject(dir, candidates.filter(id => !DISABLED.has(id) && id !== 'bilibili'));
  if (!v.ok) {
    for (const id of candidates.filter(id => isAndroid(id) || id === 'bilibili' || id === 'xhs')) {
      console.log(JSON.stringify(handoff(dir, pj, id, 'validation', v.errors.join('；'))));
    }
    throw refuse(`校验没通过：\n${v.text.slice(-800)}`);
  }
  if (bilibiliBlock && candidates.every(id => id === 'bilibili' || DISABLED.has(id) || pj.platforms[id].skip)) {
    console.log(JSON.stringify(handoff(dir, pj, 'bilibili', 'bilibili-draft', bilibiliBlock)));
    throw refuse(bilibiliBlock);
  }
  let lockLost = null;
  const held = holdPublishLock(ep.id, { onLost(e) { lockLost = e; } });
  try {
  upsertEpisode(ep);
  saveSnapshot(ep.id, pj);
  const force = args.includes('--force');
  let todo = candidates.filter(id => !pj.platforms[id].skip);
  const off = todo.filter(id => DISABLED.has(id) || id === 'zsz' && !SITE);
  for (const id of off) setTask(ep.id, id, 'skipped', '已在系统里停用');
  if (off.length) {
    todo = todo.filter(id => !off.includes(id));
    console.log(`已停用、跳过：${off.map(id => NAMES[id]).join('、')}`);
  }
  if (todo.includes('x') && pj.platforms.x.mode === 'article+quote') {
    todo = todo.filter(i => i !== 'x');
    const detail = 'X 长文需人工处理，排期不授权页面自动发帖';
    if (getTask(ep.id, 'x')?.state !== 'published') setTask(ep.id, 'x', 'awaiting_user', detail);
    console.log(JSON.stringify(handoff(dir, pj, 'x', 'mode', detail)));
  }

  const locked = todo.filter(id => {
    const state = getTask(ep.id, id)?.state;
    return MANAGED.includes(id) && (publicationAttempt(ep.id, id) || id !== 'bilibili' && androidRecorded(ep.id, id))
      || MANAGED.includes(id) && ['published', 'scheduled', 'reviewing', 'processing', 'handed_off', 'verification_pending', 'rejected'].includes(state)
      || state === 'published' && (isAndroid(id) || id === 'x')
      || LOCKED.includes(state) && (!force || isAndroid(id));
  });
  if (locked.length) {
    console.log(`已到位、跳过：${locked.map(i => NAMES[i]).join('、')}`);
    todo = todo.filter(i => !locked.includes(i));
  }
  if (!todo.length) { console.log('没有要跑的平台。\n' + table(ep.id)); return; }
  saveSnapshot(ep.id, pj, true);

  for (const id of todo.filter(isAndroid)) {
    if (lockLost) throw lockLost;
    held.touch();
    const r = await androidStep(ep, pj, id);
    console.log(JSON.stringify(r));
  }
  if (todo.includes('bilibili')) {
    try {
      if (bilibiliBlock) throw new Error(bilibiliBlock);
      if (bilibiliTarget) await bilibiliDraft(ep, pj, bilibiliTarget, held);
    } catch (error) {
      if (!(error instanceof PublicationHeld)) setTask(ep.id, 'bilibili', 'failed', error.message);
      console.log(JSON.stringify(handoff(dir, pj, 'bilibili', error.code || 'bilibili-draft', error.message)));
    }
  }
  todo = chromeIds(todo).filter(id => id !== 'bilibili');
  for (const id of todo.filter(id => id === 'x' || id === 'xhs')) {
    try { assertPublicationAvailable(ep.id, browserPublication(ep, pj, id)); }
    catch (error) {
      todo = todo.filter(value => value !== id);
      console.log(JSON.stringify(handoff(dir, pj, id, error.code || 'account', error.message)));
    }
  }
  if (!todo.length) { await board({ site: false }); return; }
  await drv.ensure();
  if (await drv.busy()) throw new Error('插件里还有一轮在跑，等它结束或先停掉');

  // 防重 3：平台上已经有了的不再跑。查重失败则停住，不当成没有重复。
  if (todo.includes('x')) {
    const r = await lookupExisting(ep, 'x', () => xExisting(pj.platforms.x.text, config.xHandle));
    if (!r.ok || r.value) {
      todo = todo.filter(i => i !== 'x');
      const why = r.ok ? '本人主页已有相同正文的帖子，禁止重复发送' : 'X 查重失败，保持待人工核对';
      if (r.ok) setTask(ep.id, 'x', 'awaiting_user', why);
      console.log(JSON.stringify(handoff(dir, pj, 'x', r.ok ? 'duplicate-before' : 'verify', why)));
    }
  }
  if (todo.includes('youtube')) { const r = await lookupExisting(ep, 'youtube', () => ytRows(pj.platforms.youtube.title), { fail: (rows) => rows == null ? 'YouTube Studio 列表没读到' : '' }); if (!r.ok) todo = todo.filter(i => i !== 'youtube'); else if (r.value.length) {
    const rows = r.value;
    todo = todo.filter(i => i !== 'youtube');
    const url = (rows[0].match(/https:\S+/) || [])[0];
    if (rows.length === 1 && /已安排|定时|首播|公开/.test(rows[0]) && !/草稿|待处理/.test(rows[0])) setTask(ep.id, 'youtube', /已安排|定时|首播/.test(rows[0]) ? 'scheduled' : 'published', rows[0].replace(/ https:\S+/, ''), { url });
    else { setTask(ep.id, 'youtube', 'awaiting_user', `Studio 里已有 ${rows.length} 条同标题视频：${rows.join('；')}`); await notify(`⚠️ ${ep.name}\nYouTube Studio 里已有同标题视频（${rows.join('；')}），没有再上传，请先处理`); }
  } }
  if (todo.includes('instagram')) { const r = await lookupExisting(ep, 'instagram', () => igExisting(pj.platforms.instagram.caption, pj.schedule)); if (!r.ok) todo = todo.filter(i => i !== 'instagram'); else if (r.value) { const e = r.value; setTask(ep.id, 'instagram', e.count > 1 ? 'awaiting_user' : e.state, e.detail, { url: e.url }); todo = todo.filter(i => i !== 'instagram'); console.log('Instagram 上已经有这一期，跳过'); if (e.count > 1) await notify(`⚠️ ${ep.name}\nInstagram ${e.detail}，请去定时内容里删掉多余的`); } }
  if (todo.includes('threads')) { const r = await lookupExisting(ep, 'threads', () => threadsExisting(pj.platforms.threads.text)); if (!r.ok) todo = todo.filter(i => i !== 'threads'); else if (r.value) { setTask(ep.id, 'threads', r.value.state, r.value.detail, { url: r.value.url }); todo = todo.filter(i => i !== 'threads'); console.log('Threads 上已经有这条，跳过'); } }
  if (todo.includes('zsz')) { const r = await lookupExisting(ep, 'zsz', () => zszCourses(pj.platforms.zsz.title), { fail: (cs) => Array.isArray(cs) ? '' : '知识站课程列表没读到' }); if (!r.ok) todo = todo.filter(i => i !== 'zsz'); else if (r.value.length) { const cs = r.value; setTask(ep.id, 'zsz', cs[0].vis === 'published' ? 'published' : 'scheduled', '后台已有同名课程', { url: SITE.courseUrl(cs[0]) }); todo = todo.filter(i => i !== 'zsz'); } }
  // 知识站没有定时：建课转码完就直接上线、发 VIP 群通知。定时发布的期推迟到定时前 ZSZ_LEAD 分钟由守护进程建课
  //（2026-11-12 第 37 期提前将近一天上线）
  if (todo.includes('zsz') && !args.includes('--now') && pj.schedule && Date.parse(pj.schedule) - Date.now() > (ZSZ_LEAD + 10) * 60000) {
    setTask(ep.id, 'zsz', 'pending', `定时前 ${ZSZ_LEAD} 分钟自动建课（知识站没有定时，转码完即上线）`);
    todo = todo.filter(i => i !== 'zsz');
    console.log(`知识站推迟到定时前 ${ZSZ_LEAD} 分钟由守护进程上传`);
  }
  if (!todo.length) { await notify(`📋 ${ep.name}\n本轮没有需要现在上传的平台\n${table(ep.id)}`); return; }

  for (const id of todo) setTask(ep.id, id, 'pending', '');
  // 开跑前先查登录（2026-11-15 视频号到开跑才发现掉线，扫码耽误十几分钟）：掉线的立刻发飞书，其他平台照跑，扫完码本轮末尾自动补跑
  let loggedOut = [];
  try {
    await drv.ensure();
    const lr = await drv.checkLogin(todo.filter(i => i !== 'zsz'));
    loggedOut = todo.filter(i => i !== 'zsz' && lr[i] && !lr[i].ok);
    if (loggedOut.length) await notify(`🔑 ${ep.name}\n这些平台没登录：${loggedOut.map(i => NAMES[i]).join('、')}\n请现在在专用 Chrome 里扫码，其他平台先跑；扫完 20 分钟内会自动补跑\n${loggedOut.map(i => LOGIN_PAGES[i]).join('\n')}`);
  } catch (e) { console.error('开跑前登录检查出错：' + e.message); }
  await notify(`🚀 开始发布：${ep.name}\n定时：${pj.schedule ? pj.schedule.replace('T', ' ').slice(0, 16) : '立即'}\n本轮：${todo.map(i => NAMES[i]).join('、')}\n顺序：${BATCHES().map(b => b.filter(i => todo.includes(i)).map(i => NAMES[i]).join('+')).filter(Boolean).join(' → ')}`);

  const pending = [];
  for (const b of BATCHES()) {
    const batch = b.filter(i => todo.includes(i));
    if (!batch.length) continue;
    if (lockLost) throw lockLost;
    held.touch();
    let res;
    try { res = await runBatch(ep, pj, batch); }
    catch (e) { for (const id of batch) setTask(ep.id, id, 'failed', e.message); await notify(`❌ ${ep.name}\n${batch.map(i => NAMES[i]).join('、')} 这一批没跑起来：${e.message}${helpTip()}`); continue; }
    for (const id of batch) if (res[id]) pending.push(after(ep, pj, id, res[id]).then(async () => {
      const t = getTask(ep.id, id);
      if (['awaiting_user', 'scheduled', 'published'].includes(t.state)) await notify(`${t.state === 'awaiting_user' ? '👉' : '✅'} ${ep.name}\n${NAMES[id]}：${STATE_CN[t.state]}${t.detail ? `，${t.detail}` : ''}${t.url ? `\n${t.url}` : ''}`);
    }));
  }
  await Promise.all(pending);
  // 补跑开跑时没登录的平台：每分钟查一次登录，最多 20 分钟
  let retry = loggedOut.filter(i => getTask(ep.id, i)?.state === 'not_logged_in');
  for (let k = 0; retry.length && k < 20; k++) {
    await drv.sleep(60000);
    const lr = await drv.checkLogin(retry).catch(() => ({}));
    const ok = retry.filter(i => lr[i] && lr[i].ok);
    if (!ok.length) continue;
    if (lockLost) throw lockLost;
    held.touch();
    retry = retry.filter(i => !ok.includes(i));
    let res; try { res = await runBatch(ep, pj, ok); } catch (e) { for (const id of ok) setTask(ep.id, id, 'failed', e.message); continue; }
    await Promise.all(ok.filter(id => res[id]).map(id => after(ep, pj, id, res[id]).then(async () => {
      const t = getTask(ep.id, id);
      if (['awaiting_user', 'scheduled', 'published'].includes(t.state)) await notify(`${t.state === 'awaiting_user' ? '👉' : '✅'} ${ep.name}\n${NAMES[id]}（扫码后补跑）：${STATE_CN[t.state]}${t.detail ? `，${t.detail}` : ''}${t.url ? `\n${t.url}` : ''}`);
    })));
  }
  if (retry.length) await notify(`⚠️ ${ep.name}\n${retry.map(i => NAMES[i]).join('、')} 20 分钟内还没登录，没补跑；登录后运行 hub run <目录> --only ${retry.join(',')}`);
  await notify(`📋 ${ep.name} 本轮结束\n${table(ep.id)}`);
  await board({ site: false });
  } finally { held.release(); }
}

// 取链接、更新状态；写 NAS 的 发布记录.json，回填发布素材 md 头部的「已发布」行
async function sync(ep, ids, quiet = false) {
  const pj = loadProject(ep.dir);
  ids = (ids || Object.keys(pj.platforms)).filter(i => canPublish(i) && !DISABLED.has(i) && pj.platforms[i] && !pj.platforms[i].skip);
  if (!ids.length) return false;
  const before = table(ep.id);
  const held = holdPublishLock(ep.id);
  let r = {}, androidPost;
  try {
    const browser = chromeIds(ids).filter(id => id !== 'x' && id !== 'bilibili' && (id !== 'xhs' || !xhsAndroidRecorded(ep.id)));
    for (const id of ids.filter(id => isAndroid(id) || ['xhs', 'x'].includes(id) && androidRecorded(ep.id, id))) {
      const task = getTask(ep.id, id);
      const journal = androidJournal(ep.id, id);
      if (!quiet && task?.state !== 'published' && journal?.readyAt) console.log(JSON.stringify(await androidStep(ep, pj, id, { verify: true })));
    }
    if (browser.length) {
      await drv.ensure();
      r = await drv.links(projectOf(ep, pj), browser);
    }
    if (ids.includes('bilibili')) {
      try { const receipt = await bilibiliReceipt(ep, pj); if (receipt) r.bilibili = receipt; }
      catch (error) { if (!quiet) console.log(JSON.stringify(handoff(ep.dir, pj, 'bilibili', 'verify', error.message))); }
    }
    androidPost = androidJournal(ep.id, 'xhs')?.post;
    if (ids.includes('xhs') && androidPost?.publishedAt) r.xhs = {
      status: '已发布', id: androidPost.id, url: androidPost.url, time: androidPost.publishedAt, publicEvidence: androidPost.evidence,
      note: getTask(ep.id, 'xhs')?.detail?.replace(/^已发布，/, ''),
    };
    if (ids.includes('x') && !isAndroid('x') && !androidRecorded(ep.id, 'x') && getTask(ep.id, 'x')?.state !== 'published') {
      const ready = JSON.parse(getMeta(xChromeReady(ep.id)) || 'null');
      if (ready?.text === pj.platforms.x.text) {
        try {
          await drv.ensure();
          const proof = await xExisting(ready.text, config.xHandle, { freshAfter: ready.at, needMedia: !!(pj.platforms.x.video || pj.video || pj.platforms.x.images?.length) });
          if (proof) r.x = { status: '已发布', url: proof.url };
        } catch { if (!quiet) console.log(JSON.stringify(handoff(ep.dir, pj, 'x', 'verify', '本人主页缺少可核验的具体帖子'))); }
      }
    }
  held.touch();
  let touchedPlat = false;
  for (const [id, v] of Object.entries(r)) {
    const attempt = publicationAttempt(ep.id, id);
    if (attempt?.platform_id && v.id && attempt.platform_id !== v.id) continue;
    const state = publicationPhase(id, v);
    const normalized = normalizedPlatformTime(v.time);
    const publicEvidence = state === 'published' ? v.publicEvidence || (!MANAGED.includes(id) && /^(?:已发布|已上线|公开)$/.test(v.status || '') && v.url ? 'platform-link' : null) : null;
    const publishedAt = publicEvidence && normalized && Date.parse(normalized) <= Date.now() + 30_000 ? normalized : undefined;
    if (publishedAt && pj.platforms[id]) {
      pj.platforms[id].published_at = bjTime(publishedAt);
      pj.platforms[id].published_title = (id === 'xhs' && androidPost?.title) || pj.platforms[id].published_title || pj.platforms[id].title || pj.platforms[id].shortTitle || '';
      touchedPlat = true;
    }
    log(ep.id, id, 'links', JSON.stringify(v));
    if (state) {
      observePublication(ep.id, id, state, { id: v.id, url: v.url, time: normalized, publicEvidence });
      setTask(ep.id, id, state, [v.status, v.note].filter(Boolean).join('，'), {
        url: state === 'published' || !MANAGED.includes(id) ? v.url || undefined : undefined,
        publishedAt, publicEvidence: publishedAt ? publicEvidence : undefined,
        publishedTitle: publishedAt ? pj.platforms[id]?.published_title : undefined,
        platformPhaseAt: state !== 'published' ? normalized || undefined : undefined,
      });
    }
    // 平台实际记录的定时和计划不一致就报警（视频号第 36 期 15:00、第 37 期 22:00、第 4 期 20:00 都被改过）
    if (state === 'scheduled' && pj.schedule && v.time) {
      let t = typeof v.time === 'number' ? v.time : NaN;
      const m = typeof v.time === 'string' && v.time.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})\D+(\d{1,2}):(\d{2})/);
      if (m) t = Date.parse(`${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}T${m[4].padStart(2, '0')}:${m[5]}:00+08:00`);
      if (t && Math.abs(t - Date.parse(pj.schedule)) > 60000 && Date.now() - (+getMeta(`timewarn:${ep.id}:${id}`) || 0) > 60 * 60000 && (setMeta(`timewarn:${ep.id}:${id}`, Date.now()), true)) {
        await notify(`⚠️ ${ep.name}\n${NAMES[id]}平台上记录的定时是 ${new Date(t + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ')}，计划是 ${pj.schedule.slice(0, 16).replace('T', ' ')}，请去作品管理改`);
      }
    }
  }
  if (touchedPlat) {
    try { fs.writeFileSync(path.join(ep.dir, 'publish.json'), JSON.stringify(pj, null, 2) + '\n'); } catch (e) { console.error('发布时间没写回工程：' + e.message); }
    saveSnapshot(ep.id, pj, true);
  }
  const tasks = getTasks(ep.id);
  const records = tasks.map(t => [t.platform, {
    name: NAMES[t.platform], state: STATE_CN[t.state] || t.state, url: t.url || '', detail: t.detail || '',
    ...(t.state === 'published' && t.public_evidence && t.published_at ? { publishedAt: t.published_at } : {}),
  }]);
  try { fs.writeFileSync(path.join(ep.dir, '发布记录.json'), JSON.stringify({ updatedAt: new Date().toISOString(), platforms: Object.fromEntries(records) }, null, 2) + '\n'); } catch (e) { console.error('发布记录没写进 NAS：' + e.message); }
  try {
    const md = pj.source && path.join(os.homedir(), 'doc', pj.source);
    if (md && fs.existsSync(md)) {
      const line = '> 已发布：' + tasks.map(t => `${NAMES[t.platform]} ${STATE_CN[t.state] || t.state}${t.url ? ` ${t.url}` : ''}`).join('；') + `（发布中控 ${new Date().toLocaleString('zh-CN', { hour12: false })} 更新）  `;
      const s = fs.readFileSync(md, 'utf8');
      if (/^> 已发布：.*$/m.test(s)) fs.writeFileSync(md, s.replace(/^> 已发布：.*$/m, line));
    }
  } catch (e) { console.error('发布素材 md 没回填：' + e.message); }
  const now = table(ep.id);
  if (!quiet || now !== before) await notify(`🔗 ${ep.name} 链接和状态\n${now}`);
  if (now !== before) await board({ site: false });
  return now !== before;
  } finally { held.release(); }
}

// 采集一期的流量（只采已发布的平台），返回日报文字
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
let SKIP_METRICS = [];   // hub metrics --skip xhs：这次不采的平台
async function collectMetrics(ep) {
  const pj = loadProject(ep.dir), day = today(), lines = []; let total = 0, totalDelta = 0, any = false;
  const tasks = getTasks(ep.id).filter(t => canPublish(t.platform) && collectors[t.platform] && pj.platforms[t.platform] && t.state === 'published' && !SKIP_METRICS.includes(t.platform));
  if (!tasks.length) return null;
  await drv.ensure();
  for (const t of tasks) {
    const fn = collectors[t.platform], p = pj.platforms[t.platform];
    let m = null; try { m = await fn({ url: t.url, p, detail: t.detail }); } catch (e) { log(ep.id, t.platform, 'metrics-error', e.message); }
    if (!m) { lines.push(`${NAMES[t.platform]}：没读到`); continue; }
    saveMetric(day, ep.id, t.platform, m); any = true;
    const prev = prevMetric(ep.id, t.platform, day), d = prev && m.views != null && prev.views != null ? m.views - prev.views : null;
    total += m.views || 0; totalDelta += d || 0;
    const f = (k, v) => v == null ? '' : `｜${k} ${v}`;
    lines.push(`${NAMES[t.platform]}：播放 ${m.views ?? '-'}${d != null ? `（${d >= 0 ? '+' : ''}${d}）` : ''}${f('赞', m.likes)}${f('评', m.comments)}${f('藏', m.favorites)}${f('转', m.shares)}${Object.entries(m.extra || {}).filter(([, v]) => v).map(([k, v]) => f(k, v)).join('')}`);
    await drv.sleep(3000);   // 一个一个来，放慢
  }
  if (!lines.length) return null;
  return `【${ep.episode ? ep.episode + ' 期 ' : ''}${ep.name.split(/[｜|]/)[0]}】${any ? `全平台播放 ${total}${totalDelta ? `（较上次 +${totalDelta}）` : ''}` : ''}\n${lines.join('\n')}`;
}
async function accountMetricsReport() {
  try {
    const { collectTraffic } = await import('./account-collect.mjs');
    const results = await collectTraffic(SKIP_METRICS);
    for (const r of results) console.log(`${r.name}：${r.error ? '采集失败：' + r.error : '已采集 ' + r.count + ' 个作品'}`);
    if (!results.length) console.log('没有启用的可采集账号');
    if (results.some(r => r.error)) throw new Error('部分账号采集失败，请查看流量页');
  } catch (e) { throw Object.assign(e, { quiet: true }); }
}
async function metricsReport(list, { accounts = true } = {}) {
  // 账号作品的每日采集需单独启用；失败不能阻断旧工程日报。
  if (accounts && config.accountTrafficAuto === true) {
    try { await accountMetricsReport(); }
    catch (e) { console.error('账号作品采集失败：' + e.message); }
  }
  const parts = [];
  for (const ep of list) { const r = await collectMetrics(ep).catch((e) => `【${ep.name}】采集出错：${e.message}`); if (r) parts.push(r); }
  // 粉丝：每天一次，和流量一起采
  const fl = await collectFollowers(null, SKIP_METRICS).catch((e) => ({ 出错: e.message }));   // --skip 的平台粉丝也不采
  const flLine = Object.entries(fl).map(([p, r]) => `${NAMES[p] || p} ${r && r.total != null ? r.total.toLocaleString('en-US') : r}`).join('｜');
  await board({ cachedSales: true });
  if (parts.length) await notify(`📊 流量日报 ${today()}\n\n粉丝：${flLine}\n\n${parts.join('\n\n')}${config.board ? `\n\n看板：${config.board.url}` : ''}`);
  else console.log('没有已发布的平台可采集');
}

async function doctor(publishPlatforms) {
  const only = opt('--only') ? opt('--only').split(',').filter(id => LOGIN_PAGES[id]) : null;
  const ids = (publishPlatforms || only || ALL()).filter(id => canPublish(id) && !DISABLED.has(id));
  const browser = chromeIds(ids);
  let r = {};
  if (browser.length) {
    const p = pluginInfo();
    if (!p.dir) throw new Error(`还没装麦田发布助手：运行 node src/hub.mjs login，在专用 Chrome 里从应用商店添加（${STORE_URL}）`);
    console.log(`麦田发布助手：${p.source === 'store' ? '商店版' : '本地'} ${p.version || ''}`);
    await drv.ensure();
    r = await drv.checkLogin(browser);
  }
  if (ids.some(isAndroid)) {
    let result;
    try { await phone(config.android || {}).preflight(); result = { ok: true }; }
    catch (e) { result = { ok: false, reason: e instanceof PhoneError ? e.message : 'Android 预检失败' }; }
    for (const id of ids.filter(id => isAndroid(id) || ['xhs', 'x'].includes(id) && androidRecorded(ep.id, id))) r[id] = result;
  }
  const lines = ids.map(id => `${NAMES[id]}：${r[id]?.ok ? (isAndroid(id) ? '✅ Android 通道可读，账号待截图核对' : '✅ 已登录，上传页正常') : `❌ ${r[id]?.reason || '没有结果'}`}`);
  const bad = ids.filter(id => !(r[id] && r[id].ok));
  // 状态落盘，给网页「系统 → 平台」和顶栏的灯用（不再只看 keepAlive 那一家）
  const day = new Date().toLocaleDateString('zh-CN');
  for (const id of ids) {
    const ok = !!(r[id] && r[id].ok);
    setMeta(`login:${id}`, ok ? 'ok' : 'out');
    setMeta(`loginReason:${id}`, ok ? '' : (r[id] ? r[id].reason : '没有结果'));
    setMeta(`loginDay:${id}`, day);
  }
  console.log(lines.join('\n'));
  if (!args.includes('--quiet') && (args.includes('--notify') || bad.length)) await notify(`🩺 发布中控体检（${drv.mode === 'plugin' ? '插件方式' : '专用 Chrome'}）\n${lines.join('\n')}${bad.length ? helpTip() : ''}`);
  return bad;
}

// NAS 没挂上就试着挂一次（用钥匙串里存的密码），返回是否可读
async function ensureNas() {
  const ok = () => { try { fs.accessSync(config.rootPath); return true; } catch { return false; } };
  if (ok()) return true;
  // 2026-11-14：NAS 掉线重连后，macOS 有时把它挂到「…-1」，原路径就读不到了（封面全挂、NAS 灯变红）。
  // 发现同一个共享挂在带后缀的路径上，先卸掉再按原路径挂回来
  try {
    const vol = config.rootPath.split('/').slice(0, 3).join('/');   // /Volumes/<共享名>
    for (const alt of fs.readdirSync('/Volumes').filter(n => n.startsWith(path.basename(vol) + '-')).map(n => '/Volumes/' + n)) {
      if (fs.existsSync(path.join(alt, path.relative(vol, config.rootPath)))) { console.log(`NAS 挂到了 ${alt}，卸掉重挂`); execFileSync('diskutil', ['unmount', alt], { stdio: 'pipe', timeout: 20000 }); }
    }
  } catch (e) { console.error('处理 NAS 挂载点出错：' + e.message); }
  if (config.nasUrl) { try { execFileSync('osascript', ['-e', `with timeout of 20 seconds\nmount volume "${config.nasUrl}"\nend timeout`], { stdio: 'pipe', timeout: 25000 }); } catch {} }
  return ok();
}

// 分发计划：登记一期但不跑，平台状态都是「计划中」。hub run 时照常开跑
function planDir(dir) {
  const pj = loadProject(dir);
  assertDomestic(pj, dir);
  if (getEpisode(pj.id)) return null;
  upsertEpisode({ id: pj.id, episode: pj.episode, name: pj.name, dir, schedule: pj.schedule || null }); saveSnapshot(pj.id, pj);
  for (const id of Object.keys(pj.platforms).filter(canPublish)) {
    const off = DISABLED.has(id);
    setTask(pj.id, id, pj.platforms[id].skip || off ? 'skipped' : 'planned', pj.platforms[id].skip ? String(pj.platforms[id].skip).slice(0, 80) : off ? '已在系统里停用' : '');
  }
  log(pj.id, '', 'plan', dir); return pj.name;
}
// 扫 rootPath 下三层以内的 publish.json：定时在未来、还没登记的，自动进计划
function scanPlans() {
  const out = [], walk = (d, depth) => {
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (ents.some(e => e.name === 'publish.json')) {
      try { const pj = loadProject(d); if (pj.schedule && Date.parse(pj.schedule) > Date.now() && !getEpisode(pj.id)) { const n = planDir(d); if (n) out.push(n); } } catch {}
      return;
    }
    if (depth < 3) for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')) walk(path.join(d, e.name), depth + 1);
  };
  walk(config.rootPath, 0); return out;
}

// 销售同步和例行巡检各自计时；定时发布保留独立检查。
async function daemon() {
  watchScheduleFile();
  if (!process.env.HUB_NO_WEB && config.web) { const { startWeb } = await import('./web.mjs'); startWeb(); }
  console.log(`发布中控守护进程启动（${drv.mode}）`);
  // 开机后 NAS 往往比守护进程晚挂上：等一等，自己挂一次（密码在钥匙串里），5 分钟还不行再报警
  { let ok = false; for (let i = 0; i < 10 && !(ok = await ensureNas()); i++) await drv.sleep(30000);
    if (ok) console.log('NAS 可读'); else await notify('⚠️ 麦田守护进程启动 5 分钟后仍读不到 NAS（已尝试自动挂载），取链接和封面会失败，请检查 NAS 是否开机'); }
  const MIN = 60000, every = (key, ms) => { const last = +getMeta(key) || 0; if (Date.now() - last < ms) return false; setMeta(key, Date.now()); return true; };
  const timedTasks = db.prepare(`SELECT e.*, t.platform FROM tasks t JOIN episodes e ON e.id = t.episode_id
    WHERE e.schedule IS NOT NULL AND t.platform = 'zsz' AND t.state = 'pending' ORDER BY e.schedule`);
  let courseWorker = null;
  async function watchPublications() {
    for (;;) {
      let next = Date.now() + 5 * MIN;
      try {
        for (const ep of timedTasks.all()) {
          const sched = Date.parse(ep.schedule), now = Date.now();
          if (!Number.isFinite(sched) || DISABLED.has(ep.platform) || !canPublish(ep.platform)) continue;
          if (!SITE || now - Date.parse(ep.created_at) > 14 * 86400e3 || now >= sched + 6 * 60 * MIN) continue;
          const due = sched - ZSZ_LEAD * MIN;
          if (now < due) { next = Math.min(next, due); continue; }
          if (courseWorker || !every(`zszrun:${ep.id}`, 20 * MIN)) continue;
          log(ep.id, 'zsz', 'deferred-run', '定时前自动建课');
          courseWorker = spawn(process.execPath, [process.argv[1], 'run', ep.dir, '--only', 'zsz'], { stdio: 'inherit', timeout: 40 * MIN });
          courseWorker.once('error', e => console.error('知识站建课出错：' + e.message));
          courseWorker.once('close', () => { courseWorker = null; });
        }
      } catch (e) { console.error('定时发布检查出错：' + e.message); }
      await drv.sleep(Math.max(0, next - Date.now()));
    }
  }
  // Publication preflight must not depend on the configurable routine cadence.
  async function watchEveningPreflight() {
    for (;;) {
      try {
        if (every('scanPlans', 30 * MIN)) {
          const n = scanPlans();
          if (n.length) await notify(`🗓 分发计划新增 ${n.length} 期\n${n.join('\n')}`);
        }
          // 发布前一晚 20 点后：第二天要发、还没开跑的期，先查一遍登录，掉线的今晚就扫码
          for (const ep of episodes()) {
            const sched = ep.schedule ? Date.parse(ep.schedule) : 0;
            if (!sched || !eveningCheckDue(sched, Date.now(), Date.now() + 5 * MIN)) continue;
            if (getMeta(`eve:${ep.id}`)) continue;
            const planned = getTasks(ep.id).filter(t => t.state === 'planned').map(t => t.platform);
            const targets = ALL().filter(id => planned.includes(id));
            if (!targets.length) continue;
            setMeta(`eve:${ep.id}`, Date.now());
            const bad = await doctor(targets).catch(() => null);
            if (bad && !bad.length) await notify(`🌙 ${ep.name}\n定于 ${ep.schedule.replace('T', ' ').slice(0, 16)} 发布，${targets.length} 个平台登录都正常`);
            else if (bad) await notify(`🌙 ${ep.name}\n定于 ${ep.schedule.replace('T', ' ').slice(0, 16)} 发布，请提前登录这些平台：${bad.map(i => NAMES[i]).join('、')}`);
          }
      } catch (e) { console.error('发布前检查出错：' + e.message); }
      await drv.sleep(5 * MIN);
    }
  }
  async function checkDaemon() {
    if (!(await ensureNas()) && every('nasAlert', 60 * MIN)) await notify('⚠️ 麦田读不到 NAS，已尝试自动挂载但没成功');
    for (const ep of episodes()) {
      if (Date.now() - Date.parse(ep.created_at) > 14 * 86400e3) continue;
      const tasks = getTasks(ep.id).filter(t => canPublish(t.platform)); if (!tasks.length) continue;
      const sched = ep.schedule ? Date.parse(ep.schedule) : 0;
      // 已建的课复查是否真正上线
      const zt = tasks.find(t => t.platform === 'zsz');
      if (SITE && zt && zt.state === 'scheduled' && every(`zszcheck:${ep.id}`, 10 * MIN)) {
        const pj0 = loadProject(ep.dir); const cs = await zszCourses(pj0.platforms.zsz.title).catch(() => []);
        if (cs.length === 1 && cs[0].vis === 'published') { setTask(ep.id, 'zsz', 'published', '已上线', { url: SITE.courseUrl(cs[0]) }); await notify(`✅ ${ep.name}\n知识站：已上线`); }
      }
      const waiting = tasks.filter(t => t.state === 'awaiting_user');
      const unsettled = tasks.filter(t => ['scheduled', 'reviewing', 'processing', 'verification_pending', 'handed_off'].includes(t.state) || (t.state === 'published' && !t.url && t.platform !== 'channels'));
      if (waiting.length && every(`remind:${ep.id}`, 20 * MIN)) {
        const changed = await sync(ep, waiting.map(t => t.platform), true).catch(() => false);
        const still = getTasks(ep.id).filter(t => {
          if (!canPublish(t.platform) || t.state !== 'awaiting_user') return false;
          if (t.platform === 'xhs' && xhsAndroidRecorded(ep.id)) return false;
          if (!isAndroid(t.platform)) return true;
          const j = androidJournal(ep.id, t.platform);
          return j?.stage === 'draft' && j.readyAt && !j.sent;
        });
        if (still.length && !changed) await notify(`⏰ ${ep.name}\n还在等你点发布：${still.map(t => `${NAMES[t.platform]}${t.detail && t.detail.startsWith('查重失败') ? `（${t.detail.slice(0, 80)}）` : ''}`).join('、')}${sched ? `\n定时时间 ${ep.schedule.replace('T', ' ').slice(0, 16)}` : ''}`);
      }
      if (unsettled.length && linkCheckDue(sched, Date.parse(ep.created_at), Number(getMeta(`sync:${ep.id}`)), Date.now()) && every(`sync:${ep.id}`, 30 * MIN)) {
        await sync(ep, unsettled.map(t => t.platform), true).catch((e) => console.error('sync 出错：' + e.message));
        const left = getTasks(ep.id).filter(t => canPublish(t.platform) && t.state === 'scheduled');
        if (!left.length && !getMeta(`done:${ep.id}`)) { setMeta(`done:${ep.id}`, 1); await notify(`🎉 ${ep.name}\n全部平台已发布\n${table(ep.id)}`); }
      }
    }
    // 新发的一期头三天加密采样（每 6 小时一次），之后回到每天一次
    for (const ep of episodes()) {
      const pub = Date.parse(ep.schedule || ep.created_at); if (!(Date.now() > pub + 30 * MIN && Date.now() < pub + 72 * 3600e3)) continue;
      if (!getTasks(ep.id).some(t => t.state === 'published') || !every(`sample:${ep.id}`, (config.sampleHours || 6) * 60 * MIN)) continue;
      await collectMetrics(ep).catch((e) => console.error('加密采样出错：' + e.message));
    }
    // 登录保活：定期打开一下后台首页（视频号的扫码登录过期快），掉线就提醒，并记下每次保持了多久
    for (const id of config.keepAlive || []) {
      if (DISABLED.has(id) || !canPublish(id) || isAndroid(id)) continue;
      if (!every(`keep:${id}`, (config.keepAliveMinutes || 60) * MIN)) continue;
      const ok = await drv.withTab(LOGIN_PAGES[id], async (t) => !/login|passport|signin/i.test((await chrome.tabs.get(t)).url) && !(await drv.evaluate(t, `/扫码登录/.test(document.body.innerText) && /验证码登录|密码登录/.test(document.body.innerText)`).catch(() => false)), { wait: 12000 }).catch(() => null);
      if (ok === null) continue;
      const was = getMeta(`login:${id}`);
      if (ok && was !== 'ok') { setMeta(`login:${id}`, 'ok'); setMeta(`loginReason:${id}`, ''); setMeta(`loginSince:${id}`, Date.now()); }
      if (!ok && was !== 'out') {
        const since = +getMeta(`loginSince:${id}`) || 0; setMeta(`login:${id}`, 'out');
        // 原因直接挂到平台状态上（系统页那一行动显示），不只留在「最近动态」里
        setMeta(`loginReason:${id}`, since ? `登录过期，这次保持了 ${((Date.now() - since) / 3600e3).toFixed(1)} 小时` : '登录过期，请重新扫码');
        log('', id, 'login-expired', since ? `保持了 ${((Date.now() - since) / 3600e3).toFixed(1)} 小时` : '');
        await notify(`🔑 ${NAMES[id]}登录过期了${since ? `（这次保持了 ${((Date.now() - since) / 3600e3).toFixed(1)} 小时）` : ''}\n发布前请在专用 Chrome 里重新扫码：${LOGIN_PAGES[id]}`);
      }
    }
    // 每天上午 10 点后采一次流量（最近 30 天的期数）
    const metricsDay = latestDailyDay(10);
    if ((getMeta('metricsCutoffDay') || getMeta('metricsDay')) !== metricsDay) {
      setMeta('metricsCutoffDay', metricsDay); setMeta('metricsDay', latestDailyDay(0));
      await metricsReport(episodes().filter(e => Date.now() - Date.parse(e.created_at) < 30 * 86400e3)).catch((e) => console.error('流量采集出错：' + e.message));
      // 采完流量：到第 1/3/7 天的期出复盘卡片，周一出周报（每条只发一次）
      try { const R = await import('./review.mjs'); for (const t of R.due((k) => { if (getMeta(k)) return false; setMeta(k, Date.now()); return true; })) await notify(t); }
      catch (e) { console.error('复盘出错：' + e.message); }
    }
    // 每天上午体检一次，有平台掉线才通知
    const day = latestDailyDay(9);
    if ((getMeta('doctorCutoffDay') || getMeta('doctorDay')) !== day) {
      setMeta('doctorCutoffDay', day); setMeta('doctorDay', latestDailyDay(0));
      await doctor().catch((e) => console.error('体检出错：' + e.message));
    }
  }
  await Promise.all([
    watchSchedule('sales', () => SITE?.salesOnly, syncScheduledSales, e => console.error('小鹅通销售同步出错：' + e.message)),
    watchSchedule('daemon', () => true, checkDaemon, e => console.error('守护检查出错：' + e.message)),
    watchPublications(),
    watchEveningPreflight(),
  ]);
}

async function stepAndroidCommand(submit = false) {
  const ep = getEpisode(args[1]), id = args[2];
  if (!ep || !['xhs', 'x'].includes(id) || !isAndroid(id) || DISABLED.has(id)) throw refuse('选择已登记且已启用的 Android 平台。X 的 Chrome 编辑器交给 owner 人工处理');
  if (submit) {
    const ownFlag = `--authorize-${id}`, otherFlag = id === 'xhs' ? '--authorize-x' : '--authorize-xhs';
    if (!args.includes(ownFlag) || args.includes(otherFlag)) throw refuse(`使用针对本期的 hub submit <id> ${id} ${ownFlag} 并逐步核对截图`);
    if (['--draft', '--manual', '--verify', '--discard-draft'].some(flag => args.includes(flag)) || (id === 'xhs' && config.manual?.includes(id))) {
      throw refuse('当前为草稿、manual 或核验模式，保留人工处理');
    }
  }
  const review = opt('--review');
  if (review && !/^[a-f0-9]{64}$/.test(review)) throw refuse('截图复核凭据格式无效');
  const held = holdPublishLock(ep.id);
  let published = false;
  try {
    const pj = loadProject(ep.dir);
    if (pj.id !== ep.id) throw refuse('当前工程与授权期 ID 不一致');
    if (!pj.platforms[id] || pj.platforms[id].skip) throw refuse('工程中没有可操作的平台');
    const errors = domesticErrors(pj, ep.dir, [id]);
    if (errors.length) {
      console.log(JSON.stringify(handoff(ep.dir, pj, id, 'content-gate', errors.join('；'))));
      throw refuse(errors.join('；'));
    }
    if (getTask(ep.id, id)?.state === 'published') { console.log(table(ep.id)); return; }
    if (submit && getTask(ep.id, id)?.state === 'scheduled') throw refuse('本期已有定时记录，只能核验');
    if (!androidJournal(ep.id, id)) throw refuse('先运行 hub run <工程目录> --only ' + id + ' 生成截图和预填记录');
    const r = await androidStep(ep, pj, id, { review, verify: args.includes('--verify'), submit, discard: args.includes('--discard-draft') });
    published = !!r.post;
    console.log(JSON.stringify(r));
  } finally { held.release(); }
  if (published) await sync(ep, [id], true);
}

let code = 0;
try {
  if (cmd === 'run') await run();
  else if (cmd === 'submit') await submitOne();
  else if (cmd === 'android-step') await stepAndroidCommand();
  else if (cmd === 'sync') { const ep = getEpisode(args[1]); if (!ep) throw new Error('没有这一期，先 hub status 看 id'); await sync(ep, opt('--only') ? opt('--only').split(',') : null); }
  else if (cmd === 'doctor') await doctor();
  else if (cmd === 'board') { await drv.ensure(); const r = await boardSync(); console.log(JSON.stringify(r)); }
  else if (cmd === 'review') {   // hub review <id> [天数]：看某一期发布 N 天的复盘（加 --notify 发飞书）
    const R = await import('./review.mjs'); const ep = getEpisode(args[1]); if (!ep) throw new Error('没有这一期，先 hub status 看 id');
    const t = R.reviewText(R.review(ep, +(args[2] && !args[2].startsWith('--') ? args[2] : 1))); console.log(t); if (args.includes('--notify')) await notify(t);
  }
  else if (cmd === 'weekly') { const R = await import('./review.mjs'); const w = R.weekly(); console.log(w.text); if (args.includes('--notify')) await notify(w.text); }
  else if (cmd === 'metrics') { if (opt('--skip')) SKIP_METRICS = opt('--skip').split(','); const id = args[1] && !args[1].startsWith('--') ? args[1] : null; const list = id ? [getEpisode(id)].filter(Boolean) : episodes().filter(e => Date.now() - Date.parse(e.created_at) < 30 * 86400e3); await metricsReport(list, { accounts: !id }); }
  else if (cmd === 'plan') {   // 只登记、不上传：大屏「分发计划」里先看到这一期
    if (args[1] && !args[1].startsWith('--')) { const r = planDir(path.resolve(args[1])); console.log(r ? `已登记计划：${r}` : '这一期已经登记过了'); }
    else { const n = scanPlans(); console.log(`扫描完成，新登记 ${n.length} 期${n.length ? '：' + n.join('、') : ''}`); }
  }
  else if (cmd === 'adopt') {   // 把已经发过的一期登记进来（不上传），按标题去各平台取链接
    const dir = path.resolve(args[1] || ''), pj = loadProject(dir), ep = { id: pj.id, episode: pj.episode, name: pj.name, dir, schedule: pj.schedule || null };
    upsertEpisode(ep); saveSnapshot(ep.id, pj); for (const id of Object.keys(pj.platforms).filter(canPublish)) if (!getTask(ep.id, id)) setTask(ep.id, id, DISABLED.has(id) ? 'skipped' : 'pending', DISABLED.has(id) ? '已在系统里停用' : '登记的往期');
    await sync(getEpisode(ep.id)); console.log(table(ep.id));
  }
  else if (cmd === 'login') {
    // --only bilibili,channels：只开这几家（系统页按平台登录用）；不带就全开
    const only = opt('--only') ? opt('--only').split(',') : null;
    const loginIds = SITE?.salesOnly && !DISABLED.has('zsz') ? [...ALL(), 'zsz'] : ALL();
    const ids = only ? loginIds.filter(id => only.includes(id)) : loginIds;
    if (!ids.length) throw new Error('没有可打开的平台（都被停用了？）');
    const browser = chromeIds(ids);
    if (ids.some(isAndroid)) console.log('Android 平台请在手机上检查现有登录，运行 node src/android/preflight.mjs 只读检查通道');
    const p = browser.length ? pluginInfo() : {}, needStore = browser.some(canPublish) && p.source !== 'local' && !p.dir;
    if (browser.length) await drv.openForLogin([...(needStore ? [STORE_URL] : []), ...browser.map(i => LOGIN_PAGES[i])]);
    if (needStore) console.log(`第一步：在专用 Chrome 里的应用商店页面点「添加至 Chrome」，装上麦田发布助手（之后 Chrome 会自动更新它）`);
    console.log(`专用 Chrome 已打开 ${browser.length} 个平台页面，登录完运行 hub doctor 检查`);
  }
  else if (cmd === 'metrics-accounts') { SKIP_METRICS = (opt('--skip') || '').split(','); await accountMetricsReport(); }
  else if (cmd === 'metrics-login') {
    const { currentAccountTargets } = await import('./account-collect.mjs');
    const target = currentAccountTargets().find(t => t.id === args[1] && t.platform === 'bilibili');
    if (!target) throw Object.assign(new Error('请选择已启用的 B站账号'), { quiet: true });
    try { await drv.openTrafficLogin(target); }
    catch (e) { throw Object.assign(e, { quiet: true }); }
    console.log(`${target.name}：请在专用 Chrome 登录，随后运行 hub metrics`);
  }
  else if (cmd === 'followers') { await drv.ensure(); console.log(JSON.stringify(await collectFollowers(opt('--only') ? opt('--only').split(',') : null, opt('--skip') ? opt('--skip').split(',') : []), null, 1)); }
  else if (cmd === 'daemon') await daemon();
  else if (cmd === 'web') { const { startWeb } = await import('./web.mjs'); startWeb(); await new Promise(() => {}); }
  else if (cmd === 'status') {
    const list = args[1] && !args[1].startsWith('--') ? [getEpisode(args[1])].filter(Boolean) : episodes().slice(0, 5);
    if (!list.length) console.log('还没有记录');
    for (const e of list) { console.log(`\n【${e.id}】${e.name}  定时 ${e.schedule || '立即'}\n${table(e.id)}`); if (args.includes('--logs')) console.log(recentLogs(e.id).map(l => `  ${l.ts.slice(11, 19)} ${l.platform} ${l.action} ${l.result}`).join('\n')); }
  } else if (cmd === 'mark') {
    if (args[3] === 'published' && MANAGED.includes(args[2])) {
      throw refuse('该平台须经本人主页和具体帖子核验，使用 hub sync 或 hub android-step --verify');
    }
    setTask(args[1], args[2], args[3], (args[4] && !args[4].startsWith('--') ? args[4] : '人工标记'), { url: opt('--url') || undefined }); log(args[1], args[2], 'mark', args[3]); console.log(table(args[1])); }
  else if (cmd === 'notify-test') await notify('发布中控已接通 ✅');
  else console.log('用法：hub login [--only a,b] | doctor [--only a,b] [--quiet] | run <工程目录> [--only a,b] [--force] | status [id] [--logs] | sync <id> | followers [--skip xhs] | metrics [id] [--skip xhs] | metrics-accounts [--skip a,b] | metrics-login <bilibili[@账号]> | mark <id> <平台> <状态> | submit <id> <instagram|threads|youtube|xhs|x> | android-step <id> <xhs|x> [--review SHA] [--verify] | daemon\nAndroid 实发需要 submit <id> xhs --authorize-xhs 或 submit <id> x --authorize-x，按截图追加 --review SHA');
} catch (e) { console.error('出错：' + e.message); if (!e.quiet) await notify(`❌ 发布中控出错：${e.message.slice(0, 300)}${helpTip()}`); code = 1; }
await drv.close(); db.close(); process.exit(code);
