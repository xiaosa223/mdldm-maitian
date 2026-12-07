// 校验一期的 publish.json：文件齐全、各平台字段和字数、成片是 faststart。
// 字段规则来自麦田发布助手的 lib/bundle.js，跟着插件一起更新。
import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
import { pluginDir } from './plugin.mjs';
import { config } from './feishu.mjs';
import { publishTransport } from './targets.mjs';
import { domesticErrors } from './publish-content.mjs';

export async function validateFields(project, files, dir, ids = Object.keys(project.platforms || {})) {
  const selected = Object.fromEntries(Object.entries(project.platforms || {}).filter(([id]) => ids.includes(id)));
  const chrome = Object.fromEntries(Object.entries(selected).filter(([id]) => publishTransport(config, id) === 'chrome'));
  let rules = {}, errors = domesticErrors(project, dir, ids), warnings = [];
  if (Object.keys(chrome).length) {
    rules = await import(pathToFileURL(path.join(pluginDir(), 'lib', 'bundle.js')).href);
    const checked = rules.validate({ ...project, platforms: chrome }, files);
    errors.push(...checked.errors);
    warnings.push(...checked.warnings);
  }
  for (const [id, p] of Object.entries(selected)) {
    if (Object.hasOwn(chrome, id) || p.skip) continue;
    const check = (field, max) => {
      if (typeof p[field] !== 'string' || !p[field].trim() || [...p[field]].length > max) errors.push(`${id} ${field} 必须为 1–${max} 字`);
    };
    if (id === 'xhs') {
      check('title', 20); check('body', 1000);
      if (p.mode && !['images', 'video'].includes(p.mode)) errors.push('xhs mode 必须是 images 或 video');
      if (p.topics !== undefined && (!Array.isArray(p.topics) || p.topics.length > 10 || p.topics.some(t => typeof t !== 'string' || !t.trim()))) errors.push('xhs topics 必须是至多 10 个非空文字话题');
    } else check('text', 280);
    for (const key of ['covers', 'images']) {
      if (p[key] !== undefined && (!Array.isArray(p[key]) || p[key].some(ref => typeof ref !== 'string' || !ref))) errors.push(`${id} ${key} 必须是素材引用列表`);
    }
    const refs = [
      ...(Array.isArray(p.covers) ? p.covers.map(ref => project.covers?.[ref] || ref) : []),
      ...(Array.isArray(p.images) ? p.images : []),
      ...(p.mode === 'images' ? [] : [p.video || project.video].filter(Boolean)),
    ];
    if (id === 'xhs' && !refs.length) errors.push('xhs 需要图片或视频');
    if (id === 'xhs' && p.mode === 'video' && !(p.video || project.video)) errors.push('xhs 视频模式需要指定视频');
    if (refs.some(ref => !files.has(ref))) errors.push(`${id} 有素材引用在工程内找不到`);
  }
  return { errors, warnings, rules };
}

export async function validateProject(dir, ids) {
  const b = JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8'));
  const files = new Set();
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach(entry => {
    const p = path.join(d, entry.name);
    if (entry.isDirectory() && entry.name !== '发布档案') walk(p);
    if (entry.isFile()) files.add(path.relative(dir, p).split(path.sep).join('/'));
  });
  walk(dir);
  const { errors, warnings, rules } = await validateFields(b, files, dir, ids);
  const { PLATFORMS = {}, len } = rules;
  // moov 必须在文件头，否则小红书报「无视频流信息」、抖音不出表单
  if (b.video && files.has(b.video)) {
    try {
      const fd = fs.openSync(path.join(dir, b.video), 'r'); const buf = Buffer.alloc(1 << 16); fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
      let off = 0, first = null;
      while (off + 8 <= buf.length) { const size = buf.readUInt32BE(off), type = buf.toString('latin1', off + 4, off + 8);
        if (type === 'moov' || type === 'mdat') { first = type; break; } if (size < 8) break; off += size; }
      if (first === 'mdat') errors.push(`成片 ${b.video} 不是 faststart（moov 在文件尾），用 ffmpeg -c copy -movflags +faststart 重新封装`);
    } catch (e) { warnings.push(`成片头部读取失败：${e.message}`); }
  }
  const lines = [`工程：${b.name}（${b.id}）`];
  for (const [id, p] of Object.entries(b.platforms || {})) {
    const spec = PLATFORMS[id]; if (!spec || p.skip) continue;
    lines.push(`  ${spec.name}：${Object.keys(spec.fields).map(k => `${k} ${len(p[k])}/${spec.fields[k][1]}`).join('，')}；封面 ${(p.covers || []).join('+') || '无'}`);
  }
  warnings.forEach(w => lines.push(`⚠️  ${w}`));
  errors.forEach(e => lines.push(`❌ ${e}`));
  lines.push(errors.length ? `校验未通过：${errors.length} 个问题` : '✅ 校验通过');
  return { ok: !errors.length, errors, warnings, text: lines.join('\n') };
}

// node src/validate.mjs <工程目录>
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dir = process.argv[2];
  if (!dir) { console.error('用法：node src/validate.mjs <工程目录>'); process.exit(2); }
  const r = await validateProject(path.resolve(dir)); console.log(r.text); process.exit(r.ok ? 0 : 1);
}
