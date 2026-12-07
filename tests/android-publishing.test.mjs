import test from 'node:test';
import assert from 'node:assert/strict';
import * as targets from '../src/targets.mjs';

test('publishing defaults to Android only for X and Xiaohongshu', () => {
  assert.equal(targets.publishTransport({}, 'xhs'), 'android');
  assert.equal(targets.publishTransport({}, 'x'), 'android');
  assert.equal(targets.publishTransport({}, 'bilibili'), 'chrome');
  assert.equal(targets.publishTransport({ publishTransport: { xhs: 'chrome' } }, 'xhs'), 'chrome');
});

test('the shared domestic gate scans nested content on both domestic targets', async () => {
  const { domesticErrors } = await import('../src/publish-content.mjs');
  const errors = domesticErrors({
    platforms: {
      xhs: { covers: ['3x4'], mode: 'images', topics: ['AI'], material: { alt: '扫码加我' } },
      bilibili: { desc: '查看 https://example.com' },
    },
  });
  assert.equal(errors.length, 2);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ADB_IME, DEFAULT_IME, endpoint, phone } from '../src/android/adb.mjs';
import { advanceAndroid } from '../src/android/flow.mjs';
import { readTree, point, xProfile, xDrawerIdentity, xhsIdentity } from '../src/android/ui.mjs';
import { domesticErrors } from '../src/publish-content.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const config = { mode: 'direct', address: '192.0.2.10:5555', accounts: { x: '@test_handle', xhs: { name: '合成账号', id: '1234567890' } } };
const pkg = { x: 'com.twitter.android', xhs: 'com.xingin.xhs' };
const escape = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/\n/g, '&#10;');
function xml(platform, spec) {
  function node({ children = [], ...attrs }) {
    const data = { bounds: '[0,0][540,1200]', enabled: 'true', package: pkg[platform], ...attrs };
    if (attrs.id) { data['resource-id'] = `${pkg[platform]}:id/${attrs.id}`; delete data.id; }
    const properties = Object.entries(data).map(([k, v]) => `${k}="${escape(v)}"`).join(' ');
    return `<node ${properties}>${children.map(node).join('')}</node>`;
  }
  return `<?xml version="1.0"?><hierarchy>${node({ children: spec })}</hierarchy>`;
}
const button = (text, x, y, extra = {}) => ({ text, bounds: `[${x - 12},${y - 12}][${x + 13},${y + 13}]`, clickable: 'true', ...extra });
const field = (id, text, x, y, focused) => button(text, x, y, { id, class: 'android.widget.EditText', focused });
const profile = (handle = 'test_handle', posts = [], bio = '') => [
  { id: 'profile_header', children: [{ id: 'screen_name', text: `@${handle}` }, { id: 'bio', text: bio }] },
  button('Edit profile', 50, 60), button('Compose post', 477, 1043),
  ...(posts.length ? posts : [{ text: 'No posts yet' }]),
];
const row = (id, text, handle = 'test_handle', pinned = false, publicEvidence = true) => ({ id: 'tweet', children: [
  { text: `@${handle}`, id: 'screen_name' },
  { text, id: 'tweet_text' },
  { text: `https://x.com/${handle}/status/${id}` },
  ...(pinned ? [{ text: 'Pinned' }] : []),
  ...(publicEvidence ? [{ id: 'tweet_visibility', text: 'Public' },
    { id: 'tweet_timestamp', text: new Date(Number((BigInt(id) >> 22n) + 1288834974657n)).toISOString() }] : []),
] });
const xhsBottom = () => ({ bounds: '[0,1112][540,1176]', children: [
  { text: '首页', clickable: 'true', bounds: '[0,1112][108,1176]' },
  { id: 'index_store', clickable: 'true', bounds: '[108,1112][216,1176]' },
  { 'content-desc': '发布', clickable: 'true', bounds: '[216,1112][324,1176]' },
  { text: '消息', clickable: 'true', bounds: '[324,1112][432,1176]' },
  { 'content-desc': '我', clickable: 'true', bounds: '[432,1112][540,1176]' },
] });
const xhsProfile = (id = '1234567890', name = '合成账号') => [
  { children: [{ text: name }, { text: `小红书号：${id}` }] },
  button('编辑主页', 50, 60), xhsBottom(), { text: '暂无笔记' },
];
const noteId = 'abcdef1234567890abcdef12';
const noteUrl = `https://www.xiaohongshu.com/explore/${noteId}`;
const noteFields = values => Object.entries(values).map(([id, text]) => ({ id: `note_${id}`, text }));
const xhsCard = () => button('', 100, 450, { id: 'note_card', children: noteFields({ permalink: noteUrl, title: '离线标题' }) });
const xhsComposer = (id = config.accounts.xhs.id, associated = false) => ({
  id: 'composer_header',
  children: [
    { id: 'composer_account', text: config.accounts.xhs.name }, { id: 'composer_account_id', text: id },
    ...(associated ? [{ id: 'linked_accounts', children: xhsComposer().children }] : []),
  ],
});
const snowflake = when => ((BigInt(when) - 1288834974657n) << 22n).toString();

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-android-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function adbMock({ lock = 'showing=false', power = 'Awake', state = 'device', ime = DEFAULT_IME, failPull = false, failRestore = false, sticky = false } = {}) {
  const calls = [];
  const files = new Set();
  const snapshot = { scene: 'home', pkg: 'launcher' };
  const run = async (program, args) => {
    assert.equal(program, 'adb');
    assert.deepEqual(args.slice(0, 2), ['-s', '192.0.2.10:5555']);
    const c = args.slice(2);
    calls.push(c);
    let stdout = '';
    if (c[0] === 'get-state') stdout = state;
    else if (c[0] === 'pull') {
      if (failPull) throw Object.assign(new Error('secret raw command'), { stderr: 'secret device output' });
      fs.writeFileSync(c[2], Buffer.concat([PNG, Buffer.from(JSON.stringify(snapshot))]));
    } else if (c[0] === 'push') files.add(c[2]);
    else if (c[0] === 'shell') {
      const shell = c.slice(1);
      const key = shell.slice(0, 2).join(' ');
      if (key === 'dumpsys power') stdout = `mWakefulness=${power}\n`;
      else if (key === 'dumpsys window' && shell[2] === 'displays') stdout = `mCurrentFocus=Window{abc u0 ${snapshot.pkg}/.App}`;
      else if (key === 'dumpsys input_method') stdout = `mCurMethodId=${ime}\nmBoundToMethod=${!snapshot.brokenIme}\nmCurAttribute=EditorInfo packageName=${snapshot.pkg}\nmInputShown=false`;
      else if (key === 'dumpsys window') stdout = `  KeyguardServiceDelegate\n    ${lock}\n    inputRestricted=false\n`;
      else if (key === 'wm size') stdout = 'Physical size: 1080x2400\nOverride size: 540x1200\n';
      else if (key === 'settings get') stdout = snapshot.imeOverride ?? ime;
      else if (key === 'ime set' && !(failRestore && shell[2] !== ADB_IME)) ime = shell[2];
      else if (shell[0] === 'screencap') files.add(shell.at(-1));
      else if (key === 'rm -f' && !sticky) files.delete(shell[2]);
      else if (key === 'ls -a') stdout = [...files].map(f => path.basename(f)).join('\n');
      else if (key === 'dumpsys activity') stdout = `  topResumedActivity=ActivityRecord{123 u0 ${snapshot.pkg}/.App t1}\n`;
      else if (key === 'cat /sdcard/_maitian_ui.xml') stdout = snapshot.tree();
      else if (key === 'cmd package') stdout = shell.at(-1) === 'android.intent.category.HOME' ? 'launcher/.Home' : `${shell.at(-1)}/.App`;
      else if (key === 'am start') snapshot.onLaunch(shell.at(-1).split('/')[0]);
      else if (shell[0] === 'input') snapshot.onInput?.(shell);
      else if (shell[0] === 'am' && shell[1] === 'broadcast') snapshot.onBroadcast?.(shell);
    }
    return { stdout };
  };
  return { device: phone(config, run), calls, files, snapshot, currentIme: () => ime };
}

