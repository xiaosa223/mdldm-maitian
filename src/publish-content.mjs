import fs from 'node:fs';
import path from 'node:path';

const DOMESTIC = ['bilibili', 'xhs'];
const OPERATIONAL = new Set(['skip', 'mode', 'published_at', 'published_title']);
const REFERENCES = new Set(['covers', 'images', 'video', 'assetTextFiles']);
const URL = /(?:[a-z][a-z\d+.-]{1,15}:\/\/|www\.|(?<![\w.])(?:[\p{L}\d-]+\.)+(?:com|cn|net|org|io|me|co|cc|tv|app|dev|ai|link|xyz|top|ink|site|online|vip|ly|gl|im|gg|one|run|info|biz|shop|pub|tech|cloud|to|us|uk|ɡɢ|中国|公司|网络)(?![\p{L}\d-])|\b(?:\d{1,3}\.){3}\d{1,3}\b)/iu;
const CONTACT = /(?:微信|薇信|微[\s.·*_-]*信|(?<![a-z])(?:v[\s.·*_-]*x|w[\s.·*_-]*x)(?![a-z])|wechat|weixin|we[\s.·*_-]*chat|二维码|二[\s.·*_-]*维[\s.·*_-]*码|扫码|扫[\s.·*_-]*码|扫一扫|长按识别|私信(?:我|领取|联系|获取|发你)|评论区(?:领|取|见链接)|加(?:我|群|好友)|联系(?:方式|我|电话)|手机号|电话号码|电报|whatsapp|telegram|discord|line\s*id|邮箱|e[ -]?mail|QQ(?=\s*[:：号群：\d])|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:^|[^\d])(?:\+?86[ -]?)?1[3-9](?:[ .()*_-]*\d){9}(?!\d)|(?:^|[^\d])\+\d(?:[ .()-]*\d){7,14}(?!\d)|(?:^|[^\d])0\d{2,3}[ -]\d{7,8}(?!\d))/iu;

function clean(value) {
  return value.normalize('NFKC').replace(/[\p{Cf}\uFE00-\uFE0F]/gu, '').replace(/[。｡]/g, '.');
}

function flags(value) {
  const text = clean(value);
  return [...(URL.test(text) ? ['外链或短链'] : []), ...(CONTACT.test(text) ? ['联系方式或引流'] : [])];
}

function materialText(dir, relative) {
  if (typeof relative !== 'string' || !/\.(?:txt|md|srt|vtt)$/i.test(relative) || path.isAbsolute(relative)) throw new Error();
  const root = fs.realpathSync(dir);
  const file = fs.realpathSync(path.resolve(root, relative));
  if (!file.startsWith(root + path.sep)) throw new Error();
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 2_000_000) throw new Error();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
  return /\.(?:srt|vtt)$/i.test(relative) ? text.replace(/^\s*\d*\s*$/gm, '').replace(/^.*-->.*$/gm, '') : text;
}

export function domesticErrors(project, dir, ids = DOMESTIC) {
  const errors = [];
  for (const id of DOMESTIC.filter(id => ids.includes(id))) {
    const platform = project.platforms?.[id];
    if (!platform || platform.skip) continue;
    const inspect = (value, key) => {
      if (typeof value === 'string') for (const reason of flags(value)) errors.push(`${id} ${key}：禁止${reason}`);
      else if (Array.isArray(value)) value.forEach((item, index) => inspect(item, `${key}[${index}]`));
      else if (value && typeof value === 'object') for (const [field, item] of Object.entries(value)) inspect(item, `${key}.${field}`);
    };
    for (const [field, value] of Object.entries(platform)) {
      if (OPERATIONAL.has(field)) continue;
      if (!REFERENCES.has(field)) inspect(value, field);
      else if (field !== 'assetTextFiles') {
        const refs = Array.isArray(value) ? value : [value];
        refs.forEach((item, index) => {
          if (item && typeof item === 'object') for (const [key, metadata] of Object.entries(item)) {
            if (!['path', 'file'].includes(key)) inspect(metadata, `${field}[${index}].${key}`);
          }
        });
      }
    }
    for (const field of ['coverText', 'imageText', 'materialText', 'assetText', 'subtitleText']) inspect(project[field], field);
    const declared = [...[project.subtitle].filter(Boolean), ...[project.assetTextFiles, platform.assetTextFiles].flatMap(value => value == null ? [] : Array.isArray(value) ? value : [value])];
    if (dir) for (const [i, file] of declared.entries()) {
      try { inspect(materialText(dir, file), `素材文字文件[${i}]`); }
      catch { errors.push(`${id} 素材文字文件[${i}]：无法验证工程内 UTF-8 文字文件`); }
    }
  }
  return errors;
}

export function assertDomestic(project, dir, ids) {
  const errors = domesticErrors(project, dir, ids);
  if (errors.length) throw new Error(errors.join('\n'));
}
