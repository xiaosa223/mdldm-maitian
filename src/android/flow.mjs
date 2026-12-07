import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ADB_IME, PhoneError } from './adb.mjs';
import { digest, publicationManifest } from '../publish-manifest.mjs';
import { handoff, mediaPlan } from './materials.mjs';
import { PACKAGES, readTree, control, field, label, point, descendants, xhsIdentity, xDrawerIdentity, xProfile, xProfileIdentity, xComposerIdentity, xhsComposerIdentity, xhsCards, xhsDetail, isXhsDetail, duplicateNotice } from './ui.mjs';

const own = /^(?:我|Profile|个人主页|個人主頁)$/i;
const menu = /^(?:Show navigation menu|Open navigation menu|导航菜单|显示导航栏|開啟導覽選單|打开导航菜单)$/i;
const xProfileLink = /^(?:Profile|个人资料|個人資料|个人主页)$/i;
const xCompose = /^(?:Compose post|Create post|撰写帖子|撰寫貼文|创建帖子)$/i;
function xCreate(nodes) {
  const ordinary = control(nodes, xCompose);
  if (ordinary) return ordinary;
  const screen = nodes.filter(n => n.id === 'UserProfileScreen');
  return screen.length === 1 ? control(nodes.filter(n => descendants(screen[0]).includes(n)), /^发帖$/) : null;
}
const xSend = /^(?:Post|发帖|發文|发布|發佈|发送|發送)$/i;
function xHomeCompose(nodes) {
  const landing = nodes.filter(n => n.id === 'MainLanding');
  if (landing.length !== 1 || control(nodes, xProfileLink) || nodes.some(n => n.className === 'android.widget.EditText')) return null;
  const home = descendants(landing[0]).filter(n => nodes.includes(n) && n.id === 'scaffold_home_tabbed');
  if (home.length !== 1) return null;
  const scope = descendants(home[0]).filter(n => nodes.includes(n));
  if (!control(scope, menu)) return null;
  const entry = control(scope, /^(?:Post|发帖|發文)$/i);
  const [left, top, right, bottom] = home[0].bounds;
  return entry && entry.bounds[0] > (left + right) / 2 && entry.bounds[1] > (top + bottom) / 2 ? entry : null;
}
const xhsSend = /^(?:发布笔记|发布视频|发布|發佈筆記|發佈影片)$/;
function xhsBottomControl(nodes, role) {
  const bars = nodes.filter(n => {
    const tabs = n.children.filter(tab => nodes.includes(tab) && tab.enabled && tab.clickable);
    if (tabs.length !== 5) return false;
    const [home, , create, messages, profile] = tabs;
    return label(home, /^(?:首页|首頁)$/) && label(create, /^(?:发布|發佈)$/)
      && label(messages, /^(?:消息|訊息)$/) && label(profile, /^我$/)
      && tabs.every((tab, i) => tab.bounds[1] === home.bounds[1] && tab.bounds[3] === home.bounds[3]
        && (i === 0 || tabs[i - 1].bounds[2] === tab.bounds[0]));
  });
  if (bars.length !== 1) return null;
  const bottom = bars[0].children.filter(tab => nodes.includes(tab) && tab.enabled && tab.clickable);
  return bottom[role === 'create' ? 2 : 4];
}
const album = /^(?:从相册选择|相册|相簿|Gallery|Photos)$/i;
const advance = /^(?:下一步|Next|添加|Add|完成|Done)(?:\s*[（(]\d+[）)])?$/i;
const titleHint = /^(?:添加标题|填写标题|标题|title|title_edit|title_input)$/i;
const bodyHint = /^(?:添加正文|填写正文|正文|描述|body|content_edit|content_input)$/i;
const xBodyHint = /^(?:What is happening\?!?|What’s happening\?!?|发生了什么[！？]?|有什么新鲜事[？?]?|tweet_text|tweet_edit|composer_text)$/i;
const xGallery = /^(?:Add photos or video|Add media|Photo library|添加照片或视频|添加媒体|相册)$/i;
const optionalHint = (node, re) => !!node && (!node.text || node.showingHint && re.test(node.text));
const focused = nodes => nodes.filter(node => node.focused && node.enabled && node.className === 'android.widget.EditText');
const exactlyFocused = (nodes, node) => focused(nodes).length === 1 && focused(nodes)[0] === node;
const exactField = (nodes, hint, text) => {
  const hits = nodes.filter(n => n.enabled && n.className === 'android.widget.EditText' && n.text === text);
  return field(nodes, hint) || (hits.length === 1 ? hits[0] : null);
};
const aliases = id => id === 'x' ? xBodyHint : bodyHint;
const editorFields = (nodes, id, packet) => ({
  title: id === 'xhs' ? exactField(nodes, titleHint, packet.title) : null,
  body: exactField(nodes, aliases(id), packet.editorBody),
});
const initialEditor = (nodes, id, packet) => {
  const { title, body } = editorFields(nodes, id, packet);
  return (id !== 'xhs' || optionalHint(title, titleHint)) && optionalHint(body, aliases(id))
    && nodes.filter(n => n.enabled && n.className === 'android.widget.EditText').length === (id === 'xhs' ? 2 : 1);
};
const stop = (code, message) => { throw new PhoneError(code, message); };

