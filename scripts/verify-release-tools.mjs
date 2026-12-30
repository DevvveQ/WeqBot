#!/usr/bin/env node
/** 验证纯 Node 归档工具在当前 runner（含 Windows）可创建/解压 tar.gz 与 zip 并保留 hidden/执行位。 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractZip,
  extractTarGzSync,
  packDirectoryTarGz,
  packDirectoryZip,
  sha256File,
} from './release-archive.mjs';

const work = mkdtempSync(join(tmpdir(), 'weqbot-release-tools-'));
try {
  const source = join(work, 'source');
  mkdirSync(join(source, 'sub'), { recursive: true });
  writeFileSync(join(source, '.hidden'), 'hidden\n');
  writeFileSync(join(source, 'run.sh'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(source, 'run.sh'), 0o755);
  writeFileSync(join(source, 'sub', 'data.txt'), 'data\n');
  for (const kind of ['tar', 'zip']) {
    const archive = join(work, `test.${kind === 'tar' ? 'tar.gz' : 'zip'}`);
    if (kind === 'tar') await packDirectoryTarGz(source, archive, { top: 'weqbot' });
    else packDirectoryZip(source, archive, { top: 'weqbot' });
    const out = join(work, `out-${kind}`);
    if (kind === 'tar') extractTarGzSync(archive, out);
    else extractZip(archive, out);
    if (readFileSync(join(out, 'weqbot/.hidden'), 'utf8') !== 'hidden\n')
      throw new Error(`${kind} 往返丢失 hidden 文件`);
    if (readFileSync(join(out, 'weqbot/sub/data.txt'), 'utf8') !== 'data\n')
      throw new Error(`${kind} 往返内容不符`);
    if (process.platform !== 'win32' && !(statSync(join(out, 'weqbot/run.sh')).mode & 0o111))
      throw new Error(`${kind} 往返丢失执行位`);
    const repeat = join(work, `repeat.${kind === 'tar' ? 'tar.gz' : 'zip'}`);
    if (kind === 'tar') await packDirectoryTarGz(source, repeat, { top: 'weqbot' });
    else packDirectoryZip(source, repeat, { top: 'weqbot' });
    if (sha256File(archive) !== sha256File(repeat)) throw new Error(`${kind} 归档不是确定性的`);
  }
  process.stdout.write(
    'release archive tools ok (tar.gz + zip, hidden files, exec bits, deterministic)\n',
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