test('preflight is read-only, proves explicit unlocked state and uses scaled override', async () => {
  const mock = adbMock();
  assert.deepEqual(await mock.device.preflight(), { width: 540, height: 1200, ime: DEFAULT_IME, fallback: DEFAULT_IME });
  assert.deepEqual(mock.calls, [['get-state'], ['shell', 'dumpsys', 'power'], ['shell', 'dumpsys', 'window', 'policy'], ['shell', 'wm', 'size'], ['shell', 'settings', 'get', 'secure', 'default_input_method']]);
  const n = readTree(xml('x', [button('Compose post', 477, 1043)]), pkg.x)[1];
  assert.deepEqual(point(n, { width: 540, height: 1200 }, [955, 2085]), [478, 1043]);
  assert.equal(endpoint({ mode: 'forwarder' }), '127.0.0.1:15555');
});

for (const [options, code] of [
  [{ lock: 'showing=true' }, 'locked'],
  [{ lock: 'mDreamingLockscreen=false' }, 'locked'],
  [{ power: 'Asleep' }, 'locked'],
  [{ state: 'unauthorized' }, 'unauthorized'],
  [{ state: 'offline' }, 'offline'],
  [{ ime: ADB_IME }, 'ime-evidence'],
  [{ ime: 'invalid;whoami' }, 'ime-evidence'],
]) test(`preflight holds ${JSON.stringify(options)} before any mutation`, async () => {
  const mock = adbMock(options);
  await assert.rejects(mock.device.preflight(), { code });
  assert.ok(mock.calls.every(args => !args.some(a => ['input', 'ime', 'am', 'connect'].includes(a))));
});

test('shell arguments and serial reject injection; Unicode copy goes as one Base64 data argument', async () => {
  assert.throws(() => endpoint({ address: '192.0.2.10:5555;touch /tmp/pwned' }), { code: 'config' });
  assert.throws(() => endpoint({ mode: 'forwarder', address: '192.0.2.10:5555' }), { code: 'config' });
  const mock = adbMock();
  await assert.rejects(mock.device.launch('x;id'), { code: 'unsafe-argument' });
  await assert.rejects(mock.device.setIme('bad/.Ime;whoami'), { code: 'ime-evidence' });
  await assert.rejects(mock.device.push('/tmp/a', '/sdcard/DCIM/MaitianMuse/evil;id.jpg'), { code: 'media' });
  const copy = "包含中文、`id`、$HOME、'和换行\n第二行";
  await mock.device.type(copy);
  await mock.device.clear();
  assert.deepEqual(mock.calls, [
    ['shell', 'am', 'broadcast', '-a', 'ADB_INPUT_B64', '-p', 'com.android.adbkeyboard', '--es', 'msg', Buffer.from(copy).toString('base64')],
    ['shell', 'am', 'broadcast', '-a', 'ADB_CLEAR_TEXT', '-p', 'com.android.adbkeyboard'],
  ]);
});

test('macOS base64 encodes long UTF-8 without GNU options or inserted line breaks', () => {
  const text = '标题中文 $HOME & `echo X`\n'.repeat(25);
  const result = spawnSync('bash', [path.join(ROOT, 'skills/android-phone-publishing/scripts/phone.sh'), 'encode', text], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, Buffer.from(text).toString('base64'));
});

for (const options of [{}, { failPull: true }, { sticky: true }]) test(`screenshot cleans fixed path in finally and verifies cleanup ${JSON.stringify(options)}`, async t => {
  const mock = adbMock(options);
  const file = path.join(directory(t), 'shot.png');
  if (options.failPull || options.sticky) await assert.rejects(mock.device.capture(file), err => !err.message.includes('secret') && err.code === (options.sticky ? 'cleanup' : 'disconnected'));
  else await mock.device.capture(file);
  assert.deepEqual(mock.calls.slice(-2), [['shell', 'rm', '-f', '/sdcard/_shot.png'], ['shell', 'ls', '-a', '/sdcard']]);
  if (!options.sticky) assert.equal(mock.files.has('/sdcard/_shot.png'), false);
});

const xHome = () => [{ id: 'MainLanding', children: [{ id: 'scaffold_home_tabbed', children: [
  button('', 45, 104, { 'content-desc': '显示导航栏' }),
  button('', 478, 1034, { children: [{ 'content-desc': '发帖' }] }),
] }] }];