function matchesFile(nodes, media) {
  const escaped = media.name.replace('.', '\\.');
  return control(nodes, new RegExp(`^(?:(?:Selected|已选中|已选择)[:， ]+)?${escaped}$`, 'i'));
}

function isSelected(node, media) {
  return [node, ...descendants(node)].some(item => item.selected || label(item, new RegExp(`^(?:Selected|已选中|已选择)[:， ]+${media.name.replace('.', '\\.')}$`, 'i')));
}

function xVerified(posts, j, packet) {
  if (!posts || !j.baseline || !j.readyAt) return null;
  const matches = posts.filter(post => {
    const milliseconds = Number((BigInt(post.id) >> 22n) + 1288834974657n);
    return post.text === packet.body && (!(packet.video || packet.images.length) || post.media) && !j.baseline.includes(post.id) && milliseconds >= j.readyAt && milliseconds <= Date.now() + 30_000;
  });
  if (matches.length !== 1) return null;
  const post = matches[0];
  return { ...post, publishedAt: new Date(Number((BigInt(post.id) >> 22n) + 1288834974657n)).toISOString() };
}

function verifyPlan(nodes, j, account, packet) {
  if (j.id === 'xhs') {
    if (nodes.some(isXhsDetail)) {
      const detail = xhsDetail(nodes, account, packet, j.sentAt || j.readyAt);
      if (!detail || detail.id !== j.verifyId) stop('verify', '缺少同一篇公开笔记的作者、文案、发布时间或永久链接，只能继续核验');
      return { label: '确认本人主页内同一篇公开笔记的作者、文案、发布时间和永久链接', finish: detail };
    }
    if (xhsIdentity(nodes, account)) {
      const cards = xhsCards(nodes);
      if (!cards || !j.baseline) stop('verify', '缺少发布前后本人主页笔记标识，不能确认本次发布');
      const matches = cards.filter(card => card.title === packet.title && !j.baseline.includes(card.id));
      if (matches.length !== 1) stop('verify', '本人主页尚未显示唯一的新笔记');
      return { label: '打开本人主页首条或置顶的具体新笔记', node: matches[0].node, verifyId: matches[0].id, next: 'verify' };
    }
    const entry = xhsBottomControl(nodes, 'create');
    if (control(nodes.filter(n => n !== entry && n.parent !== entry), xhsSend)) {
      stop('editor', j.sent ? '仍显示小红书编辑器，提交结果待核验，禁止再次点击' : '仍显示小红书编辑器，请按本期发布方式处理草稿');
    }
    return { label: '打开小红书「我」，仅查看本人主页', node: xhsBottomControl(nodes, 'profile') || control(nodes, own), next: 'verify' };
  }
  if (nodes.some(n => label(n, /^(?:Protected account|These posts are protected|受保护的账号|这些帖子受到保护)$/i))) {
    stop('verify', 'X 主页显示受保护状态，无法确认公开');
  }
  const posts = xProfile(nodes, account);
  if (posts) {
    const post = xVerified(posts, j, packet);
    if (!post) stop('verify', '本人主页首条或置顶缺少唯一的新帖子证据，禁止再次提交');
    return { label: '确认本人主页中的具体帖子并返回 HOME', finish: post };
  }
  if (duplicateNotice(nodes)) return { label: '关闭 X 重复提示，只转主页核验', node: control(nodes, /^(?:OK|确定|確定|关闭|Close)$/i), next: 'verify' };
  if (xDrawerIdentity(nodes, account)) return { label: '打开已核对账号的个人主页', node: control(nodes, xProfileLink), next: 'verify' };
  if (control(nodes, xProfileLink)) stop('account', 'X 当前账号无法核实或与预期不符');
  if (control(nodes, xSend)) stop('editor', '仍在 X 编辑器；请确认实际发布结果，禁止再次提交');
  return { label: '打开 X 导航抽屉核对账号', node: control(nodes, menu), next: 'verify' };
}

function pickerPlan(nodes, j, next) {
  const files = j.picking.map(media => ({ media, item: matchesFile(nodes, media) }));
  if (files.some(file => !file.item)) {
    const dedicated = control(nodes, /^MaitianMuse$/);
    if (dedicated && !j.openedAlbum) return { label: '进入麦田专用相册 MaitianMuse', node: dedicated, next: 'picker', openedAlbum: true };
    const albums = control(nodes, /^(?:全部照片|所有照片|相册列表|All photos|Albums)$/i);
    if (albums && !j.openedAlbums) return { label: '打开相册列表以查找 MaitianMuse', node: albums, next: 'picker', openedAlbums: true };
    stop('media-evidence', '选择器未为每份素材暴露唯一完整文件名，请按截图和专用相册文件名人工接管');
  }
  const multiple = j.id === 'xhs' && files.length > 1 && control(nodes, /^(?:多选|选择多项|Select multiple)$/i);
  if (multiple && !j.multi && !j.selected) return { label: '开启图文多选', node: multiple, next: 'picker', multi: true };
  if (files.slice(0, j.selected).some(({ item, media }) => !isSelected(item, media))) stop('media-evidence', '选择器未证明上一份素材仍在选中状态');
  if (j.selected === files.length) return { label: '确认已选素材，进入下一页', node: control(nodes, advance), next };
  const { media, item } = files[j.selected];
  if (isSelected(item, media)) stop('media-evidence', '素材已被选中，顺序不明确');
  return { label: `选中 ${media.name}（${media.role}）`, node: item, next: j.stage, increment: true };
}

