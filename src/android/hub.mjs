import { createHash } from 'node:crypto';
import { config } from '../feishu.mjs';
import { getMeta, setMeta, setTask, log, getTask } from '../db.mjs';
import { holdPublishLock } from '../publish-lock.mjs';
import { assertDomestic } from '../publish-content.mjs';
import { phone, endpoint, PhoneError } from './adb.mjs';
import { advanceAndroid } from './flow.mjs';
import { handoff } from './materials.mjs';

const journalKey = (episode, id) => `android-journal:${episode}:${id}`;
export const androidJournal = (episode, id) => JSON.parse(getMeta(journalKey(episode, id)) || 'null');

export async function androidStep(ep, project, id, options = {}) {
  const key = journalKey(ep.id, id);
  let result, deviceLock;
  try {
    assertDomestic(project, ep.dir, [id]);
    const android = config.android || {};
    const deviceKey = createHash('sha256').update(endpoint(android)).digest('hex');
    deviceLock = holdPublishLock(`android-device:${deviceKey}`);
    result = await advanceAndroid({
      device: phone(android), config: android, dir: ep.dir, project, id, journal: androidJournal(ep.id, id),
      save: journal => { deviceLock.touch(); setMeta(key, JSON.stringify(journal)); },
      ...options,
    });
  } catch (error) {
    const diagnosis = error instanceof PhoneError ? error.message : error.code === 'PUBLISH_LOCKED'
      ? '该设备正在执行另一条 Android 命令' : '工程校验、数据库或设备锁未通过';
    result = handoff(ep.dir, project, id, error instanceof PhoneError ? error.code : 'android-held', diagnosis);
  } finally { deviceLock?.release(); }
  const previous = getTask(ep.id, id);
  if (id === 'xhs' && !result.post && androidJournal(ep.id, id)?.sent) {
    result.diagnosis = `等待本人主页核验，禁止再次点击发布。${result.diagnosis}`;
  }
  if (result.post) setTask(ep.id, id, 'published', result.diagnosis, { url: result.post.url, publishedAt: result.post.publishedAt, publishedTitle: result.post.title });
  else if (previous?.state !== 'published') setTask(ep.id, id, 'awaiting_user', result.diagnosis);
  log(ep.id, id, 'android-step', JSON.stringify({ code: result.code, stage: result.stage, diagnosis: result.diagnosis, screenshot: result.screenshots.at(-1), url: result.post?.url }));
  return result;
}