function flowFixture(t, platform, { video = false, wrong = false, ignored = 0, failRestore = false, duplicate = false, homeEntry = false,
  failHome = false, failTap = false, note = {}, publicX = true, oldDraft = false, brokenIme = false } = {}) {
  const dir = directory(t);
  const mock = adbMock({ failRestore, ime: failRestore ? 'com.example.ime/.Keyboard' : DEFAULT_IME });
  const snap = mock.snapshot;
  snap.brokenIme = brokenIme;
  if (oldDraft) snap.body = '原有内容';
  const project = { version: 1, platforms: { [platform]: platform === 'x' ? { text: '离线文案\n第二行' } : { title: '离线标题', body: '离线正文', topics: ['话题'], covers: ['cover.png'], ...(video ? { video: 'movie.mp4' } : { mode: 'images', images: ['b.png', 'c.png'] }) } } };
  if (platform === 'xhs') for (const name of ['cover.png', 'b.png', 'c.png', 'movie.mp4']) fs.writeFileSync(path.join(dir, name), 'fixture');
  let journal, submitCount = 0;
  const selections = new Set(), touches = {};
  const base = row(snowflake(Date.now() - 90_000), '原有帖子', 'test_handle', true);
  const set = scene => { snap.scene = scene; snap.focus = ''; };
  snap.onLaunch = target => { snap.pkg = target; set('feed'); };
  const sends = () => button(platform === 'x' ? 'Post' : snap.sendLabel || '发布笔记', 479, 105, { enabled: String(!!snap.body || !!snap.forceSend) });
  const picker = cover => [...mock.files].map(remote => path.basename(remote)).filter(name => /mm_/.test(name) && (cover ? !name.endsWith('.mp4') : video ? name.endsWith('.mp4') : true)).map((name, i) => button(name, 90 + i * 100, 300, { selected: String(selections.has(name)) }));
  let publishedAt, postedId = snowflake(Date.now());
  const fullNote = () => ({ id: 'note_detail', children: noteFields({
    permalink: noteUrl, author_id: config.accounts.xhs.id, author_name: config.accounts.xhs.name,
    title: snap.title, body: snap.body, published_at: publishedAt, visibility: '公开', ...note,
  }) });
  snap.tree = () => xml(platform, ({
    feed: platform === 'xhs' ? [xhsBottom()] : homeEntry ? xHome() : [button('Show navigation menu', 48, 40)],
    drawer: [{ children: [{ text: wrong ? '@other_handle' : '@test_handle' }, { children: [button('Profile', 55, 400)] }] }],
    profile: platform === 'x' ? profile('test_handle', [base]) : xhsProfile(wrong ? '9999999999' : '1234567890'),
    menu: [button('从相册选择', 270, 839)],
    picker: [...picker(false), button('下一步', 460, 1138)],
    preview: [button('下一步', 460, 1138)],
    cover: [...picker(true), button('完成', 460, 1138)],
    editor: [
      ...(platform === 'xhs' ? [field('title_input', snap.title || '', 200, 300, snap.focus === 'title'), button('编辑封面', 60, 100), xhsComposer(snap.composerId, snap.associated)] : [{ id: 'composer_header', children: [{ id: 'composer_account', text: '@test_handle' }] }]),
      field(platform === 'x' ? 'composer_text' : 'content_input', snap.body || '', platform === 'x' ? 200 : 150, platform === 'x' ? 180 : 350, snap.focus === 'body'),
      sends(),
      ...(snap.scheduled ? [button('定时发布', 220, 110, { checked: 'true' })] : []),
    ],
    duplicate: [{ text: '帖子未发送 — 你已经发过这条了' }, button('确定', 50, 60)],
    posted: platform === 'xhs' ? [...xhsProfile().slice(0, -1), xhsCard()] : profile('test_handle', [base, row(postedId, project.platforms.x?.text, 'test_handle', false, publicX)]),
    detail: [fullNote()],
    final: [],
  })[snap.scene] || []);
  snap.onInput = shell => {
    if (shell.includes('KEYCODE_BACK')) { set('feed'); return; }
    if (shell.includes('KEYCODE_HOME')) {
      if (!failHome) { snap.pkg = 'launcher'; set('final'); }
      return;
    }
    const [x, y] = shell.slice(2, 4).map(Number);
    touches[snap.scene] = (touches[snap.scene] || 0) + 1;
    if (snap.scene === 'feed' && touches.feed <= ignored) return;
    if (snap.scene === 'feed') return set(platform === 'x' ? homeEntry && y > 1000 ? 'editor' : 'drawer' : submitCount ? 'posted' : 'profile');
    if (snap.scene === 'drawer') return set('profile');
    if (snap.scene === 'profile') return set(platform === 'x' ? 'editor' : 'menu');
    if (snap.scene === 'menu') return set('picker');
    if (snap.scene === 'picker' || snap.scene === 'cover') {
      if (y > 1000) return set(snap.scene === 'cover' ? 'editor' : 'preview');
      const n = picker(snap.scene === 'cover')[Math.round((x - 90) / 100)];
      if (n) selections.add(n.text);
      return;
    }
    if (snap.scene === 'preview') return set('editor');
    if (snap.scene === 'editor') {
      if (x > 400) {
        submitCount++;
        publishedAt = new Date().toISOString();
        postedId = snowflake(Date.parse(publishedAt));
        set(duplicate ? 'duplicate' : 'posted');
        if (failTap) throw new Error('ADB result lost');
        return;
      }
      if (x < 100) return set('cover');
      snap.focus = y === 300 ? 'title' : 'body';
    }
    if (snap.scene === 'posted' && platform === 'xhs') return set('detail');
    if (snap.scene === 'duplicate') set('posted');
  };
  snap.onBroadcast = shell => {
    if (shell.includes('ADB_INPUT_B64')) snap[snap.focus] = Buffer.from(shell.at(-1), 'base64').toString();
    if (shell.includes('ADB_CLEAR_TEXT')) snap[snap.focus] = '';
  };
  const step = opts => advanceAndroid({ device: mock.device, config, dir, project, id: platform, journal: structuredClone(journal), save: val => { journal = structuredClone(val); }, wait: async () => {}, ...opts });
  const progress = async (opts, max = 40) => {
    for (let i = 0; i < max; i++) {
      const review = await step(opts);
      if (review.code !== 'review') return review;
      const result = await step({ ...opts, review: review.review });
      if (result.code !== 'step') return result;
    }
    throw new Error('fixture exceeded number of steps');
  };
  return { dir, mock, snap, project, step, progress, touches, selections, submitCount: () => submitCount, journal: () => journal };
}

