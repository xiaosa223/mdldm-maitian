import { PhoneError } from './adb.mjs';

export const PACKAGES = { xhs: 'com.xingin.xhs', x: 'com.twitter.android' };

const decode = value => value.replace(/&(#x[\da-f]+|#\d+|quot|apos|lt|gt|amp);/gi, (_entity, key) => {
  if (key.startsWith('#')) {
    const number = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return number <= 0x10ffff ? String.fromCodePoint(number) : '';
  }
  return { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' }[key];
});

export function readTree(xml, pkg) {
  if (!/^\s*(?:<\?xml[^?]*\?>\s*)?<hierarchy\b/.test(xml) || !/<\/hierarchy>\s*$/.test(xml)) throw new PhoneError('ui', 'UI 树缺少完整的 hierarchy');
  const stack = [], nodes = [];
  for (const tag of xml.matchAll(/<node\b([^<>]*)>|<\/node>/g)) {
    if (tag[1] === undefined) {
      if (!stack.length) throw new PhoneError('ui', 'UI 树层级不完整');
      stack.pop();
      continue;
    }
    const a = Object.fromEntries([...tag[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1], decode(m[2])]));
    const bounds = a.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
    const n = {
      package: a.package, id: a['resource-id']?.split('/').at(-1) || '', text: a.text || '',
      desc: a['content-desc'] || '', className: a.class || '', bounds, parent: stack.at(-1),
      enabled: a.enabled === 'true', clickable: a.clickable === 'true', focused: a.focused === 'true',
      showingHint: a['showing-hint-text'] === 'true',
      selected: a.checked === 'true' || a.selected === 'true', children: [],
    };
    n.parent?.children.push(n);
    if (n.package === pkg && bounds && bounds[0] < bounds[2] && bounds[1] < bounds[3]) nodes.push(n);
    if (!tag[1].endsWith('/')) stack.push(n);
  }
  if (stack.length || !nodes.length) throw new PhoneError('ui', 'UI 树缺少可验证的前台应用控件');
  return nodes;
}

export const label = (n, pattern) => pattern.test(n.text) || pattern.test(n.desc);
export const control = (nodes, pattern) => {
  const candidates = new Set(nodes.filter(n => label(n, pattern)).map(n => actionable(n)).filter(Boolean));
  return candidates.size === 1 ? [...candidates][0] : null;
};
function actionable(node) {
  if (node?.enabled && node.clickable) return node;
  const parent = node?.parent;
  return parent?.package === node?.package && parent?.enabled && parent.clickable ? parent : null;
}
export const field = (nodes, hint) => {
  const matches = nodes.filter(n => n.enabled && n.className === 'android.widget.EditText' && (label(n, hint) || hint.test(n.id)));
  return matches.length === 1 ? matches[0] : null;
};
export const descendants = node => node.children.flatMap(child => [child, ...descendants(child)]);
export const atPoint = (node, x, y) => !!node?.bounds && x >= node.bounds[0] && x < node.bounds[2] && y >= node.bounds[1] && y < node.bounds[3];
export const point = (node, display, reference) => {
  if (!node?.bounds) throw new PhoneError('ui', '当前阶段未找到唯一可用控件');
  const [left, top, right, bottom] = node.bounds;
  if (right > display.width || bottom > display.height || right - left < 4 || bottom - top < 4) throw new PhoneError('ui', '控件坐标与 wm size 不一致');
  const scaled = reference?.map((n, i) => Math.round(n * (i ? display.height / 2400 : display.width / 1080)));
  return (scaled && atPoint(node, scaled[0], scaled[1]) && atPoint(node, scaled[0] + 2, scaled[1] + 2))
    ? scaled : [Math.floor((left + right - 3) / 2), Math.floor((top + bottom - 3) / 2)];
};

