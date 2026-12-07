import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ADB_IME, PhoneError } from './adb.mjs';
import { handoff, mediaPlan } from './materials.mjs';
import { PACKAGES, readTree, control, field, label, point, descendants, xhsIdentity, xDrawerIdentity, xProfile, xComposerIdentity, xhsComposerIdentity, xhsCards, xhsDetail, isXhsDetail, duplicateNotice } from './ui.mjs';

const own = /^(?:我|Profile|个人主页|個人主頁)$/i;
const menu = /^(?:Show navigation menu|Open navigation menu|导航菜单|開啟導覽選單|打开导航菜单)$/i;
const xProfileLink = /^(?:Profile|个人资料|個人資料|个人主页)$/i;
const xCompose = /^(?:Compose post|Create post|撰写帖子|发帖|發文)$/i;
const xSend = /^(?:Post|发布|發佈|发送|發送)$/i;
const xhsSend = /^(?:发布笔记|发布视频|发布|發佈筆記|發佈影片)$/;
const add = /^(?:创建笔记|发布笔记|拍摄|创作|\+)$/;
const album = /^(?:从相册选择|相册|相簿|Gallery|Photos)$/i;
const advance = /^(?:下一步|Next|添加|Add|完成|Done)(?:\s*[（(]\d+[）)])?$/i;
const titleHint = /^(?:添加标题|填写标题|标题|title|title_edit|title_input)$/i;
const bodyHint = /^(?:添加正文|填写正文|正文|描述|body|content_edit|content_input)$/i;
const xBodyHint = /^(?:What is happening\?!?|What’s happening\?!?|发生了什么[！？]?|有什么新鲜事[？?]?|tweet_text|tweet_edit|composer_text)$/i;
const xGallery = /^(?:Add photos or video|Add media|Photo library|添加照片或视频|添加媒体|相册)$/i;
const optionalHint = (node, re) => !!node && (!node.text || re.test(node.text));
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
  return matches.length === 1 ? matches[0] : null;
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
    if (control(nodes, xhsSend)) stop('editor', j.sent ? '仍显示小红书编辑器，提交结果待核验，禁止再次点击' : '仍显示小红书编辑器，请按本期发布方式处理草稿');
    return { label: '打开小红书「我」，仅查看本人主页', node: control(nodes, own), next: 'verify' };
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