test('X opens the home floating plus after checking the drawer account, and holds submit without a profile baseline', async t => {
  const f = flowFixture(t, 'x', { homeEntry: true });
  const draft = await f.progress();
  assert.equal(draft.code, 'draft', draft.diagnosis);
  assert.equal(f.touches.drawer, undefined);
  assert.equal(f.touches.profile, undefined);
  assert.equal(f.touches.feed, 2);
  assert.equal((await f.step({ submit: true })).code, 'submit-held');
  assert.equal(f.submitCount(), 0);
});

test('XHS chooses the red plus in the bottom bar even with a separate campaign CTA', async t => {
  const f = flowFixture(t, 'xhs');
  const tree = f.snap.tree;
  f.snap.tree = () => {
    if (f.snap.scene !== 'profile') return tree();
    return xml('xhs', [...xhsProfile(), button('去发布', 455, 690), button('创建笔记', 220, 500)]);
  };
  const draft = await f.progress();
  assert.equal(draft.code, 'draft', draft.diagnosis);
  const gestures = f.mock.calls.filter(c => c.includes('swipe'));
  assert.ok(gestures.some(c => Number(c[3]) > 216 && Number(c[3]) < 324 && Number(c[4]) > 1112));
  assert.ok(!gestures.some(c => c[3] === '220' || c[3] === '455'));
});

for (const video of [false, true]) test(`XHS ${video ? 'video + cover' : 'ordered multi-image'} prefills and never taps publish`, async t => {
  const f = flowFixture(t, 'xhs', { video });
  const r = await f.progress();
  assert.equal(r.code, 'draft', r.diagnosis);
  assert.equal(f.snap.scene, 'editor');
  assert.equal(f.snap.title, '离线标题');
  assert.equal(f.snap.body, '离线正文\n#话题');
  assert.equal(f.selections.size, video ? 2 : 3);
  assert.equal(f.submitCount(), 0);
  assert.equal(f.mock.currentIme(), DEFAULT_IME);
  assert.equal(f.mock.calls.filter(c => c.includes('ADB_INPUT_B64')).length, 2);
  assert.ok(r.screenshots.every(file => path.isAbsolute(file) && fs.existsSync(file)));
  assert.equal(f.mock.files.has('/sdcard/_shot.png'), false);
});

for (const target of ['xhs', 'x']) test(`${target} wrong account holds even when controls match`, async t => {
  const f = flowFixture(t, target, { wrong: true });
  const r = await f.progress();
  assert.equal(r.code, 'account', r.diagnosis);
  assert.equal(f.mock.calls.some(c => c[0] === 'push' || c.includes('ADB_INPUT_B64')), false);
  assert.equal(f.submitCount(), 0);
});

test('first known no-op short swipe retries once; a second unchanged observation returns MIUI diagnostic', async t => {
  const ok = flowFixture(t, 'xhs', { ignored: 1 });
  assert.equal((await ok.progress()).code, 'draft');
  assert.equal(ok.touches.feed, 2);
  const dead = flowFixture(t, 'xhs', { ignored: 2 });
  const r = await dead.progress();
  assert.equal(r.code, 'touch');
  assert.match(r.diagnosis, /USB debugging \(Security settings\)/);
  assert.equal(dead.touches.feed, 2);
});

test('IME restore failure retains owner handoff and does not send another broadcast', async t => {
  const f = flowFixture(t, 'x', { failRestore: true });
  const r = await f.progress();
  assert.equal(r.code, 'ime-restore', r.diagnosis);
  assert.equal(f.mock.calls.filter(c => c.includes('ADB_INPUT_B64')).length, 1);
  assert.equal(f.mock.calls.filter(c => c.includes('default_input_method')).length > 1, true);
  assert.equal(f.journal().originalIme.ime, 'com.example.ime/.Keyboard');
  assert.equal(r.body, f.project.platforms.x.text);
});

test('X defaults to draft and one authorized submit with duplicate notice reaches own new permalink', async t => {
  const f = flowFixture(t, 'x', { duplicate: true });
  assert.equal((await f.progress()).code, 'draft');
  assert.equal(f.submitCount(), 0);
  assert.equal((await f.step({ submit: true })).code, 'review');
  assert.equal((await f.step()).code, 'submit-held');
  const ready = await f.step({ submit: true });
  const clicked = await f.step({ submit: true, review: ready.review });
  assert.equal(clicked.code, 'step', clicked.diagnosis);
  assert.equal(f.submitCount(), 1);
  assert.equal((await f.step({ submit: true, review: ready.review })).code, 'submit-held');
  const verified = await f.progress({ verify: true });
  assert.equal(verified.code, 'published', verified.diagnosis);
  assert.match(verified.post.url, /^https:\/\/x\.com\/test_handle\/status\/\d+$/);
  assert.ok(fs.existsSync(verified.post.evidence));
  assert.equal(f.snap.scene, 'final');
  assert.equal(f.submitCount(), 1);
});

test('XHS accepts a fresh visual submit once and archives verified public note, author and time', async t => {
  const f = flowFixture(t, 'xhs');
  assert.equal((await f.progress()).code, 'draft');
  const ready = await f.step({ submit: true });
  assert.equal(ready.code, 'review', ready.diagnosis);
  assert.equal((await f.step({ review: ready.review })).code, 'submit-held');
  const clicked = await f.step({ submit: true, review: ready.review });
  assert.equal(clicked.code, 'step', clicked.diagnosis);
  assert.equal(f.submitCount(), 1);
  assert.ok(fs.existsSync(f.journal().sentEvidence));
  assert.equal((await f.step({ submit: true, review: ready.review })).code, 'submit-held');
  const verified = await f.progress({ verify: true });
  assert.equal(verified.code, 'published', verified.diagnosis);
  assert.equal(verified.post.url, noteUrl);
  assert.ok(Date.parse(verified.post.publishedAt) >= f.journal().sentAt);
  assert.ok(fs.existsSync(verified.post.evidence));
  assert.equal(f.snap.scene, 'final');
  assert.equal(f.mock.currentIme(), DEFAULT_IME);
  assert.equal(f.submitCount(), 1);
});

