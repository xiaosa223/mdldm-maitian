import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CFG, config } from '../feishu.mjs';
import { getMeta, setMeta, setTask, log, getTask } from '../db.mjs';
import { holdPublishLock } from '../publish-lock.mjs';
import { assertDomestic } from '../publish-content.mjs';
import { endpoint, phone, PhoneError } from './adb.mjs';
import { publicationManifest } from '../publish-manifest.mjs';
import { assertPublicationAvailable, observePublication, publicationAttempt, recordPublicationIntent } from '../publish-ledger.mjs';
import { advanceAndroid, androidAccount } from './flow.mjs';
import { handoff } from './materials.mjs';

const journalKey = (episode, id) => `android-journal:${episode}:${id}`;
export const androidJournal = (episode, id) => JSON.parse(getMeta(journalKey(episode, id)) || 'null');

export async function androidStep(ep, project, id, options = {}) {
  const key = journalKey(ep.id, id);
  let result, deviceLock;
  try {
    assertDomestic(project, ep.dir, [id]);
    const android = config.android || {};
    const account = androidAccount(android, id);
    const publication = publicationManifest(ep.dir, project, id, id === 'xhs' ? account.id : account.toLowerCase(), android);
    if (!options.verify) assertPublicationAvailable(ep.id, publication);
    const deviceKey = createHash('sha256').update(endpoint(android)).digest('hex');
    deviceLock = holdPublishLock(`android-device:${deviceKey}`);
    result = await advanceAndroid({
      device: phone(android), config: android, dir: ep.dir, project, id, journal: androidJournal(ep.id, id),
      save: journal => { deviceLock.touch(); setMeta(key, JSON.stringify(journal)); },
      ...options,
      onIntent: draft => {
        const liveConfig = JSON.parse(fs.readFileSync(CFG, 'utf8'));
        const liveProject = JSON.parse(fs.readFileSync(path.join(ep.dir, 'publish.json'), 'utf8'));
        const liveAndroid = liveConfig.android || {};
        const liveAccount = androidAccount(liveAndroid, id);
        assertDomestic(liveProject, ep.dir, [id]);
        const current = publicationManifest(ep.dir, liveProject, id, id === 'xhs' ? liveAccount.id : liveAccount.toLowerCase(), liveAndroid);
        if (current.hash !== draft.hash || liveConfig.disabled?.includes(id) || liveProject.platforms[id].skip ||
            liveConfig.publishTransport?.[id] === 'chrome' || id === 'xhs' && liveConfig.manual?.includes(id)) {
          throw new PhoneError('snapshot', '动作前工程、账号或授权配置已变化，需重新取证');
        }
        deviceLock.touch();
        recordPublicationIntent(ep.id, draft, 'adb', 'verification_pending');
      },
    });
  } catch (error) {
    const diagnosis = error instanceof PhoneError || error.code === 'submit-held' ? error.message : error.code === 'PUBLISH_LOCKED'
      ? '该设备正在执行另一条 Android 命令' : '工程校验、数据库或设备锁未通过';
    result = handoff(ep.dir, project, id, error instanceof PhoneError || error.code === 'submit-held' ? error.code : 'android-held', diagnosis);
  }
  try {
    const previous = getTask(ep.id, id);
    const intent = publicationAttempt(ep.id, id);
    if (!result.post && (intent || androidJournal(ep.id, id)?.sent)) {
      result.diagnosis = `等待本人主页核验，禁止再次点击发布。${result.diagnosis}`;
    }
    if (result.post) {
      const evidence = result.post.publicEvidence || (id === 'xhs' ? result.post.evidence : null);
      if (evidence && result.post.publishedAt) {
        observePublication(ep.id, id, 'published', { id: result.post.id, url: result.post.url, publishedAt: result.post.publishedAt, evidence });
        setTask(ep.id, id, 'published', result.diagnosis, {
          url: result.post.url, publishedAt: result.post.publishedAt, publishedTitle: result.post.title, publicEvidence: evidence,
        });
      } else setTask(ep.id, id, 'verification_pending', '已核对本人主页帖子，待补公开可见证据', { url: result.post.url });
    } else if (previous?.state !== 'published') {
      const state = result.code === 'discarded' ? 'stopped' : intent?.state || previous?.state;
      const keep = ['scheduled', 'reviewing', 'processing', 'verification_pending', 'handed_off', 'stopped'].includes(state);
      setTask(ep.id, id, keep ? state : 'awaiting_user', result.diagnosis);
    }
    log(ep.id, id, 'android-step', JSON.stringify({ code: result.code, stage: result.stage, diagnosis: result.diagnosis, screenshot: result.screenshots.at(-1), url: result.post?.url }));
    return result;
  } finally { deviceLock?.release(); }
}