function composerMatches(nodes, journal, account) {
  return journal.id === 'xhs' ? xhsComposerIdentity(nodes, account) : xComposerIdentity(nodes, journal.handle);
}

function editorPlan(nodes, j, packet, account) {
  const send = control(nodes, j.id === 'x' ? xSend : xhsSend);
  const hasSend = nodes.some(n => label(n, j.id === 'x' ? xSend : xhsSend));
  const { title, body } = editorFields(nodes, j.id, packet);
  if (j.discarding && j.stage.startsWith('discard-')) return discardAction(nodes, j, packet, title, body);
  switch (j.stage) {
    case 'title-focus':
      if (!initialEditor(nodes, j.id, packet)) stop('editor', '标题字段缺失或编辑器已有内容');
      return { label: '聚焦空白标题', node: title, reference: [400, 600], next: 'title-type' };
    case 'title-type':
      if (!initialEditor(nodes, j.id, packet) || !exactlyFocused(nodes, title)) stop('editor', '空白标题没有焦点');
      return { label: '向已聚焦标题广播一次精确文案', text: packet.title, editor: 'title', next: 'body-focus' };
    case 'body-focus':
      if (j.id === 'x' && !j.startedEmpty && !initialEditor(nodes, j.id, packet)) stop('editor', '无法证明 X 编辑器为空白');
      if (j.id === 'xhs' && title?.text !== packet.title) stop('editor', '标题文字回读不一致，请目视核对');
      if (!optionalHint(body, j.id === 'x' ? xBodyHint : bodyHint)) stop('editor', '正文字段缺失或编辑器已有内容');
      return { label: '聚焦空白正文', node: body, reference: j.id === 'x' ? [400, 360] : [300, 700], next: 'body-type' };
    case 'body-type':
      if (!optionalHint(body, j.id === 'x' ? xBodyHint : bodyHint) || !exactlyFocused(nodes, body)) stop('editor', '空白正文没有焦点');
      return { label: '向已聚焦正文广播一次精确文案', text: packet.editorBody, editor: 'body', next: 'draft' };
    case 'draft':
      if (!hasSend) {
        if (body?.focused) return { label: '已聚焦正文，确认收起软键盘以查看编辑器', hideKeyboard: true, next: 'draft' };
        stop('ui', '缺少当前编辑阶段的发布按钮证据');
      }
      if ((j.id === 'xhs' && title?.text !== packet.title) || body?.text !== packet.editorBody) stop('editor', '编辑器回读没有暴露精确文案，请使用截图人工核对');
      if (!composerMatches(nodes, j, account)) stop('account', '草稿编辑页缺少主账号回读');
      const exactSend = j.id === 'xhs' ? control(nodes, /^(?:发布笔记|發佈筆記)$/) : send;
      if (!exactSend) stop('ui', '缺少唯一可达的当前发布控件');
      if (j.id === 'xhs') return { label: '确认小红书预填并保留编辑器', draft: true };
      if (j.assets.length && !nodes.some(n => label(n, /^(?:Remove media|Remove video|Remove photo|移除媒体|删除附件|删除视频|移除照片)$/i))) stop('media-evidence', 'X 编辑器没有暴露已附媒体标记');
      return { label: '确认 X 预填并保留编辑器', draft: true };
    case 'submit':
      if (packet.visibility !== 'public') stop('visibility', '当前仅支持经复核的公开发布意图');
      if (j.id === 'xhs') {
        if (!xhsComposerIdentity(nodes, account)) stop('account', '提交前无法确认小红书编辑器的当前主账号');
        if (title?.text !== packet.title || body?.text !== packet.editorBody) stop('editor', '提交前小红书标题或正文已经变化');
        if (nodes.some(n => label(n, /^(?:定时|定時)发布(?:[:：]\s*\d|已开启)/) || (n.selected && label(n, /^(?:定时发布|定時發佈)$/)))) stop('schedule', '编辑页已开启定时发布，保留人工处理');
        return { label: '目检素材、当前主账号与立即发布设置，仅点击一次当前编辑页「发布笔记」', node: control(nodes, /^(?:发布笔记|發佈筆記)$/), next: 'verify', submit: true };
      }
      if (duplicateNotice(nodes)) stop('duplicate', 'X 显示重复提示，只能转入主页核验');
      if (!xComposerIdentity(nodes, j.handle)) stop('account', '提交前缺少 X 当前发帖账号的固定控件证据');
      if (body?.text !== packet.editorBody) stop('editor', '提交前正文已经变化');
      if (j.assets.length && !nodes.some(n => label(n, /^(?:Remove media|Remove video|Remove photo|移除媒体|删除附件|删除视频|移除照片)$/i))) stop('media-evidence', '提交前缺少媒体标记');
      return { label: '只提交一次 X 帖子，随即核验本人主页', node: send, reference: [958, 210], next: 'verify', submit: true };
    default: stop('ui', '编辑器阶段无法识别');
  }
}