test('XHS refuses changed active composer account after draft inspection', async t => {
  const f = flowFixture(t, 'xhs');
  assert.equal((await f.progress()).code, 'draft');
  const { review } = await f.step({ submit: true });
  f.snap.composerId = '9999999999';
  f.snap.associated = true;
  const result = await f.step({ submit: true, review });
  assert.equal(result.code, 'account', result.diagnosis);
  assert.equal(f.submitCount(), 0);
  assert.equal(f.snap.scene, 'editor');
});

test('XHS refuses a scheduled editor or generic publish control', async t => {
  const f = flowFixture(t, 'xhs');
  assert.equal((await f.progress()).code, 'draft');
  f.snap.scheduled = true;
  assert.equal((await f.step({ submit: true })).code, 'schedule');
  f.snap.scheduled = false;
  f.snap.sendLabel = '发布';
  assert.equal((await f.step({ submit: true })).code, 'ui');
  assert.equal(f.submitCount(), 0);
});

for (const note of [
  { author_id: '9999999999' }, { body: '不同文案' }, { permalink: '' },
  { permalink: 'https://www.xiaohongshu.com/explore/abcdef1234567890abcdef13' },
  { published_at: '2020-01-01T00:00:00.000Z' }, { published_at: '' },
  { visibility: '仅自己可见' }, { visibility: '' }, { status: '审核中' },
]) test(`XHS verification retains send lock without complete public proof ${JSON.stringify(note)}`, async t => {
  const f = flowFixture(t, 'xhs', { note });
  assert.equal((await f.progress()).code, 'draft');
  const ready = await f.step({ submit: true });
  assert.equal((await f.step({ submit: true, review: ready.review })).code, 'step');
  const result = await f.progress({ verify: true });
  assert.equal(result.code, 'verify', result.diagnosis);
  assert.equal(f.submitCount(), 1);
  assert.equal(f.journal().sent, true);
  assert.equal(f.journal().post, undefined);
  assert.equal(f.snap.scene, 'final');
});

test('XHS lost ACK or HOME failure preserves single-send state and reports cleanup outcome', async t => {
  const uncertain = flowFixture(t, 'xhs', { failTap: true });
  assert.equal((await uncertain.progress()).code, 'draft');
  const result = await uncertain.progress({ submit: true });
  assert.equal(result.code, 'disconnected', result.diagnosis);
  assert.equal(uncertain.snap.scene, 'final');
  assert.equal(uncertain.journal().sent, true);
  assert.equal((await uncertain.step({ submit: true })).code, 'submit-held');
  assert.equal((await uncertain.progress({ verify: true })).code, 'published');
  assert.equal(uncertain.submitCount(), 1);

  const unclean = flowFixture(t, 'xhs', { failHome: true });
  assert.equal((await unclean.progress()).code, 'draft');
  const ready = await unclean.step({ submit: true });
  assert.equal((await unclean.step({ submit: true, review: ready.review })).code, 'step');
  const verified = await unclean.progress({ verify: true });
  assert.equal(verified.code, 'published', verified.diagnosis);
  assert.match(verified.diagnosis, /HOME.*未/);
  assert.equal(unclean.submitCount(), 1);
});

test('XHS restores input and still attempts HOME after an IME failure', async t => {
  const f = flowFixture(t, 'xhs', { failRestore: true });
  const result = await f.progress();
  assert.equal(result.code, 'ime-restore', result.diagnosis);
  assert.match(result.diagnosis, /输入法/);
  assert.equal(f.snap.scene, 'final');
  assert.equal(f.journal().originalIme.ime, 'com.example.ime/.Keyboard');
  assert.equal(f.submitCount(), 0);
});

test('X manual confirmation rejects prior matching post, wrong author and profile bio text', async t => {
  const f = flowFixture(t, 'x');
  assert.equal((await f.progress()).code, 'draft');
  const text = f.project.platforms.x.text;
  f.snap.scene = 'posted';
  f.snap.tree = () => xml('x', profile('test_handle', [row(snowflake(f.journal().readyAt - 20_000), text)], text));
  assert.equal((await f.progress({ verify: true })).code, 'verify');
  f.snap.tree = () => xml('x', profile('test_handle', [row(snowflake(Date.now()), text, 'other_handle')], text));
  assert.equal((await f.progress({ verify: true })).code, 'ui');
  assert.equal(f.submitCount(), 0);
});

test('X profile only reads first or pinned card and drawer checks scoped exact account', () => {
  const id = snowflake(Date.now());
  const parsed = readTree(xml('x', profile('test_handle', [row(id, 'first'), row(id, 'second')], 'second')), pkg.x);
  assert.deepEqual(xProfile(parsed, 'test_handle').map(p => p.text), ['first']);
  assert.equal(xDrawerIdentity(parsed, 'test_handle'), false);
  const foreign = readTree(xml('xhs', [...xhsProfile('9999999999', '当前账号'), { text: '合成账号 · 关联账号' }]), pkg.xhs);
  assert.equal(xhsIdentity(foreign, config.accounts.xhs), false);
});

test('domestic gate rejects contacts across all publishable fields and declared SRT without logging actual values', t => {
  const dir = directory(t);
  fs.writeFileSync(path.join(dir, '字幕.srt'), '1\n00:00:01,000 --> 00:00:03,000\n电话 １３８ ００１３ ８０００\n');
  const errors = domesticErrors({ subtitle: '字幕.srt', platforms: {
    xhs: { title: 'ＶＸ：somebody', topics: ['扫码'], coverText: 'bit.ly/abc' },
    bilibili: { title: '精准标题', desc: '看本站', tags: ['正常'], note: 'Discord', assetTextFiles: ['../outside.txt'] },
  } }, dir);
  assert.equal(errors.length, 7);
  assert.ok(errors.every(e => !/(somebody|bit\.ly|outside|８０００)/.test(e)));
  assert.deepEqual(domesticErrors({ platforms: { bilibili: { title: 'JavaScript 2.1.0', tags: ['AI'], desc: '技术交流' } } }, dir), []);
});

