import { execFile } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';

const execute = promisify(execFile);
export const ADB_IME = 'com.android.adbkeyboard/.AdbIME';
export const DEFAULT_IME = 'com.iflytek.inputmethod.miui/.FlyIME';
export const IME = /^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+\/(?:\.?[A-Za-z][\w]*)(?:\.[A-Za-z][\w]*)*$/;
const SAFE_WORD = /^[A-Za-z0-9_./+=:-]+$/;
const SHOT = '/sdcard/_shot.png';
const TREE = '/sdcard/_maitian_ui.xml';
export const MEDIA_DIR = '/sdcard/DCIM/MaitianMuse';
const mediaPath = new RegExp(`^${MEDIA_DIR}/mm_[a-f0-9]{16}_[0-9]{2}\\.(?:png|jpg|jpeg|webp|mp4)$`);

export class PhoneError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function endpoint(config = {}) {
  if (config.mode === 'forwarder') {
    if (config.address && config.address !== '127.0.0.1:15555') throw new PhoneError('config', 'forwarder 端点必须是 127.0.0.1:15555');
    return '127.0.0.1:15555';
  }
  const ip = typeof config.address === 'string' && config.address.match(/^([\d.]+):5555$/)?.[1];
  if ((config.mode && config.mode !== 'direct') || !ip || !isIPv4(ip) || ip.startsWith('127.')) {
    throw new PhoneError('config', '配置 android.address 为手机 IPv4:5555，或选择本机 forwarder 模式');
  }
  return config.address;
}

const diagnose = (error, mode) => {
  const evidence = String(error?.stderr || '') + String(error?.stdout || '');
  if (/unauthorized/i.test(evidence)) return new PhoneError('unauthorized', 'ADB unauthorized，请由 owner 检查信任和配对码并重新配对');
  if (error?.code === 'ENOENT') return new PhoneError('adb-missing', '找不到系统 adb CLI');
  if (/offline/i.test(evidence)) return new PhoneError('offline', 'ADB offline，请核对手机 WLAN、调试开关及当前地址');
  return new PhoneError('disconnected', mode === 'forwarder'
    ? 'ADB 通道未响应。先检查本机 forwarder，再核对手机 WLAN、调试开关及当前地址'
    : 'ADB 通道未响应。请核对已有连接、手机 WLAN、调试开关及当前地址');
};

