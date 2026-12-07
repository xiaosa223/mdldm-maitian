import { db } from './db.mjs';

export class PublicationHeld extends Error {
  code = 'submit-held';
}

export const publicationAttempt = (episode, platform) =>
  db.prepare('SELECT * FROM publication_attempts WHERE episode_id = ? AND platform = ?').get(episode, platform);

export function assertPublicationAvailable(episode, publication) {
  const { platform, account, id } = publication.manifest;
  if (id !== episode) throw new PublicationHeld('期 ID 与发布清单不一致');
  const existing = db.prepare(`SELECT state FROM publication_attempts
    WHERE platform = ? AND (episode_id = ? OR (account = ? AND (content_hash = ? OR state <> 'published'))) LIMIT 1`)
    .get(platform, episode, account, publication.contentHash);
  if (existing) throw new PublicationHeld('已有同稿或未核验的发布意图，只能核验');
  // 历史标记缺少可信账号，只能按平台保守占用，直到核验。
  const legacy = db.prepare(`SELECT 1 FROM meta
    WHERE substr(key, 1, 16) = 'android-journal:' AND substr(key, -length(?)-1) = ':' || ?
    AND CASE WHEN json_valid(value) THEN json_extract(value, '$.sent') = 1 ELSE value <> '' END
    AND NOT EXISTS (SELECT 1 FROM publication_attempts a WHERE a.platform = ? AND key = 'android-journal:' || a.episode_id || ':' || a.platform)
    AND (key = 'android-journal:' || ? || ':' || ? OR CASE WHEN json_valid(value) THEN json_extract(value, '$.post.publishedAt') IS NULL ELSE 1 END) LIMIT 1`)
    .get(platform, platform, platform, episode, platform);
  if (legacy) throw new PublicationHeld('旧版 Android 提交标记待核验');
  const task = db.prepare('SELECT state FROM tasks WHERE episode_id = ? AND platform = ?').get(episode, platform);
  if (['published', 'scheduled', 'reviewing', 'processing', 'verification_pending', 'handed_off', 'rejected'].includes(task?.state)) {
    throw new PublicationHeld('已有平台记录，只能核验');
  }
}

export function recordPublicationIntent(episode, publication, driver, state) {
  db.exec('BEGIN IMMEDIATE');
  try {
    assertPublicationAvailable(episode, publication);
    const { platform, account } = publication.manifest;
    const at = new Date().toISOString();
    db.prepare(`INSERT INTO publication_attempts
      (episode_id, platform, account, manifest_hash, content_hash, manifest, driver, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(episode, platform, account, publication.hash, publication.contentHash, JSON.stringify(publication.manifest), driver, state, at);
    db.exec('COMMIT');
    return at;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function observePublication(episode, platform, state, proof) {
  if (state === 'published' && (!proof.id || !proof.url || !(proof.publicEvidence || proof.evidence) ||
      !Number.isFinite(Date.parse(proof.publishedAt || proof.time)))) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = publicationAttempt(episode, platform);
    if (previous && previous.state !== 'published' && (!previous.platform_id || !proof.id || previous.platform_id === proof.id) &&
        (previous.state !== state || (proof.id && previous.platform_id !== proof.id))) {
      db.prepare('UPDATE publication_attempts SET state = ?, platform_id = COALESCE(?, platform_id) WHERE episode_id = ? AND platform = ?')
        .run(state, proof.id ?? null, episode, platform);
      db.prepare('INSERT INTO publication_observations VALUES (?, ?, ?, ?, ?)')
        .run(episode, platform, new Date().toISOString(), state, JSON.stringify(proof));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