function nextAction(nodes, j, account, packet) {
  const video = j.assets.some(media => media.role === 'video');
  if (j.xHomeNavigation && ['body-focus', 'x-media'].includes(j.stage) && !xComposerIdentity(nodes, account)) {
    stop('account', 'X 首页打开的编辑器缺少主账号回读');
  }
  switch (j.stage) {
    case 'launch':
      if (j.id === 'x' && xProfileIdentity(nodes, account)) return { label: '确认当前本人资料，准备新建 X 草稿', next: 'baseline' };
      return { label: `打开 ${j.id}，保持已登录账号`, launch: true, next: 'account' };
    case 'verify': return verifyPlan(nodes, j, account, packet);
    case 'account':
      if (j.id === 'x') {
        if (xProfileIdentity(nodes, account)) return nextAction(nodes, { ...j, stage: 'baseline' }, account, packet);
        if (xDrawerIdentity(nodes, account)) return j.xHomeNavigation
          ? { label: '已核对 X 主账号，关闭导航抽屉返回首页', back: true, xHomeBack: true, next: 'x-home-compose' }
          : { label: '打开已核对账号的个人主页', node: control(nodes, xProfileLink), reference: [235, 724], next: 'baseline' };
        if (control(nodes, xProfileLink)) stop('account', 'X 当前账号与预期不符或抽屉身份不可读');
        return { label: '打开 X 导航抽屉以核对身份', node: control(nodes, menu), next: 'account', xHomeNavigation: !!xHomeCompose(nodes) };
      }
      if (!xhsIdentity(nodes, account)) {
        if (nodes.some(n => /^(?:小红书号|小紅書號)\s*[:：]/.test(n.text)) || control(nodes, /^(?:编辑资料|編輯資料|编辑主页)$/)) stop('account', '小红书当前账号与预期不符或本人资料证据不足');
        return { label: '打开小红书底栏「我」以核对身份', node: xhsBottomControl(nodes, 'profile'), next: 'account' };
      }
      if (nodes.some(n => n.enabled && n.className === 'android.widget.EditText')) stop('editor', '本人主页仍有编辑器控件，禁止打开新稿');
      return { label: '从小红书底栏中央加号打开新建菜单', node: xhsBottomControl(nodes, 'create'), next: 'album', baseline: xhsCards(nodes)?.map(card => card.id), xhsCreate: true };
    case 'baseline': {
      const posts = xProfile(nodes, account);
      if (!xProfileIdentity(nodes, account)) stop('account', 'X 本人主页缺少明确证据');
      if (nodes.some(n => n.enabled && n.className === 'android.widget.EditText')) stop('editor', '本人主页仍有编辑器控件，禁止打开新稿');
      if (posts?.some(post => post.text === packet.body)) stop('duplicate-before', '本次预填前本人主页已有相同正文，请人工核对该帖子，禁止重复发送');
      return { label: posts ? '记录本人主页基线并打开空白 X 编辑器' : '打开空白 X 草稿编辑器，当前页面缺少发布基线', node: xCreate(nodes), reference: [955, 2085], next: j.assets.length ? 'x-media' : 'body-focus', baseline: posts?.map(post => post.id) };
    }
    case 'x-home-compose':
      return { label: '从 X 首页右下角新建空白帖子', node: xHomeCompose(nodes), next: j.assets.length ? 'x-media' : 'body-focus' };
    case 'album': return { label: '从相册选择麦田素材', node: control(nodes, album), reference: [540, 1678], next: 'picker', push: true };
    case 'x-media': return { label: '打开 X 媒体选择器', node: control(nodes, xGallery), next: 'picker', push: true };
    case 'picker': return pickerPlan(nodes, j, j.id === 'x' ? 'body-focus' : video ? 'video-next' : 'image-next');
    case 'image-next':
      return control(nodes, xhsSend) ? editorPlan(nodes, { ...j, stage: 'title-focus' }, packet)
        : { label: '确认图文预览并打开编辑器', node: control(nodes, advance), reference: [920, 2275], next: 'title-focus' };
    case 'video-next':
      return control(nodes, xhsSend) ? nextAction(nodes, { ...j, stage: 'video-cover' }, account, packet)
        : { label: '确认视频预览并打开编辑器', node: control(nodes, advance), reference: [920, 2275], next: 'video-cover' };
    case 'video-cover': {
      const covers = j.assets.filter(media => media.role === 'cover');
      if (!covers.length) return editorPlan(nodes, { ...j, stage: 'title-focus' }, packet);
      return { label: '打开视频封面选择器', node: control(nodes, /^(?:编辑封面|选择封面|更换封面|修改封面)$/), next: 'cover-album' };
    }
    case 'cover-album':
      return matchesFile(nodes, j.assets.find(media => media.role === 'cover'))
        ? nextAction(nodes, { ...j, stage: 'cover-picker' }, account, packet)
        : { label: '打开视频封面的相册入口', node: control(nodes, album), next: 'cover-picker' };
    case 'cover-picker': {
      const cover = j.assets.find(media => media.role === 'cover');
      const item = matchesFile(nodes, cover);
      return isSelected(item || { children: [] }, cover)
        ? { label: '确认视频封面', node: control(nodes, advance), next: 'title-focus' }
        : { label: `选择视频封面 ${cover.name}`, node: item, next: 'cover-picker' };
    }
    default: return editorPlan(nodes, j, packet, account);
  }
}

