import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-deterministic-'));
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
fs.writeFileSync(process.env.MAITIAN_CONFIG, '{}');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

test('Android approval changes when media bytes change at the same path', async () => {
  const { advanceAndroid } = await import('../src/android/flow.mjs');
  const project = { id: 'test', platforms: { x: { text: '校验', images: ['test.png'] } } };
  const config = { accounts: { x: '@tester' } };
  fs.writeFileSync(path.join(dir, 'test.png'), 'first');
  let journal;
  const device = {
    displayState: async () => ({ ime: 'original' }),
    assertUnlocked: async () => {},
    foreground: async () => 'launcher',
    launcher: async () => 'launcher',
    capture: async file => fs.writeFileSync(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  };
  const step = () => advanceAndroid({ device, config, dir, project, id: 'x', journal, save: data => { journal = structuredClone(data); } });
  assert.equal((await step()).code, 'review');
  fs.writeFileSync(path.join(dir, 'test.png'), 'second');
  assert.equal((await step()).code, 'snapshot');
});

test('day-one review excludes samples that predate actual publication', async () => {
  const { db, upsertEpisode, setTask, getEpisode } = await import('../src/db.mjs');
  const { review } = await import('../src/review.mjs');
  const id = 'review';
  await import('../src/followers.mjs');
  upsertEpisode({ id, name: 'review', dir, schedule: '2026-01-01T00:00:00Z' });
  setTask(id, 'x', 'published', '', { url: 'https://x.com/tester/status/1', publishedAt: '2026-01-04T00:00:00Z', publicEvidence: 'post' });
  const insert = db.prepare('INSERT INTO samples (ts, episode_id, platform, views) VALUES (?, ?, ?, ?)');
  insert.run('2026-01-01T01:00', id, 'x', 5);
  insert.run('2026-01-04T12:00', id, 'x', 20);
  insert.run('2026-01-05T12:00', id, 'x', 50);
  assert.equal(review(getEpisode(id), 1).cur.views, 20);
});

test('intent survives other episode IDs, driver changes, lost ACK and later public resolution', async () => {
  const { publicationManifest } = await import('../src/publish-manifest.mjs');
  const { assertPublicationAvailable, observePublication, publicationAttempt, recordPublicationIntent } = await import('../src/publish-ledger.mjs');
  const make = (id, text = '合成') => publicationManifest(dir, { id, platforms: { x: { text } } }, 'x', 'worker');
  const first = make('first');
  recordPublicationIntent('first', first, 'adb', 'verification_pending');
  assert.throws(() => recordPublicationIntent('first', first, 'chrome', 'verification_pending'), { code: 'submit-held' });
  assert.throws(() => recordPublicationIntent('second', make('second'), 'chrome', 'verification_pending'), { code: 'submit-held' });
  assert.throws(() => assertPublicationAvailable('other', make('other', 'different')), { code: 'submit-held' });
  observePublication('first', 'x', 'reviewing', { id: 'first-post' });
  const publicProof = { url: 'https://x.com/worker/status/1', time: '2026-01-01T01:00:00Z', publicEvidence: 'fixture' };
  observePublication('first', 'x', 'published', { id: 'first-post' });
  assert.equal(publicationAttempt('first', 'x').state, 'reviewing');
  observePublication('first', 'x', 'published', { id: 'wrong-post', ...publicProof });
  assert.equal(publicationAttempt('first', 'x').state, 'reviewing');
  observePublication('first', 'x', 'published', { id: 'first-post', ...publicProof });
  assert.throws(() => assertPublicationAvailable('second', make('second')), { code: 'submit-held' });
  assert.doesNotThrow(() => assertPublicationAvailable('other', make('other', 'different')));
});

test('manual handoff, transcode, pending verification and public receipt remain distinct', async () => {
  const { publicationPhase } = await import('../src/publication-receipt.mjs');
  const url = 'https://www.bilibili.com/video/BV1234567890';
  const phase = (status, publicEvidence) => publicationPhase('bilibili', { status, url, publicEvidence });
  assert.equal(phase('审核中'), 'reviewing');
  assert.equal(phase('转码中'), 'processing');
  assert.equal(phase('定时'), 'scheduled');
  assert.equal(phase('审核不通过'), 'rejected');
  assert.equal(phase('仅自己可见'), null);
  assert.equal(phase('已发布'), 'verification_pending');
  assert.equal(phase('已发布', 'visitor'), 'published');
});

test('Bilibili draft binds owner UID and exact rendered fields, media and state', async () => {
  const { bilibiliPrimary, checkBilibiliDraft } = await import('../src/bilibili-draft.mjs');
  assert.throws(() => bilibiliPrimary({ bilibiliAccounts: [{ id: 'other', uid: '40' }] }), /主 UID/);
  assert.equal(bilibiliPrimary({ bilibiliAccounts: [{ id: 'default', uid: '42' }] }).uid, '42');
  const publication = { manifest: { account: '42', fields: { title: '标题', desc: '简介\n第二行', tags: ['一', '二'] }, visibility: 'public',
    media: [{ role: 'video', ref: 'test.mp4' }, { role: 'cover', ref: 'cover.jpg' }], schedule: null } };
  const rendered = { uid: '42', title: '标题', desc: '简介\n第二行', tags: ['一', '二'], category: '人工智能',
    uploads: ['test.mp4\n上传完成'], cover: 'preview', scheduled: false, visibility: '公开' };
  assert.doesNotThrow(() => checkBilibiliDraft(publication, rendered));
  for (const diff of [{ uid: '9' }, { uploads: ['old.mp4'] }, { uploads: [] }, { uploadInProgress: true }, { visibility: null },
    { desc: '简介' }, { tags: ['二', '一'] }, { cover: null }, { dialog: true }, { scheduled: true }]) {
    assert.throws(() => checkBilibiliDraft(publication, { ...rendered, ...diff }));
  }
});

test('round-specific sampling pairs each platform independently and leaves legacy tasks unverified', async () => {
  const { db, upsertEpisode, setTask, getEpisode } = await import('../src/db.mjs');
  const { review } = await import('../src/review.mjs');
  const sample = db.prepare('INSERT INTO samples(ts, episode_id, platform, views) VALUES (?, ?, ?, ?)');
  for (const [id, episode] of [['old', 8], ['new', 9]]) upsertEpisode({ id, episode, name: id, dir });
  const published = (id, p, publishedAt, publicEvidence = 'detail') => setTask(id, p, 'published', '', { url: 'https://example.test/post', publishedAt, publicEvidence });
  published('old', 'xhs', '2026-02-04T09:00:00+08:00');
  sample.run('2026-02-04T13:00', 'old', 'xhs', 4);
  published('new', 'xhs', '2026-02-04T20:00:00+08:00');
  sample.run('2026-02-05T00:00', 'new', 'xhs', 7);
  published('new', 'bilibili', '2026-02-05T01:00:00Z');
  sample.run('2026-02-04T21:00', 'new', 'bilibili', 50);
  published('new', 'x', '2026-02-03T01:00:00Z', null);
  const early = review(getEpisode('new'), 1, Date.parse('2026-02-05T13:00:00Z'));
  assert.equal(early.cur.views, 7);
  assert.equal(early.cur.rows[0].m.ageHours, 12);
  assert.equal(early.prev.views, 4);
  assert.deepEqual(early.cur.pending.map(r => r.state), ['not-due', 'missing-publication']);
  const later = review(getEpisode('new'), 1, Date.parse('2026-02-06T13:00:00Z'));
  assert.deepEqual(later.cur.pending.map(r => r.state), ['missing-sample', 'missing-publication']);
});

test('two Node processes contend for one publication account and exactly one persists intent', async () => {
  const { spawn } = await import('node:child_process');
  const ledger = new URL('../src/publish-ledger.mjs', import.meta.url).href;
  const manifest = new URL('../src/publish-manifest.mjs', import.meta.url).href;
  const attempt = id => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { recordPublicationIntent } from ${JSON.stringify(ledger)};
      import { publicationManifest } from ${JSON.stringify(manifest)};
      const project = { id: process.argv[1], platforms: { xhs: { title: '唯一草稿' } } };
      try {
        const publication = publicationManifest(process.argv[2], project, 'xhs', '9911');
        recordPublicationIntent(project.id, publication, 'adb', 'verification_pending');
        console.log('recorded');
      } catch (error) {
        if (error.code !== 'submit-held') throw error;
        console.log('held');
      }
    `, id, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve(out.trim()) : reject(new Error(err)));
  });
  assert.deepEqual((await Promise.all([attempt('race-a'), attempt('race-b')])).sort(), ['held', 'recorded']);
});
