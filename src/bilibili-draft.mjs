import path from 'node:path';
import { accountTargets } from './account-targets.mjs';

export const BILIBILI_HOME = 'https://member.bilibili.com/platform/home';
const uid = /^[1-9]\d{0,19}$/;

export function bilibiliPrimary(config) {
  const target = accountTargets(config).find(a => a.id === 'bilibili' && a.accountId === 'default');
  if (!uid.test(target?.uid || '')) throw new Error('缺可信投稿主 UID，请由 owner 在 bilibiliAccounts 的 default 项配置 uid');
  return target;
}

function uidInHeader() {
  const values = new Set();
  for (const a of document.querySelectorAll('header a[href], .header-entry a[href], .header-right a[href], .nav-header a[href], .user-info a[href]')) {
    if (!a.getClientRects().length) continue;
    const url = new URL(a.href);
    if (url.origin !== 'https://space.bilibili.com') continue;
    const id = url.pathname.match(/^\/([1-9]\d{0,19})(?:\/|$)/)?.[1];
    if (id) values.add(id);
  }
  return values.size === 1 ? [...values][0] : null;
}

export const readBilibiliAccount = `(() => location.origin === 'https://member.bilibili.com' ? (${uidInHeader})() : null)()`;

function draftInPage(readUid) {
  if (location.origin !== 'https://member.bilibili.com' || !location.pathname.startsWith('/platform/upload/video/')) return null;
  const visible = e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible';
  const list = selector => [...document.querySelectorAll(selector)].filter(visible);
  const one = selector => { const matches = list(selector); return matches.length === 1 ? matches[0] : null; };
  const text = e => e?.innerText.trim() ?? null;
  const rich = list('.ql-editor').filter(e => e.dataset.placeholder?.startsWith('填写更全面'));
  const status = [...document.querySelectorAll('main *, #app *')].filter(e => !e.childElementCount && visible(e) && text(e) === '上传完成');
  const check = one('.time-container .switch-container');
  const scheduled = check?.classList.contains('switch-container-active') ?? null;
  const covers = list('.cover-module-main img').filter(e => e.complete && e.naturalWidth && e.naturalHeight);
  const label = list('label, [role=radio]').filter(e => e.matches('[aria-checked=true]') || e.querySelector('input:checked')).map(text);
  const visibility = label.filter(t => /^(?:公开|仅自己可见|仅粉丝可见)$/.test(t));
  return {
    uid: readUid(),
    title: one('input[placeholder="请输入稿件标题"]')?.value ?? null,
    desc: rich.length === 1 ? rich[0].innerText.replace(/\n$/, '') : null,
    tags: list('.tag-pre-wrp .label-item-v2-content').map(text),
    category: text(one('.video-human-type .select-item-cont')),
    cover: covers.length === 1 && !one('.cover-module-main .cover-empty') ? covers[0].currentSrc : null,
    uploads: status.map(e => text(e.closest('[class*=file], [class*=upload-item], [class*=video-item]'))),
    uploadInProgress: list('progress, [role=progressbar]').some(e => Number(e.value ?? e.getAttribute('aria-valuenow')) < 100),
    scheduled, schedule: scheduled ? list('.time-container .date-show').map(text).join(' ') : null,
    zone: scheduled ? one('.time-container .bcc-select-input-inner')?.value : null,
    visibility: visibility.length === 1 ? visibility[0] : null,
    dialog: list('[role=dialog], [aria-modal=true]').length > 0,
  };
}

export const readBilibiliDraft = `(${draftInPage})(${uidInHeader})`;

export function checkBilibiliDraft(publication, rendered) {
  const { account, fields, schedule, visibility, media } = publication.manifest;
  if (!rendered || rendered.uid !== account) throw new Error('B站渲染页未回读已绑定的投稿主 UID');
  if (rendered.dialog) throw new Error('B站投稿页有待处理的弹窗');
  const videos = media.filter(item => item.role === 'video');
  const covers = media.filter(item => item.role === 'cover');
  if (videos.length !== 1 || covers.length > 1) throw new Error('当前 B站插件草稿路径只支持单 P 和单主封面');
  const filename = path.basename(videos[0].ref);
  if (rendered.uploadInProgress || rendered.uploads?.length !== 1 ||
      !rendered.uploads[0]?.split(/\n/).some(line => line.trim() === filename)) throw new Error('B站未回读唯一已完成上传和对应文件名');
  if (rendered.title !== fields.title || rendered.desc !== fields.desc ||
      JSON.stringify(rendered.tags) !== JSON.stringify(fields.tags || []) ||
      rendered.category !== (fields.category || '人工智能')) throw new Error('B站标题、简介、标签或分区回读不一致');
  if (covers.length && !rendered.cover) throw new Error('B站主封面没有可见图像');
  const expectedVisibility = { public: '公开', private: '仅自己可见', followers: '仅粉丝可见' }[visibility];
  if (!expectedVisibility || rendered.visibility !== expectedVisibility) throw new Error('B站可见性缺少明确的渲染回读');
  if (rendered.scheduled !== !!schedule) throw new Error('B站定时开关与清单不一致');
  if (schedule) {
    const date = new Date(Date.parse(schedule) + 8 * 3600e3);
    const expected = date.toISOString().slice(0, 16).replace('T', ' ');
    const dateText = rendered.schedule?.replace(/[年/]/g, '-').replace('月', '-').replace('日', '').replace(/\s+/g, ' ').trim();
    const actual = dateText?.replace(/\b(\d)(?=-|:| )/g, '0$1');
    if (actual !== expected || !rendered.zone?.includes('UTC+08:00')) throw new Error('B站定时值或时区与清单不一致');
  }
}

function publicVideoInPage() {
  const visible = e => e?.getClientRects().length && getComputedStyle(e).visibility === 'visible';
  const select = (selector, read) => {
    const values = [...new Set([...document.querySelectorAll(selector)].filter(visible).map(read).filter(Boolean))];
    return values.length === 1 ? values[0] : null;
  };
  const uid = select('.up-info-container a[href], .up-info a[href]', a => a.href.match(/^https:\/\/space\.bilibili\.com\/(\d+)(?:\/|$)/)?.[1]);
  return {
    uid, url: location.href,
    title: select('h1.video-title, h1', e => e.innerText.trim()),
    desc: select('#v_desc .desc-info-text, .video-desc-container .desc-info-text', e => e.innerText.trim()),
    time: select('.video-info-meta .pubdate, .video-info-meta time', e => e.dateTime || e.title || e.innerText.trim()),
    playable: !![...document.querySelectorAll('.bpx-player-container')].find(visible),
  };
}

export const readBilibiliPublic = `(${publicVideoInPage})()`;
export const videoId = url => String(url || '').match(/^https:\/\/www\.bilibili\.com\/video\/(BV[a-zA-Z0-9]{10})\/?(?:[?#].*)?$/)?.[1];