const captureAt = async (device, folder) => {
  const file = path.join(folder, `${Date.now()}-${randomUUID()}.png`);
  await device.capture(file);
  const bytes = await fs.readFile(file);
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) stop('screenshot', '拉回的归档不是 PNG');
  return { file, hash: digest(bytes) };
};

export function androidAccount(config, id) {
  const account = config?.accounts?.[id];
  if (id === 'xhs' && typeof account?.name === 'string' && account.name.trim() === account.name && account.name && /^[0-9]{5,24}$/.test(account.id)) return account;
  if (id === 'x' && typeof account === 'string' && /^@?[a-z0-9_]{1,15}$/i.test(account)) return account.replace(/^@/, '');
  stop('config', `请在 android.accounts 安全配置 ${id} 预期账号`);
}

async function returnHome(device, wait) {
  await device.assertUnlocked();
  const launcher = await device.launcher();
  if (await device.foreground() === launcher) return;
  await device.home();
  await wait(900);
  if (await device.foreground() !== launcher) stop('home', '返回 HOME 未获前台回读');
}

async function cleanDevice(device, original, wait) {
  const problems = [];
  try {
    if (original && await device.readIme() !== original.ime) {
      await device.assertUnlocked();
      await device.restore(original);
    }
  } catch (error) {
    problems.push(error?.code === 'ime-restore' ? error.message : '原输入法恢复未能回读');
  }
  try { await returnHome(device, wait); }
  catch { problems.push('返回 HOME 未获前台回读'); }
  return problems;
}

async function removeMedia(device, journal) {
  for (const file of journal.pushed || []) await device.removeMedia(file);
  journal.pushed = [];
}

const discardLabel = /^(?:Discard|Discard draft|放弃|丢弃|删除草稿|放弃编辑|不保存)$/i;

function discardAction(nodes, j, packet, title, body) {
  const field = j.stage.startsWith('discard-title') ? title : body;
  const expected = j.stage.startsWith('discard-title') ? packet.title : packet.editorBody;
  const editor = j.stage.startsWith('discard-title') ? 'title' : 'body';
  if (j.stage.endsWith('-focus') || j.stage.endsWith('-clear')) {
    if (field?.text !== expected) stop('editor', '字段已变化，禁止清除可能属于用户的内容');
    if (j.stage.endsWith('-focus') && !exactlyFocused(nodes, field)) {
      const reference = editor === 'title' ? [400, 600] : j.id === 'x' ? [400, 360] : [300, 700];
      return { node: field, reference, label: '聚焦本会话已精确回读的字段', next: `discard-${editor}-clear` };
    }
    if (!exactlyFocused(nodes, field)) stop('editor', '清除前缺少唯一焦点');
    return { clear: true, editor, label: '清除本会话字段并回读为空', next: editor === 'title' ? 'discard-body-focus' : 'discard-exit' };
  }
  if (j.stage === 'discard-exit') {
    if (!initialEditor(nodes, j.id, packet)) stop('editor', '退出前字段未证实为空');
    if (j.id === 'x' && (nodes.filter(n => label(n, xSend)).length !== 1 || control(nodes, xSend))) {
      stop('editor', '清空后未能回读唯一且已禁用的 X 发帖按钮');
    }
    return { back: true, label: '退出已清空的编辑器', next: 'discard-confirm' };
  }
  if (j.stage === 'discard-confirm') {
    const discard = control(nodes, discardLabel);
    if (discard) return { node: discard, label: '选择放弃本会话草稿', next: 'discard-verify' };
    if (control(nodes, own) || control(nodes, menu) || control(nodes, xCompose)) return { discarded: true, label: '编辑器已退出，清除会话素材并返回 HOME', next: 'discarded' };
  }
  if (j.stage === 'discard-verify' && (control(nodes, own) || control(nodes, menu) || control(nodes, xCompose))) {
    return { discarded: true, label: '回读草稿已退出，清除会话素材并返回 HOME', next: 'discarded' };
  }
  stop('editor', '退出后缺少可核验的放弃草稿或非编辑器页面');
}

const semantic = nodes => JSON.stringify(nodes.filter(n => n.clickable || n.focused || n.selected || n.text || n.desc)
  .map(n => [n.id, n.text, n.desc, n.focused, n.selected, n.enabled]));