export function phone(config, run = execute) {
  const serial = endpoint(config);
  async function adb(args, timeout = 15_000) {
    try {
      const { stdout } = await run('adb', ['-s', serial, ...args], { timeout, maxBuffer: 4 * 1024 * 1024 });
      return String(stdout ?? '');
    } catch (error) { throw diagnose(error, config.mode); }
  }
  async function shell(...args) {
    if (args.some(arg => typeof arg !== 'string' || !SAFE_WORD.test(arg))) throw new PhoneError('unsafe-argument', '拒绝未经约束的 ADB shell 参数');
    return adb(['shell', ...args]);
  }
  const readIme = async () => (await shell('settings', 'get', 'secure', 'default_input_method')).trim();
  async function setIme(ime) {
    if (!IME.test(ime)) throw new PhoneError('ime-evidence', '输入法组件格式无效');
    await shell('ime', 'set', ime);
    if (await readIme() !== ime) throw new PhoneError('ime-readback', '输入法切换回读不一致');
  }
  async function displayState() {
    const state = (await adb(['get-state'])).trim();
    if (state !== 'device') throw diagnose({ stdout: state }, config.mode);
    await assertUnlocked();
    const display = await shell('wm', 'size');
    const physical = [...display.matchAll(/^Physical size: (\d{2,5})x(\d{2,5})\s*$/gm)];
    const override = [...display.matchAll(/^Override size: (\d{2,5})x(\d{2,5})\s*$/gm)];
    const size = (override[0] || physical[0])?.slice(1).map(Number);
    if (physical.length !== 1 || override.length > 1 || !size || size[0] >= size[1]) {
      throw new PhoneError('size-evidence', 'wm size 缺少唯一的竖屏 Physical/Override size 证据');
    }
    return { width: size[0], height: size[1] };
  }
  async function originalIme() {
    const ime = await readIme();
    if (!IME.test(ime) || ime === ADB_IME) throw new PhoneError('ime-evidence', 'settings get secure default_input_method 未给出正常输入法组件；请人工确认原 IME');
    const fallback = config.fallbackIme ?? DEFAULT_IME;
    if (!IME.test(fallback) || fallback === ADB_IME) throw new PhoneError('config', 'android.fallbackIme 必须是受控的正常输入法组件');
    return { ime, fallback };
  }
  async function preflight() {
    return { ...await displayState(), ...await originalIme() };
  }
  async function assertUnlocked() {
    const power = await shell('dumpsys', 'power');
    const window = await shell('dumpsys', 'window', 'policy');
    if (!/^\s*mWakefulness=Awake\s*$/m.test(power) || /^\s*(?:Display Power: state=OFF|mInteractive=false)\s*$/m.test(power)) {
      throw new PhoneError('locked', '屏幕未证实处于 Awake，已停止；请 owner 手动检查屏幕');
    }
    const directUnlocked = /^[ \t]*(?:mShowingLockscreen|mKeyguardShowing)[ \t]*[=:][ \t]*false[ \t]*$/m.test(window);
    const headers = [...window.matchAll(/^([ \t]*)KeyguardServiceDelegate:?[ \t]*$/gm)];
    const prefix = headers[0]?.[1];
    const section = [];
    if (headers.length === 1) {
      for (const line of window.slice(headers[0].index + headers[0][0].length).split(/\r?\n/).slice(1)) {
        if (line.trim() && !line.startsWith(prefix + ' ')) break;
        section.push(line);
      }
    }
    const unlocked = section.some(line => /^\s*showing[ \t]*=[ \t]*false[ \t]*$/.test(line))
      && section.some(line => /^\s*inputRestricted[ \t]*=[ \t]*false[ \t]*$/.test(line));
    const restricted = /^[ \t]*(?:mDreamingLockscreen|mShowingLockscreen|mKeyguardShowing|showing|isShowing|inputRestricted)[ \t]*[=:][ \t]*true[ \t]*$/m.test(window);
    const screenOff = /^[ \t]*screenState=(?:SCREEN_STATE_OFF|SCREEN_STATE_TURNING_OFF)[ \t]*$/m.test(window);
    if ((!directUnlocked && !unlocked) || restricted || screenOff) throw new PhoneError('locked', 'window policy 缺少明确的未锁屏证据，或显示锁屏；请 owner 手动处理');

  }
  async function artifact(remote, create, read) {
    const existing = await shell('ls', '-a', '/sdcard');
    if (existing.split(/\r?\n/).includes(remote.split('/').at(-1))) {
      throw new PhoneError('cleanup', '设备已有同名临时文件，保留原文件并停止取证');
    }
    try { await create(); return await read(); }
    finally {
      await shell('rm', '-f', remote);
      const listed = await shell('ls', '-a', '/sdcard');
      if (listed.split(/\r?\n/).includes(remote.split('/').at(-1))) throw new PhoneError('cleanup', '远端临时文件删除未通过回读');
    }
  }
  return {
    preflight, displayState, originalIme, assertUnlocked, readIme, setIme,
    async assertWindow(pkg) {
      const out = await shell('dumpsys', 'window', 'displays');
      const current = [...out.matchAll(/^\s*mCurrentFocus=Window\{[^\r\n]*?\s([\w.]+)\/([\w.$]+)(?=\s|})/gm)];
      if (current.length !== 1 || current[0][1] !== pkg) throw new PhoneError('window', '焦点窗口未唯一指向目标 App');
    },
    async assertInputConnection(pkg) {
      const out = await shell('dumpsys', 'input_method');
      const editor = [...out.matchAll(/^\s*mCurAttribute[=:](.*(?:\r?\n[ \t]+(?!m[A-Z])[^\r\n]+)*)/gm)];
      const packages = editor.flatMap(match => [...match[0].matchAll(/\bpackageName=([\w.]+)/g)].map(value => value[1]));
      const bound = /^\s*mBoundToMethod[=:]true\s*$/m.test(out) && !/^\s*mBoundToMethod[=:]false\s*$/m.test(out);
      const method = [...out.matchAll(/^\s*mCurMethodId[=:]([^\s]+)\s*$/gm)];
      if (!bound || packages.length !== 1 || packages[0] !== pkg || method.length !== 1 || method[0][1] !== ADB_IME || await readIme() !== ADB_IME) {
        throw new PhoneError('ime-connection', '缺少 ADBKeyboard 已绑定目标编辑器的唯一连接证据');
      }
    },
    async restore(original) {
      try { await setIme(original.ime); }
      catch {
        if (original.ime === original.fallback) throw new PhoneError('ime-restore', '原输入法恢复未通过回读');
        try { await setIme(original.fallback); }
        catch { throw new PhoneError('ime-restore', '原输入法与回退输入法都未通过回读'); }
        throw new PhoneError('ime-restore', '已回读回退输入法，原输入法未恢复');
      }
    },
    async capture(file) {
      await artifact(SHOT, () => shell('screencap', '-p', SHOT), () => adb(['pull', SHOT, file]));
      await fs.chmod(file, 0o600);
    },
    async tree() { return artifact(TREE, () => shell('uiautomator', 'dump', TREE), () => shell('cat', TREE)); },
    async foreground() {
      const out = await shell('dumpsys', 'activity', 'activities');
      const lines = [...out.matchAll(/^\s*(?:topResumedActivity|mResumedActivity)[:=][^\r\n]*?\s([\w.]+)\/([\w.$]+)(?=\s|})/gm)];
      const packages = new Set(lines.map(m => m[1]));
      return packages.size === 1 ? lines[0][1] : null;
    },
    async launch(pkg) {
      const resolved = await shell('cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', pkg);
      const components = resolved.split(/\r?\n/).map(line => line.trim())
        .filter(line => line.startsWith(pkg + '/') && /^[\w.]+\/\.?[A-Za-z][\w.]*$/.test(line));
      if (components.length !== 1) throw new PhoneError('foreground', '找不到目标 App 唯一的 Launcher Activity');
      await shell('am', 'start', '-n', components[0]);
    },
    async keyboardVisible() {
      const state = await shell('dumpsys', 'input_method');
      return /^\s*mInputShown=true\s*$/m.test(state) && !/^\s*mInputShown=false\s*$/m.test(state);
    },
    back: () => shell('input', 'keyevent', 'KEYCODE_BACK'),
    async launcher() {
      const resolved = await shell('cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME');
      const choices = resolved.split(/\r?\n/).map(line => line.trim()).filter(line => /^[\w.]+\/\.?[A-Za-z][\w.]*$/.test(line));
      if (choices.length !== 1) throw new PhoneError('home', '缺少可验证的系统 HOME 入口');
      return choices[0].split('/')[0];
    },
    home: () => shell('input', 'keyevent', 'KEYCODE_HOME'),
    tap: (x, y) => {
      if (![x, y].every(n => Number.isInteger(n) && n >= 0 && n < 100_000)) throw new PhoneError('touch', '坐标越界');
      return shell('input', 'swipe', String(x), String(y), String(x + 2), String(y + 2), '100');
    },
    async type(text) {
      if (typeof text !== 'string' || !text || Buffer.byteLength(text) > 16_384) throw new PhoneError('text', '输入文字为空或超出 ADB 安全长度');
      await shell('am', 'broadcast', '-a', 'ADB_INPUT_B64', '-p', 'com.android.adbkeyboard', '--es', 'msg', Buffer.from(text).toString('base64'));
    },
    clear: () => shell('am', 'broadcast', '-a', 'ADB_CLEAR_TEXT', '-p', 'com.android.adbkeyboard'),
    async removeMedia(remote) {
      if (!mediaPath.test(remote)) throw new PhoneError('media', '远端素材文件名无效');
      await assertUnlocked();
      await shell('rm', '-f', remote);
      const listed = await shell('ls', '-a', MEDIA_DIR);
      if (listed.split(/\r?\n/).includes(remote.split('/').at(-1))) throw new PhoneError('cleanup', '本次素材删除回读失败');
      await shell('am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${remote}`);
    },
    async push(local, remote) {
      if (!mediaPath.test(remote)) throw new PhoneError('media', '远端素材文件名无效');
      await assertUnlocked();
      await shell('mkdir', '-p', MEDIA_DIR);
      await adb(['push', local, remote], 120_000);
      await shell('am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${remote}`);
    },
  };
}
