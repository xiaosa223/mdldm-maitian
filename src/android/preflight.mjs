import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { phone, PhoneError } from './adb.mjs';

const configPath = process.env.MAITIAN_CONFIG || fileURLToPath(new URL('../../config.json', import.meta.url));
try {
  const config = JSON.parse(fs.readFileSync(path.resolve(configPath), 'utf8'));
  const { width, height, ime } = await phone(config.android || {}).preflight();
  console.log(JSON.stringify({ ok: true, adb: 'device', unlocked: true, width, height, ime }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, step: error instanceof PhoneError ? error.code : 'config', diagnosis: error instanceof PhoneError ? error.message : '配置文件缺失、无法读取或格式错误' }));
  process.exitCode = 1;
}