export function xhsIdentity(nodes, expected) {
  const marker = /^(?:小红书号|小紅書號)\s*[:：]\s*(\d+)$/;
  const owner = /^(?:编辑资料|編輯資料|编辑个人资料|编辑主页)$/;
  const ids = nodes.filter(n => label(n, marker));
  const edit = nodes.filter(n => n.enabled && label(n, owner));
  if (ids.length !== 1 || edit.length !== 1) return false;
  const id = ids[0];
  const value = (id.text.match(marker) || id.desc.match(marker))?.[1];
  for (let container = id.parent, levels = 0; container && levels < 4; container = container.parent, levels++) {
    const names = descendants(container).filter(n => nodes.includes(n) && (n.text === expected.name || n.desc === expected.name));
    if (names.length) return names.length === 1 && value === expected.id;
  }
  return false;
}

export function xDrawerIdentity(nodes, handle) {
  const profile = control(nodes, /^(?:Profile|个人资料|個人資料|个人主页)$/i);
  if (!profile) return false;
  const section = profile.parent?.parent;
  if (!section) return false;
  const identities = descendants(section).filter(n => /^@[\w]{1,15}$/.test(n.text));
  return identities.length === 1 && identities[0].text.toLowerCase() === `@${handle.toLowerCase()}`;
}

export function xProfileIdentity(nodes, handle) {
  const edit = control(nodes, /^(?:Edit profile|编辑个人资料|編輯個人資料|编辑资料)$/i);
  if (!edit) return false;
  const headings = nodes.filter(n => /^(?:profile_header|profile_header_container)$/.test(n.id));
  if (headings.length > 1) return false;
  const screen = nodes.filter(n => n.id === 'UserProfileScreen');
  const section = headings[0] || (screen.length === 1 && descendants(screen[0]).includes(edit) ? edit.parent : null);
  if (!section) return false;
  const identity = descendants(section).filter(n => /^@[\w]{1,15}$/.test(n.text) && nodes.includes(n) &&
    (!headings.length || /^(?:screen_name|user_screen_name)$/.test(n.id)));
  return identity.length === 1 && identity[0].text.toLowerCase() === `@${handle.toLowerCase()}`;
}

export function xProfile(nodes, handle) {
  if (!xProfileIdentity(nodes, handle)) return null;
  const tweet = n => /^(?:tweet|tweet_row)$/i.test(n.id);
  function topLevel(n) {
    for (let parent = n.parent; parent; parent = parent.parent) if (tweet(parent)) return false;
    return true;
  }
  const rows = nodes.filter(n => tweet(n) && topLevel(n)).slice(0, 2);
  const posts = rows.map(row => {
    const content = descendants(row);
    const texts = content.filter(n => /^(?:tweet_text|tweet_content_text)$/.test(n.id) && n.text);
    const authors = content.filter(n => /^(?:screen_name|user_screen_name)$/.test(n.id) && /^@[\w]{1,15}$/.test(n.text));
    const links = [...new Set(content.flatMap(n => [n.text, n.desc]).filter(value => /^https:\/\/(?:x|twitter)\.com\/[\w]{1,15}\/status\/\d{15,22}$/.test(value)))];
    const match = links[0]?.match(/\.com\/([\w]+)\/status\/(\d+)$/);
    const pinned = content.some(n => label(n, /^(?:Pinned|置顶|已置顶|已置頂)$/i));
    if (texts.length !== 1 || authors.length !== 1 || authors[0].text.toLowerCase() !== `@${handle.toLowerCase()}` || links.length !== 1 || match?.[1].toLowerCase() !== handle.toLowerCase()) return null;
    const visibility = content.filter(n => /^(?:tweet_visibility|tweet_audience)$/.test(n.id)).map(n => n.text || n.desc);
    const timestamp = content.filter(n => /^(?:tweet_timestamp|tweet_published_at)$/.test(n.id)).map(n => n.text || n.desc);
    const renderedTime = timestamp.length === 1 && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp[0]) ? Date.parse(timestamp[0]) : NaN;
    const encodedTime = Number((BigInt(match[2]) >> 22n) + 1288834974657n);
    const publicEvidence = visibility.length === 1 && /^(?:Public|公开|所有人可见)$/i.test(visibility[0]) &&
      Math.abs(encodedTime - renderedTime) < 60_000 ? 'x:rendered-audience+post-time' : null;
    const media = content.some(n => /^(?:tweet_media|tweet_media_thumbnail|tweet_video|video_player)$/.test(n.id));
    return { id: match[2], text: texts[0].text, url: `https://x.com/${handle}/status/${match[2]}`, pinned, media, publicEvidence };
  });
  if (!rows.length) return nodes.some(n => /^(?:No posts yet|尚未发帖|暂无帖子)$/i.test(n.text)) ? [] : null;
  return posts.every(Boolean) ? posts.filter((p, i) => i === 0 || posts[0].pinned) : null;
}