function hubFixture(t, platforms, schedule, custom = {}) {
  const dir = directory(t);
  const adb = path.join(dir, 'adb');
  const calls = path.join(dir, 'calls.jsonl');
  const configFile = path.join(dir, 'config.json');
  const dbFile = path.join(dir, 'hub.db');
  const sceneFile = path.join(dir, 'scene');
  fs.writeFileSync(configFile, JSON.stringify({ rootPath: dir, android: config, learnLinks: false, ...custom }));
  fs.writeFileSync(path.join(dir, 'publish.json'), JSON.stringify({ version: 1, id: 'ep1', name: '合成期', schedule, platforms }));
  fs.writeFileSync(adb, `#!${process.execPath}
const args = process.argv.slice(4);
const key = args.join(' ');
const fs = require('node:fs');
const dir = require('node:path').dirname(process.env.ANDROID_TEST_CALLS);
const sceneFile = require('node:path').join(dir, 'scene');
const scene = fs.existsSync(sceneFile) ? fs.readFileSync(sceneFile, 'utf8') : 'home';
fs.appendFileSync(process.env.ANDROID_TEST_CALLS, JSON.stringify(args) + '\\n');
const values = {
 'get-state': 'device',
 'shell dumpsys power': 'mWakefulness=Awake',
 'shell dumpsys window policy': 'KeyguardServiceDelegate:\\n   showing=false\\n   inputRestricted=false',
 'shell dumpsys window displays': 'mCurrentFocus=Window{a u0 com.xingin.xhs/.Home}',
 'shell wm size': 'Physical size: 1080x2400\\nOverride size: 540x1200',
 'shell settings get secure default_input_method': '${DEFAULT_IME}',
 'shell dumpsys activity activities': 'topResumedActivity=ActivityRecord{a u0 ' + (scene === 'home' ? 'com.android.launcher' : 'com.xingin.xhs') + '/.Home t1}',
 'shell cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.HOME': 'com.android.launcher/.Home',
};
if (args[0] === 'pull') fs.writeFileSync(args[2], Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from(scene)]));
else if (key === 'shell cat /sdcard/_maitian_ui.xml') console.log(fs.readFileSync(require('node:path').join(dir, scene + '.xml'), 'utf8'));
else if (args[1] === 'input' && args[2] === 'swipe') fs.writeFileSync(sceneFile, scene === 'editor' ? 'posted' : 'detail');
else if (key === 'shell input keyevent KEYCODE_HOME') fs.writeFileSync(sceneFile, 'home');
else if (Object.hasOwn(values, key)) console.log(values[key]);
else if (!['shell rm -f /sdcard/_shot.png', 'shell ls -a /sdcard', 'shell screencap -p /sdcard/_shot.png', 'shell uiautomator dump /sdcard/_maitian_ui.xml', 'shell rm -f /sdcard/_maitian_ui.xml'].includes(key)) process.exitCode = 77;
`, { mode: 0o755 });
  const run = (...args) => spawnSync(process.execPath, ['src/hub.mjs', ...args], {
    cwd: ROOT,
    env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, ANDROID_TEST_CALLS: calls, MAITIAN_DB: dbFile, MAITIAN_CONFIG: configFile },
    encoding: 'utf8', timeout: 10_000,
  });
  const db = fn => {
    const handle = new DatabaseSync(dbFile);
    try { return fn(handle); } finally { handle.close(); }
  };
  const show = (scene, spec) => {
    fs.writeFileSync(sceneFile, scene);
    fs.writeFileSync(path.join(dir, scene + '.xml'), xml('xhs', spec));
  };
  return { dir, run, db, show, configFile, readCalls: () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [] };
}

const xhsProject = { xhs: { title: '离线标题', body: '离线正文', mode: 'images', images: ['image.png'] } };
const readHandoff = r => {
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return JSON.parse(r.stdout.split('\n').find(line => line.startsWith('{')));
};

function readyXhsHub(t, custom = {}, schedule) {
  const f = hubFixture(t, xhsProject, schedule, custom);
  fs.writeFileSync(path.join(f.dir, 'image.png'), 'synthetic image');
  assert.equal(readHandoff(f.run('run', f.dir, '--only', 'xhs', '--draft')).code, 'review');
  f.db(db => {
    const key = 'android-journal:ep1:xhs';
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    const journal = { ...JSON.parse(row.value), stage: 'draft', readyAt: Date.now(), baseline: [], firstTouch: true };
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(JSON.stringify(journal), key);
  });
  f.show('editor', [
    xhsComposer(), field('title_input', '离线标题', 200, 300, false), field('content_input', '离线正文', 150, 350, false),
    button('发布笔记', 479, 105),
  ]);
  return f;
}

test('real hub XHS submission requires platform authorization on each step and persists public evidence', t => {
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  const f = readyXhsHub(t, { manual: example.manual, auto: ['xhs'] });
  const submit = (...args) => f.run('submit', 'ep1', 'xhs', ...args);
  const callCount = f.readCalls().length;
  for (const flags of [[], ['--authorize-x'], ['--authorize-xhs', '--authorize-x'], ['--authorize-xhs', '--draft'], ['--authorize-xhs', '--manual']]) {
    assert.equal(submit(...flags).status, 1);
  }
  assert.equal(f.readCalls().length, callCount);
  const first = readHandoff(submit('--authorize-xhs'));
  assert.equal(first.code, 'review', first.diagnosis);
  assert.equal(readHandoff(f.run('android-step', 'ep1', 'xhs', '--review', first.review)).code, 'submit-held');
  assert.equal(submit('--review', first.review).status, 1);
  const projectFile = path.join(f.dir, 'publish.json');
  const originalProject = fs.readFileSync(projectFile, 'utf8');
  const dirty = JSON.parse(originalProject);
  dirty.platforms.xhs.tags = ['https://example.com'];
  fs.writeFileSync(projectFile, JSON.stringify(dirty));
  assert.match(submit('--authorize-xhs', '--review', first.review).stdout, /"code":"content-gate"/);
  fs.writeFileSync(projectFile, originalProject);
  const second = readHandoff(submit('--authorize-xhs'));
  assert.notEqual(second.review, first.review);
  const third = readHandoff(submit('--authorize-xhs', '--review', first.review));
  assert.equal(third.code, 'review');
  assert.equal(f.readCalls().filter(call => call.includes('swipe')).length, 0);
  assert.equal(readHandoff(submit('--authorize-xhs', '--review', third.review)).code, 'step');
  assert.equal(readHandoff(submit('--authorize-xhs', '--review', third.review)).code, 'submit-held');
  assert.equal(f.readCalls().filter(call => call.includes('swipe')).length, 1);
  assert.equal(f.db(db => db.prepare("SELECT state FROM tasks WHERE platform = 'xhs'").get().state), 'verification_pending');
  assert.equal(f.run('mark', 'ep1', 'xhs', 'published', '--url', noteUrl).status, 1);
  const settings = fs.readFileSync(f.configFile, 'utf8');
  fs.writeFileSync(f.configFile, JSON.stringify({ ...JSON.parse(settings), publishTransport: { xhs: 'chrome' } }));
  assert.equal(f.run('mark', 'ep1', 'xhs', 'published', '--url', noteUrl).status, 1);
  assert.equal(f.run('sync', 'ep1').status, 0);
  assert.equal(f.db(db => db.prepare("SELECT state FROM tasks WHERE platform = 'xhs'").get().state), 'verification_pending');
  fs.writeFileSync(f.configFile, settings);
  f.show('posted', [...xhsProfile().slice(0, -1), xhsCard()]);
  const publishedAt = new Date().toISOString();
  f.show('detail', [{ id: 'note_detail', children: noteFields({
    permalink: noteUrl, author_id: config.accounts.xhs.id, author_name: config.accounts.xhs.name,
    title: '离线标题', body: '离线正文', published_at: publishedAt, visibility: '公开',
  }) }]);
  f.show('posted', [...xhsProfile().slice(0, -1), xhsCard()]);
  const verify = (...args) => readHandoff(f.run('android-step', 'ep1', 'xhs', '--verify', ...args));
  assert.equal(verify('--review', verify().review).code, 'step');
  assert.equal(verify('--review', verify().review).code, 'published');
  const publishedBjt = new Date(Date.parse(publishedAt) + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  assert.deepEqual({ ...f.db(db => db.prepare("SELECT state, url, published_at FROM tasks WHERE platform = 'xhs'").get()) },
    { state: 'published', url: noteUrl, published_at: publishedAt });
  assert.equal(JSON.parse(fs.readFileSync(projectFile, 'utf8')).platforms.xhs.published_at, publishedBjt);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, '发布记录.json'), 'utf8')).platforms.xhs.publishedAt, publishedAt);
});

