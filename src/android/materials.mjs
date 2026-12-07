import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { MEDIA_DIR, PhoneError } from './adb.mjs';

const TYPES = /\.(png|jpg|jpeg|webp|mp4)$/i;

export function handoff(dir, project, id, code, diagnosis, screenshots = []) {
  const p = project.platforms[id];
  const absolute = ref => typeof ref === 'string' && ref ? path.resolve(dir, ref) : null;
  const refs = Array.isArray(p.covers) && p.covers.length ? p.covers : Object.values(project.covers || {});
  const covers = refs.map(ref => absolute(project.covers?.[ref] || ref)).filter(Boolean);
  const images = (Array.isArray(p.images) ? p.images : []).map(absolute).filter(Boolean);
  const video = p.mode === 'images' ? null : absolute(p.video || project.video);
  const title = typeof p.title === 'string' ? p.title : '';
  const body = id === 'x' ? p.text ?? '' : p.body ?? p.desc ?? '';
  const topics = Array.isArray(p.topics) ? p.topics : Array.isArray(p.tags) ? p.tags : [];
  const editorBody = id === 'xhs' && topics.length ? `${body}\n${topics.map(topic => `#${String(topic).replace(/^#/, '')}`).join(' ')}` : body;
  return { platform: id, code, diagnosis, covers, images, video, title, body, topics, editorBody, visibility: p.visibility ?? 'public', screenshots };
}

export function mediaPlan(dir, packet) {
  const root = fs.realpathSync(dir);
  const list = [];
  for (const [refs, role] of [[packet.covers, 'cover'], [packet.images, 'image'], [[packet.video].filter(Boolean), 'video']]) {
    for (const ref of refs) {
      if (list.some(media => media.local === ref)) continue;
      let real;
      try { real = fs.realpathSync(ref); } catch { throw new PhoneError('media', '素材文件不存在'); }
      const ext = ref.match(TYPES)?.[1].toLowerCase();
      if (!ext || (role === 'video') !== (ext === 'mp4') || !real.startsWith(root + path.sep) || !fs.statSync(real).isFile() || fs.statSync(real).size === 0 || list.length >= 30) {
        throw new PhoneError('media', '素材必须是工程内非空的 PNG/JPEG/WebP/MP4 文件，每次最多 30 个');
      }
      list.push({ local: ref, role, ext });
    }
  }
  const token = randomBytes(8).toString('hex');
  return list.map((media, i) => {
    const name = `mm_${token}_${String(i).padStart(2, '0')}.${media.ext}`;
    return { ...media, name, remote: `${MEDIA_DIR}/${name}` };
  });
}