export const duplicateNotice = nodes => nodes.some(n => label(n, /^(?:帖子未发送[。\s—-]*你已经发过这条了[。！!]?|你已经发过这条了[。！!]?|You already said that[.!]?|Your post is a duplicate[.!]?)$/i));

export function xComposerIdentity(nodes, handle) {
  const headers = nodes.filter(n => n.id === 'composer_header');
  if (headers.length !== 1) return false;
  const accounts = [headers[0], ...descendants(headers[0])].filter(n => /^(?:composer_account|screen_name|user_screen_name)$/.test(n.id) && /^@[\w]{1,15}$/.test(n.text));
  return accounts.length === 1 && accounts[0].text.toLowerCase() === `@${handle.toLowerCase()}`;
}

export function xhsComposerIdentity(nodes, expected) {
  const headers = nodes.filter(n => n.id === 'composer_header');
  if (headers.length !== 1) return false;
  const fields = headers[0].children.filter(n => nodes.includes(n));
  return oneValue(fields, 'composer_account') === expected.name && oneValue(fields, 'composer_account_id') === expected.id;
}

const noteLink = /^https:\/\/(?:www\.)?xiaohongshu\.com\/(?:explore|discovery\/item)\/([a-f\d]{24})$/i;
const oneValue = (nodes, id) => {
  const fields = nodes.filter(n => n.id === id && n.text);
  return fields.length === 1 ? fields[0].text : null;
};
export function xhsCards(nodes) {
  const cards = nodes.filter(n => /^(?:note_card|note_item)$/.test(n.id)).slice(0, 2);
  if (!cards.length) return nodes.some(n => /^(?:暂无笔记|还没有笔记)$/.test(n.text)) ? [] : null;
  const evidence = cards.map(n => {
    const content = descendants(n).filter(child => nodes.includes(child));
    const link = oneValue(content, 'note_permalink');
    const id = link?.match(noteLink)?.[1];
    const title = oneValue(content, 'note_title');
    return id && title ? { id, title, node: actionable(n), pinned: content.some(el => /^(?:置顶|已置顶)$/.test(el.text)) } : null;
  });
  return evidence.every(Boolean) ? evidence.filter((_, i) => i === 0 || evidence[0].pinned) : null;
}

export const isXhsDetail = node => /^(?:note_detail|note_content)$/.test(node.id);

export function xhsDetail(nodes, account, packet, earliest) {
  const details = nodes.filter(isXhsDetail);
  if (details.length !== 1) return null;
  const content = descendants(details[0]).filter(child => nodes.includes(child));
  const url = oneValue(content, 'note_permalink'), id = url?.match(noteLink)?.[1];
  if (!id || oneValue(content, 'note_author_id') !== account.id || oneValue(content, 'note_author_name') !== account.name
      || oneValue(content, 'note_title') !== packet.title || oneValue(content, 'note_body') !== packet.editorBody) return null;
  if (!/^(?:公开|公开可见|所有人可见)$/.test(oneValue(content, 'note_visibility') || '')
      || content.some(n => n.id === 'note_status' && n.text && !/^(?:已发布|公开)$/.test(n.text))) return null;
  const publishedAt = oneValue(content, 'note_published_at');
  const time = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(publishedAt || '') ? Date.parse(publishedAt) : NaN;
  if (!earliest || !Number.isFinite(time) || time < earliest || time > Date.now() + 30_000) return null;
  return { id, url, title: packet.title, publishedAt: new Date(time).toISOString(), author: { name: account.name, id: account.id } };
}