function advanced(action, before, after, journal, account, packet) {
  const next = { ...journal, stage: action.next, selected: journal.selected + Number(!!action.increment) };
  for (const flag of ['openedAlbum', 'openedAlbums', 'multi']) if (action[flag]) next[flag] = true;
  if (action.verifyId) next.verifyId = action.verifyId;
  if (action.increment) {
    const media = journal.picking[journal.selected];
    const node = matchesFile(after.nodes, media);
    return !!node && isSelected(node, media);
  }
  if (journal.stage === 'verify' && duplicateNotice(before.nodes)) return !duplicateNotice(after.nodes);
  if (action.verifyId) return after.nodes.filter(isXhsDetail).length === 1;
  if (action.xHomeBack) return !!xHomeCompose(after.nodes);
  if (semantic(before.nodes) === semantic(after.nodes)) return false;
  try {
    const expected = nextAction(after.nodes, next, account, packet);
    return expected.node !== null;
  } catch (error) {
    // A different account is an observable destination, followed by the account stop.
    return error?.code === 'account' && journal.stage === 'account' && !action.xhsCreate;
  }
}

const withCleanup = (diagnosis, problems) => problems.length ? `${diagnosis}。收尾异常：${problems.join('；')}` : diagnosis;

export async function advanceAndroid({ device, config, dir, project, id, journal, save, review, verify, submit, discard, onIntent = () => {}, wait = delay }) {
  const packet = handoff(dir, project, id, '', '');
  const folder = path.join(dir, '发布档案', `android-${id}`);

  let j = journal;
  let display, publication;
  const previousStage = journal?.stage;
  const screenshots = j?.photos?.slice(-12) || [];
  const result = (code, diagnosis, extra = {}) => ({ ...handoff(dir, project, id, code, diagnosis, screenshots), ...extra });
  try {
    if (submit && (j?.sent || j?.post || j?.stage === 'verify')) stop('submit-held', '本期已有提交标记或进入核验，只能核验');
    const account = androidAccount(config, id);
    publication = publicationManifest(dir, project, id, id === 'xhs' ? account.id : account.toLowerCase(), config);
    const fingerprint = publication.hash;
    if (j && j.fingerprint !== fingerprint && !(verify && j.readyAt && j.manifest &&
      digest(JSON.stringify({ ...j.manifest, binding: null })) === digest(JSON.stringify({ ...publication.manifest, binding: null })))) {
      if (!verify || !j.readyAt || j.manifest) stop('snapshot', '发布清单已变更或缺少旧版审批证据，请恢复原清单后核验');
      if (!j.sent && !j.post) stop('snapshot', '旧版草稿没有素材字节审批，需要重新准备');
      const legacy = digest(JSON.stringify([path.resolve(dir), config.mode, config.address, config.accounts?.[id],
        packet.title, packet.body, packet.topics, packet.covers, packet.images, packet.video, project.schedule]));
      if (j.fingerprint !== legacy) stop('snapshot', '旧版工程与归档不符');
    }
    display = await device.displayState();
    if (j?.originalIme) {
      await device.restore(j.originalIme);
      j.originalIme = null;
      save(j);
    }
    if (!j) {
      const assets = mediaPlan(dir, id === 'x' ? { ...packet, covers: [] } : packet);
      if (id === 'xhs' && (!assets.length || !packet.title || !packet.editorBody)) stop('media', '小红书预填需要标题、正文以及图片或视频');
      if (id === 'x' && !packet.body) stop('text', 'X 正文为空');
      if (id === 'x' && project.platforms.x.mode === 'article+quote') stop('mode', 'X 长文模式需要人工处理');
      const picking = id === 'xhs' && packet.video ? assets.filter(media => media.role === 'video') : id === 'x' && packet.video ? assets.filter(media => media.role === 'video') : assets;
      j = { id, stage: 'launch', sent: false, fingerprint, manifest: publication.manifest, assets, picking, selected: 0, photos: [] };
      save(j);
    }
    if (discard && !j.discarding) {
      if (!j.startedEmpty || j.stage !== 'draft' || !j.readyAt || j.sent || j.inFlight || submit || verify) {
        stop('editor', '当前会话缺少可安全清除的空白起始草稿证据');
      }
      j.discarding = true;
      j.stage = id === 'xhs' ? 'discard-title-focus' : 'discard-body-focus';
      save(j);
    }
    if (j.discarding && !discard) stop('editor', '当前会话正在验证草稿清除');
    if (j.stage === 'discarded') return result('discarded', '草稿已清除，原输入法、HOME 和本次临时文件已回读');
    if (j.post?.publishedAt && (id === 'xhs' || j.post.publicEvidence)) {
      return result('published', withCleanup('已核对本人主页的具体公开帖子', j.cleanup || []), { post: j.post });
    }
    if (j.inFlight) {
      if ((verify || j.sent) && j.readyAt) { j.stage = 'verify'; j.inFlight = null; }
      else stop('interrupted', '上一个动作已发出或结果未知。请检查手机现场，禁止重放该动作');
    }
    if (verify && j.readyAt) j.stage = 'verify';
    if (submit) {
      if (!j.readyAt || j.sent || !Array.isArray(j.baseline) || !['draft', 'submit'].includes(j.stage)) {
        stop('submit-held', `没有可提交的 ${id} 草稿和主页基线，或本期已经提交或进入核验`);
      }
      if (project.schedule && (!Number.isFinite(Date.parse(project.schedule)) || Date.parse(project.schedule) > Date.now())) stop('schedule', '发布排期尚未到点，请保留草稿');
      j.stage = 'submit';
    }
    if (j.stage === 'submit' && !submit) stop('submit-held', `本次截图只允许通过带单项授权的 ${id} submit 命令执行`);
    if (j.sent && j.stage !== 'verify') stop('submit-held', '已写入提交标记，只能主页核验');
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const view = async () => {
      await device.assertUnlocked();
      const before = await device.foreground();
      if (j.stage === 'launch' && before !== PACKAGES[id] && before !== await device.launcher()) stop('foreground', '新会话须从 HOME 或目标应用开始');
      const resume = verify && j.stage === 'verify' && before !== PACKAGES[id] && before === await device.launcher();
      if (j.stage !== 'launch' && !resume && before !== PACKAGES[id]) stop('foreground', '无法证明目标 App 位于前台，请打开目标 App 后重新取证');
      if (before === PACKAGES[id]) await device.assertWindow(PACKAGES[id]);
      const xml = before !== PACKAGES[id] || resume ? '' : await device.tree();
      const picture = await captureAt(device, folder);
      screenshots.push(picture.file);
      const after = await device.foreground();
      if (before !== after) stop('foreground', '截图期间前台 App 已切换');
      const nodes = xml ? readTree(xml, PACKAGES[id]) : [];
      if (nodes.some(n => /^(?:alertTitle|permission_dialog|permission_message)$/.test(n.id)) &&
          !duplicateNotice(nodes) && !(discard && j.stage === 'discard-confirm' && control(nodes, discardLabel))) stop('window', '发现未确认弹窗，停止当前设备操作');
      return { picture, xml, resume, nodes, foreground: before };
    };
    const current = await view();
    let action = current.resume ? { label: '从 HOME 打开目标应用，仅核验本人主页', launch: true, next: 'verify' }
      : nextAction(current.nodes, { ...j, handle: account }, account, packet);
    if (action.draft && await device.keyboardVisible()) action = { label: '收起软键盘并重新定位唯一发布控件', hideKeyboard: true, next: 'draft' };
    if (action.hideKeyboard && !await device.keyboardVisible()) stop('editor', '未证实软键盘处于显示状态，不能执行返回手势');
    if (action.node === null) stop('ui', '当前截图和控件树缺少唯一可操作控件，请按截图人工接管');
    const intent = action.node ? point(action.node, display, action.reference) : undefined;
    const proof = digest(JSON.stringify([
      fingerprint, j.stage, action.label, intent, current.foreground, current.xml,
      action.submit ? current.picture.hash : null,
    ]));
    let token = proof, approved = review === proof && j.review === proof;
    if (action.submit) {
      const evidence = digest(JSON.stringify([proof, current.xml]));
      const issued = j.submitReview;
      approved = !!issued && issued.evidence === evidence && issued.token === review && issued.expiresAt > Date.now();
      if (!approved) j.submitReview = { evidence, token: digest(randomUUID()), expiresAt: Date.now() + 5 * 60_000 };
      token = j.submitReview.token;
    }
    j.photos = screenshots.slice(-12);
    j.review = token;
    save(j);
    if (!approved) return result('review', action.label, { review: token, stage: j.stage, point: intent, mediaFiles: j.assets.map(({ name, role }) => ({ name, role })) });

    if (action.draft) {
      j.readyAt ||= Date.now();
      save(j);
      return result('draft', action.label);
    }
    if (action.finish) {
      j.post = { ...action.finish, evidence: current.picture.file };
      save(j);

      j.cleanup = await cleanDevice(device, j.sessionIme || await device.originalIme(), wait);
      if (!j.cleanup.length) await removeMedia(device, j).catch(error => j.cleanup.push(error.message));
      save(j);
      const publicProof = id === 'xhs' || j.post.publicEvidence;
      const detail = publicProof ? '已核验本人主页的具体公开作品' : '已核对本人主页的具体帖子，待补公开可见及发布时间证据';
      return result(publicProof ? 'published' : 'verification_pending', withCleanup(detail, j.cleanup), { post: j.post });
    }

    await device.assertUnlocked();
    if (!action.launch) {
      if (await device.foreground() !== PACKAGES[id]) stop('foreground', '执行前目标应用已离开前台');
      await device.assertWindow(PACKAGES[id]);
    }
    if (action.submit || action.clear || action.text !== undefined || j.discarding || j.stage === 'launch' && !action.launch) {
      const fresh = await device.tree();
      if (fresh !== current.xml) stop('snapshot', '动作前控件树已变化，需重新取证');
    }
    const currentManifest = () => publicationManifest(dir, project, id, id === 'xhs' ? account.id : account.toLowerCase(), config);
    if ((action.submit || action.push) && currentManifest().hash !== fingerprint) stop('snapshot', '动作前发布清单已变化');
    if (action.submit) {
      await device.assertUnlocked();
      await device.assertWindow(PACKAGES[id]);
      await onIntent(publication);
    }
    const inputIme = action.clear || action.text !== undefined ? await device.originalIme() : null;
    if (inputIme) j.sessionIme ||= inputIme;
    if ((j.stage === 'title-type' || j.stage === 'body-type') && initialEditor(current.nodes, id, packet)) j.startedEmpty = true;
    if (action.baseline) j.baseline = action.baseline;
    if (action.xHomeNavigation) j.xHomeNavigation = true;
    if (action.verifyId) j.verifyId = action.verifyId;
    for (const flag of ['openedAlbum', 'openedAlbums', 'multi']) if (action[flag]) j[flag] = true;
    j.review = null;
    j.inFlight = j.stage;
    if (action.submit) {
      j.sent = true;
      j.stage = 'verify';
      j.sentAt = Date.now();
      j.sentEvidence = current.picture.file;
      delete j.submitReview;
    }
    save(j);
    if (action.push) for (const media of j.assets) {
      (j.pushed ||= []).push(media.remote);
      save(j);
      await device.push(media.local, media.remote);
    }
    if (action.launch) await device.launch(PACKAGES[id]);
    if (action.hideKeyboard) {
      if (!await device.keyboardVisible()) stop('editor', '软键盘状态已变化');
      await device.back();
      await wait(400);
      if (await device.keyboardVisible() || await device.foreground() !== PACKAGES[id]) stop('editor', '软键盘未收起或编辑器已退出');
    }
    if (action.text !== undefined || action.clear) {
      j.originalIme = inputIme;
      save(j);
      try {
        await device.setIme(ADB_IME);
        await wait(300);
        await device.assertUnlocked();
        await device.assertWindow(PACKAGES[id]);
        const all = readTree(await device.tree(), PACKAGES[id]);
        if (!exactlyFocused(all, editorFields(all, id, packet)[action.editor])) {
          stop('editor', '输入法切换后焦点已改变');
        }
        const fieldBefore = editorFields(all, id, packet)[action.editor];
        const expected = action.editor === 'title' ? packet.title : packet.editorBody;
        if (action.clear ? fieldBefore.text !== expected : !optionalHint(fieldBefore, action.editor === 'title' ? titleHint : aliases(id))) {
          stop('editor', '输入法切换后字段内容与预期不符');
        }
        await device.assertInputConnection(PACKAGES[id]);
        if (action.clear) await device.clear();
        else await device.type(action.text);
        await wait(300);
        await device.assertUnlocked();
        await device.assertWindow(PACKAGES[id]);
        const readback = editorFields(readTree(await device.tree(), PACKAGES[id]), id, packet)[action.editor];
        if (!readback || (action.clear ? !optionalHint(readback, action.editor === 'title' ? titleHint : aliases(id)) : readback.text !== action.text)) {
          stop('editor', '字段写入后的精确回读不一致');
        }
      }
      finally {
        await device.restore(j.originalIme);
        j.originalIme = null;
        save(j);
      }
    }
    if (action.back) {
      await device.back();
      await wait(600);
      if (action.xHomeBack && !advanced(action, current, await view(), j, account, packet)) stop('touch', '关闭抽屉后未回读到 X 首页发帖入口');
    }
    if (intent) {
      await device.tap(...intent);
      if (!action.submit) {
        await wait(900);
        const observation = await view();
        if (!advanced(action, current, observation, j, account, packet)) {
          const initialNavigation = j.stage === 'account' && !j.firstTouch && !action.baseline && !action.xhsCreate;
          if (!initialNavigation || semantic(current.nodes) !== semantic(observation.nodes)) stop('touch', '触控后缺少预期页面或控件条件');
          await device.assertUnlocked();
          await device.assertWindow(PACKAGES[id]);
          await device.tap(...intent);
          await wait(900);
          if (!advanced(action, current, await view(), j, account, packet)) stop('touch', '首次短滑两次均未达预期，检查 MIUI USB debugging (Security settings)');
        }
        j.firstTouch = true;
      }
    }
    if (action.discarded) {
      await device.assertUnlocked();
      await removeMedia(device, j);
      const problems = await cleanDevice(device, j.sessionIme || await device.originalIme(), wait);
      if (problems.length) stop('cleanup', problems.join('；'));
    }
    j.stage = action.next;
    j.selected += Number(!!action.increment);
    j.inFlight = null;
    await wait(900);
    await device.assertUnlocked();
    await captureAt(device, folder).then(picture => screenshots.push(picture.file));
    j.photos = screenshots.slice(-12);
    save(j);
    return result('step', '已执行截图中核对的单步，请重新取证确认结果', { stage: j.stage });
  } catch (error) {
    const known = error instanceof PhoneError || error?.code === 'submit-held';
    const code = known ? error.code : 'android-error';
    const inDraft = verify && j && !j.sent && code === 'editor'
      && (previousStage === 'draft' || (id === 'xhs' && previousStage === 'submit'));
    if (inDraft) j.stage = previousStage;
    const problems = id === 'xhs' && display && !inDraft && !j?.discarding && !['submit-held', 'schedule', 'locked', 'window', 'foreground', 'account'].includes(code)
      ? await cleanDevice(device, j?.originalIme || j?.sessionIme, wait) : [];
    if (j && screenshots.length) {
      j.photos = screenshots.slice(-12);
      save(j);
    }
    const diagnosis = known ? error.message : 'Android 步骤失败，请检查本地归档和设备状态';
    return result(code, withCleanup(diagnosis, problems.filter(problem => problem !== diagnosis)));
  }
}