function editorPlan(nodes, j, packet, account) {
  const send = control(nodes, j.id === 'x' ? xSend : xhsSend);
  const hasSend = nodes.some(n => label(n, j.id === 'x' ? xSend : xhsSend));
  const title = field(nodes, titleHint) || nodes.find(n => n.className === 'android.widget.EditText' && n.text === packet.title);
  const body = field(nodes, j.id === 'x' ? xBodyHint : bodyHint)
    || nodes.find(n => n.className === 'android.widget.EditText' && n.text === packet.editorBody);
  switch (j.stage) {
    case 'title-focus':
      if (!optionalHint(title, titleHint)) stop('editor', '标题字段缺失或编辑器已有内容');
      return { label: '聚焦空白标题', node: title, reference: [400, 600], next: 'title-type' };
    case 'title-type':
      if (!optionalHint(title, titleHint) || !title.focused) stop('editor', '空白标题没有焦点');
      return { label: '向已聚焦标题广播一次精确文案', text: packet.title, next: 'body-focus' };
    case 'body-focus':
      if (j.id === 'xhs' && title?.text !== packet.title) stop('editor', '标题文字回读不一致，请目视核对');
      if (!optionalHint(body, j.id === 'x' ? xBodyHint : bodyHint)) stop('editor', '正文字段缺失或编辑器已有内容');
      return { label: '聚焦空白正文', node: body, reference: j.id === 'x' ? [400, 360] : [300, 700], next: 'body-type' };
    case 'body-type':
      if (!optionalHint(body, j.id === 'x' ? xBodyHint : bodyHint) || !body.focused) stop('editor', '空白正文没有焦点');
      return { label: '向已聚焦正文广播一次精确文案', text: packet.editorBody, next: 'draft' };
    case 'draft':
      if (!hasSend) {
        if (body?.focused) return { label: '已聚焦正文，确认收起软键盘以查看编辑器', hideKeyboard: true, next: 'draft' };
        stop('ui', '缺少当前编辑阶段的发布按钮证据');
      }
      if ((j.id === 'xhs' && title?.text !== packet.title) || body?.text !== packet.editorBody) stop('editor', '编辑器回读没有暴露精确文案，请使用截图人工核对');
      if (j.id === 'xhs') return { label: '确认小红书预填并保留编辑器', draft: true };
      if (j.assets.length && !nodes.some(n => label(n, /^(?:Remove media|Remove video|Remove photo|移除媒体|删除附件|删除视频|移除照片)$/i))) stop('media-evidence', 'X 编辑器没有暴露已附媒体标记');
      return { label: '确认 X 预填并保留编辑器', draft: true };
    case 'submit':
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
  switch (j.stage) {
    case 'launch': return { label: `打开 ${j.id}，保持已登录账号`, launch: true, next: 'account' };
    case 'verify': return verifyPlan(nodes, j, account, packet);
    case 'account':
      if (j.id === 'x') {
        if (xDrawerIdentity(nodes, account)) return { label: '打开已核对账号的个人主页', node: control(nodes, xProfileLink), next: 'baseline' };
        if (control(nodes, xProfileLink)) stop('account', 'X 当前账号与预期不符或抽屉身份不可读');
        return { label: '打开 X 导航抽屉以核对身份', node: control(nodes, menu), next: 'account' };
      }
      if (!xhsIdentity(nodes, account)) {
        if (nodes.some(n => /^(?:小红书号|小紅書號)\s*[:：]/.test(n.text)) || control(nodes, /^(?:编辑资料|編輯資料|编辑主页)$/)) stop('account', '小红书当前账号与预期不符或本人资料证据不足');
        return { label: '打开小红书「我」以核对身份', node: control(nodes, own), next: 'account' };
      }
      return { label: '确认小红书本人账号并打开新建菜单', node: control(nodes, add), reference: [540, 2295], next: 'album', baseline: xhsCards(nodes)?.map(card => card.id) };
    case 'baseline': {
      const posts = xProfile(nodes, account);
      if (!posts) stop('account', 'X 本人主页、首条或置顶缺少明确证据');
      if (posts.some(post => post.text === packet.body)) stop('duplicate-before', '本次预填前本人主页已有相同正文，请人工核对该帖子，禁止重复发送');
      return { label: '记录本人主页基线并打开空白 X 编辑器', node: control(nodes, xCompose), reference: [955, 2085], next: j.assets.length ? 'x-media' : 'body-focus', baseline: posts.map(post => post.id) };
    }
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

const digest = data => createHash('sha256').update(data).digest('hex');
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

async function cleanXhs(device, original, wait) {
  const problems = [];
  try {
    if (await device.readIme() !== original.ime) {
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

const withCleanup = (diagnosis, problems) => problems.length ? `${diagnosis}。收尾异常：${problems.join('；')}` : diagnosis;

export async function advanceAndroid({ device, config, dir, project, id, journal, save, review, verify, submit, wait = delay }) {
  const packet = handoff(dir, project, id, '', '');
  const folder = path.join(dir, '发布档案', `android-${id}`);
  const fingerprint = digest(JSON.stringify([path.resolve(dir), config.mode, config.address, config.accounts?.[id],
    packet.title, packet.body, packet.topics, packet.covers, packet.images, packet.video, project.schedule]));
  let j = journal;
  let display;
  const previousStage = journal?.stage;
  const screenshots = j?.photos?.slice(-12) || [];
  const result = (code, diagnosis, extra = {}) => ({ ...handoff(dir, project, id, code, diagnosis, screenshots), ...extra });
  try {
    if (id === 'xhs' && submit && (j?.sent || j?.post || j?.stage === 'verify')) stop('submit-held', '本期小红书已提交或进入核验，只能核验');
    const account = androidAccount(config, id);
    display = await device.preflight({ allowAdbIme: !!j?.originalIme });
    if (j?.originalIme) {
      await device.restore(j.originalIme);
      j.originalIme = null;
      save(j);
      display.ime = await device.readIme();
    }
    if (!j) {
      const assets = mediaPlan(dir, id === 'x' ? { ...packet, covers: [] } : packet);
      if (id === 'xhs' && (!assets.length || !packet.title || !packet.editorBody)) stop('media', '小红书预填需要标题、正文以及图片或视频');
      if (id === 'x' && !packet.body) stop('text', 'X 正文为空');
      if (id === 'x' && project.platforms.x.mode === 'article+quote') stop('mode', 'X 长文模式需要人工处理');
      const picking = id === 'xhs' && packet.video ? assets.filter(media => media.role === 'video') : id === 'x' && packet.video ? assets.filter(media => media.role === 'video') : assets;
      j = { id, stage: 'launch', fingerprint, assets, picking, selected: 0, photos: [] };
      save(j);
    }
    if (j.fingerprint !== fingerprint) stop('snapshot', '工程文案、排期或素材引用已变更，请用原归档恢复并人工核对');
    if (j.post && (id === 'x' || j.post.publishedAt)) return result('published', withCleanup('已核对本人主页的具体帖子', j.cleanup || []), { post: j.post });
    if (j.inFlight) {
      if ((verify || j.sent) && j.readyAt) { j.stage = 'verify'; j.inFlight = null; }
      else stop('interrupted', '上一个动作已发出或结果未知。请检查手机现场，禁止重放该动作');
    }
    if (verify && j.readyAt) j.stage = 'verify';
    if (submit) {
      if (!j.readyAt || j.sent || j.stage === 'verify' || (id === 'xhs' && (!Array.isArray(j.baseline) || !['draft', 'submit'].includes(j.stage)))) {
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
      const resume = id === 'xhs' && verify && j.stage === 'verify' && before !== PACKAGES[id] && before === await device.launcher();
      if (j.stage !== 'launch' && !resume && before !== PACKAGES[id]) stop('foreground', '无法证明目标 App 位于前台，请打开目标 App 后重新取证');
      const xml = j.stage === 'launch' || resume ? '' : await device.tree();
      const picture = await captureAt(device, folder);
      screenshots.push(picture.file);
      const after = await device.foreground();
      if (before !== after) stop('foreground', '截图期间前台 App 已切换');
      return { picture, xml, resume, nodes: xml ? readTree(xml, PACKAGES[id]) : [] };
    };
    const current = await view();
    const action = current.resume ? { label: '从 HOME 打开小红书，仅核验本人主页', launch: true, next: 'verify' }
      : nextAction(current.nodes, { ...j, handle: account }, account, packet);
    if (action.hideKeyboard && !await device.keyboardVisible()) stop('editor', '未证实软键盘处于显示状态，不能执行返回手势');
    if (action.node === null) stop('ui', '当前截图和控件树缺少唯一可操作控件，请按截图人工接管');
    const intent = action.node ? point(action.node, display, action.reference) : undefined;
    const proof = digest(JSON.stringify([fingerprint, j.stage, action.label, intent, current.picture.hash]));
    let token = proof, approved = review === proof && j.review === proof;
    if (id === 'xhs' && action.submit) {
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
      if (id === 'x') await returnHome(device, wait);
      j.post = { ...action.finish, evidence: current.picture.file };
      save(j);
      if (id === 'x') return result('published', '已证实本人主页首条或置顶为本次帖子，已返回 HOME', { post: j.post });
      j.cleanup = await cleanXhs(device, display, wait);
      save(j);
      return result('published', withCleanup(j.cleanup.length ? '已核验本人主页的新公开笔记' : '已核验本人主页的新公开笔记，已回读原输入法并返回 HOME', j.cleanup), { post: j.post });
    }

    await device.assertUnlocked();
    if (action.submit && id === 'xhs' && await device.foreground() !== PACKAGES[id]) stop('foreground', '点击前小红书已不在前台');
    if (action.baseline) j.baseline = action.baseline;
    if (action.verifyId) j.verifyId = action.verifyId;
    for (const flag of ['openedAlbum', 'openedAlbums', 'multi']) if (action[flag]) j[flag] = true;
    j.review = null;
    j.inFlight = j.stage;
    if (action.submit) {
      j.sent = true;
      j.stage = 'verify';
      if (id === 'xhs') {
        j.sentAt = Date.now();
        j.sentEvidence = current.picture.file;
        delete j.submitReview;
      }
    }
    save(j);
    if (action.push) for (const media of j.assets) {
      save(j);
      await device.push(media.local, media.remote);
    }
    if (action.launch) await device.launch(PACKAGES[id]);
    if (action.hideKeyboard) {
      if (!await device.keyboardVisible()) stop('editor', '软键盘状态已变化');
      await device.back();
    }
    if (action.text !== undefined) {
      j.originalIme = { ime: display.ime, fallback: display.fallback };
      save(j);
      try { await device.setIme(ADB_IME); await device.type(action.text); }
      finally {
        await device.restore(j.originalIme);
        j.originalIme = null;
        save(j);
      }
    }
    if (intent) {
      await device.tap(...intent);
      if (!action.submit && !j.firstTouch) {
        await wait(900);
        const observation = await view();
        if (current.xml === observation.xml && current.picture.hash === observation.picture.hash) {
          save(j);
          await device.assertUnlocked();
          await device.tap(...intent);
          await wait(900);
          const retried = await view();
          if (current.xml === retried.xml && current.picture.hash === retried.picture.hash) stop('touch', '首次短滑两次均未改变画面，检查 MIUI USB debugging (Security settings) 并由 owner 手动验证触控');
        }
        j.firstTouch = true;
      }
    }
    j.stage = action.next;
    j.selected += Number(!!action.increment);
    j.inFlight = null;
    await wait(900);
    await captureAt(device, folder).then(picture => screenshots.push(picture.file));
    j.photos = screenshots.slice(-12);
    save(j);
    return result('step', '已执行截图中核对的单步，请重新取证确认结果', { stage: j.stage });
  } catch (error) {
    const code = error instanceof PhoneError ? error.code : 'android-error';
    const inDraft = verify && j && !j.sent && code === 'editor'
      && (previousStage === 'draft' || (id === 'xhs' && previousStage === 'submit'));
    if (inDraft) j.stage = previousStage;
    const problems = id === 'xhs' && display && !inDraft && !['submit-held', 'schedule'].includes(code)
      ? await cleanXhs(device, j?.originalIme || display, wait) : [];
    if (j && screenshots.length) {
      j.photos = screenshots.slice(-12);
      save(j);
    }
    const diagnosis = error instanceof PhoneError ? error.message : 'Android 步骤失败，请检查本地归档和设备状态';
    return result(code, withCleanup(diagnosis, problems.filter(problem => problem !== diagnosis)));
  }
}