test('real hub XHS honors configured manual, future scheduling, Chrome and content gate without tapping', t => {
  const manual = readyXhsHub(t, { manual: ['xhs'] });
  const manualCalls = manual.readCalls().length;
  const explicit = f => f.run('submit', 'ep1', 'xhs', '--authorize-xhs');
  const held = explicit(manual);
  assert.equal(held.status, 1);
  assert.match(held.stderr, /manual/);
  assert.equal(manual.readCalls().length, manualCalls);

  const pending = readyXhsHub(t, {}, new Date(Date.now() + 3600_000).toISOString());
  assert.equal(readHandoff(explicit(pending)).code, 'schedule');
  const projectFile = path.join(pending.dir, 'publish.json');
  const project = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
  project.platforms.xhs.body = '加微信';
  fs.writeFileSync(projectFile, JSON.stringify(project));
  assert.match(explicit(pending).stdout, /"code":"content-gate"/);
  const settings = JSON.parse(fs.readFileSync(pending.configFile, 'utf8'));
  fs.writeFileSync(pending.configFile, JSON.stringify({ ...settings, publishTransport: { xhs: 'chrome' } }));
  assert.equal(explicit(pending).status, 1);
  assert.equal(pending.readCalls().filter(call => call.includes('swipe')).length, 0);
});

test('real hub plans without device activity, routes Android-only without Chrome, snapshots and holds force replays', t => {
  const schedule = new Date(Date.now() + 3600_000).toISOString();
  const f = hubFixture(t, { x: { text: '排期测试' } }, schedule);
  let r = f.run('plan', f.dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.readCalls().length, 0);
  assert.equal(f.db(db => db.prepare('SELECT state FROM tasks').get().state), 'planned');
  r = f.run('run', f.dir, '--only', 'x');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('"code":"review"'), r.stdout);
  assert.ok(f.readCalls().some(c => c.includes('screencap')));
  assert.ok(f.readCalls().every(c => !c.includes('start') && !c.includes('input')));
  assert.equal(f.db(db => JSON.parse(db.prepare('SELECT project FROM snapshots').get().project).schedule), schedule);
  assert.equal(f.db(db => db.prepare('SELECT state FROM tasks').get().state), 'awaiting_user');
  const calls = f.readCalls().length;
  assert.equal(f.run('run', f.dir, '--force').status, 0);
  assert.equal(f.readCalls().length, calls);
  assert.equal(f.run('submit', 'ep1', 'x').status, 1);
  assert.equal(f.run('mark', 'ep1', 'x', 'published', '--url', 'https://x.com/example/status/123').status, 1);
  assert.equal(f.readCalls().length, calls);
});

test('ordinary hub and a legacy eligible plan both reject domestic material before Android or Chrome', t => {
  const f = hubFixture(t, { bilibili: { title: '标题', note: '加微信' }, xhs: { title: '标题', body: '正文', tags: ['tinyurl.com/x'] } }, '2020-05-01T12:00:00+08:00');
  const dir = f.dir;
  for (const id of ['bilibili', 'xhs']) {
    const r = f.run('run', dir, '--only', id, '--force', '--now');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /"code":"content-gate"/);
  }
  assert.equal(f.run('plan', dir).status, 1);
  f.db(db => {
    db.prepare('INSERT INTO episodes(id,name,dir,schedule,created_at) VALUES (?,?,?,?,?)').run('ep1', '旧计划', dir, '2020-05-01T12:00:00+08:00', new Date().toISOString());
    db.prepare("INSERT INTO tasks(episode_id,platform,state) VALUES ('ep1','xhs','planned')").run();
  });
  assert.equal(f.run('run', dir, '--only', 'xhs').status, 1);
  assert.deepEqual(f.readCalls(), []);
  assert.equal(f.db(db => db.prepare('SELECT state FROM tasks').get().state), 'planned');
});

test('X automatic approval cannot override a future project schedule', async t => {
  const f = flowFixture(t, 'x');
  f.project.schedule = new Date(Date.now() + 3600_000).toISOString();
  assert.equal((await f.progress()).code, 'draft');
  assert.equal((await f.step({ submit: true })).code, 'schedule');
  assert.equal(f.submitCount(), 0);
});

