import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const MANAGED = ['xhs', 'x', 'bilibili'];
export const digest = value => createHash('sha256').update(value).digest('hex');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function fileHash(root, ref) {
  if (typeof ref !== 'string' || !ref || path.isAbsolute(ref)) throw new Error('素材须使用工程内相对路径');
  const real = fs.realpathSync(path.resolve(root, ref));
  if (!real.startsWith(root + path.sep)) throw new Error('素材路径越出工程目录');
  const fd = fs.openSync(real, 'r');
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || !before.size) throw new Error('素材须是非空常规文件');
    const buf = Buffer.allocUnsafe(1024 * 1024), hash = createHash('sha256');
    for (let n; (n = fs.readSync(fd, buf)) > 0;) hash.update(buf.subarray(0, n));
    const after = fs.fstatSync(fd, { bigint: true });
    if (before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size) throw new Error('素材在读取期间变更');
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

export function publicationManifest(dir, project, platform, account, binding = {}) {
  const {
    published_at, published_title, skip, covers, images, video, visibility = 'public',
    files, assetTextFiles, ...fields
  } = project.platforms[platform];
  const coverRefs = platform === 'x' ? [] : covers?.length ? covers : platform === 'xhs' ? Object.keys(project.covers || {}) : [];
  const inputs = [
    ...coverRefs.map(ref => ['cover', project.covers?.[ref] || ref]),
    ...(images || []).map(ref => ['image', ref]),
    ...([...(fields.mode === 'images' ? [] : [video || project.video]), ...(files || [])].filter(Boolean).map(ref => ['video', ref])),
  ];
  const supporting = [project.subtitle, ...[project.assetTextFiles, assetTextFiles].flat().filter(Boolean)].filter(Boolean);
  const root = fs.realpathSync(dir);
  const media = inputs.map(([role, ref]) => ({ role, ref, sha256: fileHash(root, ref) }));
  const content = { platform, account, fields, media: media.map(({ role, sha256 }) => ({ role, sha256 })) };
  const manifest = canonical({
    version: 1, id: project.id, episode: project.episode, platform, account, binding,
    visibility, schedule: project.schedule ?? null, fields, media,
    supporting: supporting.map(ref => ({ ref, sha256: fileHash(root, ref) })),
    materialText: Object.fromEntries(['coverText', 'imageText', 'materialText', 'assetText', 'subtitleText']
      .filter(key => project[key] !== undefined).map(key => [key, project[key]])),
  });
  return {
    manifest, hash: digest(JSON.stringify(manifest)),
    contentHash: digest(JSON.stringify(canonical(content))),
  };
}