test('X manual confirmation requires visual approval of a genuinely new owned post', async t => {
  const f = flowFixture(t, 'x');
  assert.equal((await f.progress()).code, 'draft');
  assert.equal((await f.step({ verify: true })).code, 'editor');
  assert.equal(f.journal().stage, 'draft');
  const id = snowflake(Date.now());
  f.snap.scene = 'posted';
  f.snap.tree = () => xml('x', profile('test_handle', [row(id, f.project.platforms.x.text)]));
  const ready = await f.step({ verify: true });
  assert.equal(ready.code, 'review');
  assert.equal(f.journal().post, undefined);
  const published = await f.step({ verify: true, review: ready.review });
  assert.equal(published.code, 'published');
  assert.equal(published.post.id, id);
  assert.equal(f.submitCount(), 0);
});

test('make-publish extracts image lists and blocks inline domestic asset copy', t => {
  const dir = directory(t);
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  fs.writeFileSync(path.join(dir, 'one.png'), 'fixture');
  fs.writeFileSync(path.join(dir, 'two.png'), 'fixture');
  const source = path.join(dir, '发布素材.md');
  const run = notes => {
    fs.writeFileSync(source, `# 工程\n\n## 小红书\n**标题：**\n标题\n**正文：**\n正文\n#话题\n**配图文件：**\none.png\ntwo.png\n${notes}`);
    return spawnSync(process.execPath, ['src/make-publish.mjs', source, dir], { cwd: ROOT, env: { ...process.env, MAITIAN_CONFIG: path.join(dir, 'config.json') }, encoding: 'utf8' });
  };
  const ok = run('**配图文案：**\n纯净配图');
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const project = JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8'));
  assert.deepEqual(project.platforms.xhs.images, ['one.png', 'two.png']);
  assert.equal(project.platforms.xhs.mode, 'images');
  const bad = run('**配图文案：**\n加微信');
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /xhs imageText/);
});

test('X owned post lacking explicit public evidence stays pending after one gesture', async t => {
  const f = flowFixture(t, 'x', { publicX: false });
  assert.equal((await f.progress()).code, 'draft');
  assert.equal((await f.progress({ submit: true })).code, 'submit-held');
  const id = snowflake(Date.now());
  f.snap.tree = () => xml('x', profile('test_handle', [row(id, f.project.platforms.x.text, 'test_handle', false, false)]));
  const result = await f.progress({ verify: true });
  assert.equal(result.code, 'verification_pending');
  assert.equal(f.submitCount(), 1);
});

for (const platform of ['x', 'xhs']) test(`${platform} blank-start draft clears its own fields and files and returns HOME`, async t => {
  const f = flowFixture(t, platform);
  assert.equal((await f.progress()).code, 'draft');
  const unrelated = '/sdcard/DCIM/MaitianMuse/keep.png';
  f.mock.files.add(unrelated);
  const result = await f.progress({ discard: true });
  assert.equal(result.code, 'discarded', result.diagnosis);
  if (platform === 'xhs') assert.equal(f.snap.title, '');
  assert.equal(f.snap.body, '');
  assert.equal(f.snap.scene, 'final');
  assert.equal(f.mock.currentIme(), DEFAULT_IME);
  assert.deepEqual([...f.mock.files], [unrelated]);
  assert.equal(f.mock.calls.filter(c => c.includes('ADB_CLEAR_TEXT')).length, platform === 'x' ? 1 : 2);
  assert.equal(f.submitCount(), 0);
});

test('existing draft and missing IME connection stop before writing', async t => {
  const existing = flowFixture(t, 'x', { oldDraft: true });
  assert.match((await existing.progress()).code, /^(touch|editor)$/);
  assert.equal(existing.snap.body, '原有内容');
  const disconnected = flowFixture(t, 'x', { brokenIme: true });
  assert.equal((await disconnected.progress()).code, 'ime-connection');
  assert.equal(disconnected.mock.calls.some(c => c.includes('ADB_INPUT_B64')), false);
  assert.equal(disconnected.mock.currentIme(), DEFAULT_IME);
});

test('XHS album navigation proceeds without a known default IME', async t => {
  const f = flowFixture(t, 'xhs');
  for (let i = 0; i < 8 && f.journal()?.stage !== 'album'; i++) {
    const review = await f.step();
    assert.equal(review.code, 'review', review.diagnosis);
    assert.equal((await f.step({ review: review.review })).code, 'step');
  }
  assert.equal(f.journal()?.stage, 'album');
  f.snap.imeOverride = 'null';
  const review = await f.step();
  assert.equal(review.code, 'review', review.diagnosis);
  const next = await f.step({ review: review.review });
  assert.equal(next.stage, 'picker', next.diagnosis);
  assert.equal(f.mock.calls.some(c => c[1] === 'ime'), false);
});

test('X own profile opens a new editor for a draft even if timeline omits permalinks', async t => {
  const f = flowFixture(t, 'x');
  const tree = f.snap.tree;
  f.snap.tree = () => f.snap.scene === 'profile'
    ? xml('x', profile('test_handle', [{ id: 'tweet', children: [{ id: 'tweet_text', text: '既有作品' }] }]))
    : tree();
  const result = await f.progress();
  assert.equal(result.code, 'draft', result.diagnosis);
  assert.equal(f.journal().baseline, undefined);
  assert.equal((await f.step({ submit: true })).code, 'submit-held');
});

test('X native own profile anchors the handle to the edit action and scopes the new composer', async t => {
  const f = flowFixture(t, 'x');
  const tree = f.snap.tree;
  f.snap.tree = () => f.snap.scene === 'profile' ? xml('x', [
    { id: 'UserProfileScreen', children: [
      { children: [{ text: '@test_handle' }, button('编辑个人资料', 50, 60)] },
      button('发帖', 477, 1043),
      { id: 'timeline_post', children: [{ text: '@unrelated' }] },
    ] },
  ]) : tree();
  assert.equal((await f.progress()).code, 'draft');
  assert.equal(f.submitCount(), 0);
});

test('X discard remains in the empty editor if the final action still looks active', async t => {
  const f = flowFixture(t, 'x');
  assert.equal((await f.progress()).code, 'draft');
  f.snap.forceSend = true;
  const result = await f.progress({ discard: true });
  assert.equal(result.code, 'editor');
  assert.match(result.diagnosis, /已禁用/);
  assert.equal(f.snap.scene, 'editor');
  assert.equal(f.submitCount(), 0);
});
