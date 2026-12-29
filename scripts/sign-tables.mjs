#!/usr/bin/env node
/**
 * 从 A 的五份完整表生成 / 核验 `packages/protocol/src/sign-builtin-tables.ts`。
 *
 * 用法：
 *   node --import tsx scripts/sign-tables.mjs generate [A_dir]
 *   node --import tsx scripts/sign-tables.mjs check [A_dir]
 *
 * 默认 A_dir 为仓库同级 `../WeQ-dyn-sign-plan/handoff/A`，也可用环境变量
 * `WEQ_SIGN_TABLES_DIR` 或位置参数覆盖。生成结果完全确定，可按字节重复核验；
 * 只读 A 的元数据，不使用真实账号 / 密钥 / 生产配置。
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = ['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'];
const OUTPUT = join(ROOT, 'packages/protocol/src/sign-builtin-tables.ts');
const DEFAULT_A_DIR =
  process.env.WEQ_SIGN_TABLES_DIR ?? resolve(ROOT, '..', 'WeQ-dyn-sign-plan', 'handoff', 'A');

function fail(message) {
  throw new Error(`[sign-tables] ${message}`);
}

function requireOk(ok, label) {
  if (!ok) fail(label);
}

function utf8Compare(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function validateTable(data, target, file) {
  requireOk(data && typeof data === 'object' && !Array.isArray(data), `${file}: 顶层须为对象`);
  requireOk(data.schemaVersion === 1, `${file}: schemaVersion 须为数字 1`);
  requireOk(data.target === target, `${file}: target 不符`);
  requireOk(
    typeof data.wrapperSha256 === 'string' && /^[a-f0-9]{64}$/.test(data.wrapperSha256),
    `${file}: wrapperSha256 非法`,
  );
  for (const field of ['qqVersion', 'source', 'extractedAt', 'extractorCommit']) {
    requireOk(
      typeof data[field] === 'string' && data[field].trim() !== '',
      `${file}: 缺少 ${field}`,
    );
  }
  requireOk(
    typeof data.assetSha256 === 'string' && /^[a-f0-9]{64}$/.test(data.assetSha256),
    `${file}: assetSha256 非法`,
  );
  const seen = new Set();
  for (const key of ['mode2', 'mode3']) {
    const rows = data[key];
    requireOk(Array.isArray(rows), `${file}: ${key} 须为数组`);
    for (const value of rows) {
      requireOk(
        typeof value === 'string' &&
          value.length > 0 &&
          value.trim() === value &&
          !hasControlChar(value),
        `${file}: ${key} 含无效命令`,
      );
    }
    const sorted = [...rows].sort(utf8Compare);
    requireOk(
      rows.every((item, index) => item === sorted[index]) && new Set(rows).size === rows.length,
      `${file}: ${key} 有重复或未按 UTF-8 字节升序`,
    );
    for (const value of rows) {
      requireOk(!seen.has(value), `${file}: 模式冲突 ${value}`);
      seen.add(value);
    }
  }
  requireOk(data.mode2.length + data.mode3.length > 0, `${file}: 空表`);
  if (target.startsWith('linux-'))
    requireOk(data.mode2.length === 0, `${file}: Linux mode2 须为空`);
}

function quote(value) {
  if (typeof value !== 'string') return JSON.stringify(value);
  const inner = JSON.stringify(value).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'");
  return `'${inner}'`;
}

function hasControlChar(value) {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function renderTable(target, data) {
  const extras = Object.keys(data)
    .filter((key) => !['schemaVersion', 'target', 'wrapperSha256', 'mode2', 'mode3'].includes(key))
    .sort();
  const lines = [];
  lines.push(`  '${target}': {`);
  lines.push(`    schemaVersion: 1,`);
  lines.push(`    target: '${target}',`);
  lines.push(`    wrapperSha256: '${data.wrapperSha256}',`);
  for (const key of ['mode2', 'mode3']) {
    const rows = data[key];
    if (rows.length === 0) {
      lines.push(`    ${key}: [],`);
    } else {
      lines.push(`    ${key}: [`);
      for (const value of rows) lines.push(`      ${quote(value)},`);
      lines.push(`    ],`);
    }
  }
  for (const key of extras) {
    const value = data[key];
    if (value === undefined || typeof value === 'function') continue;
    const keyText = /^[A-Za-z_$][\w$]*$/.test(key) ? key : quote(key);
    const line = `    ${keyText}: ${quote(value)},`;
    if (line.length > 100 && typeof value === 'string') {
      lines.push(`    ${keyText}:`);
      lines.push(`      ${quote(value)},`);
    } else {
      lines.push(line);
    }
  }
  lines.push(`  },`);
  return lines.join('\n');
}

function render(tables) {
  const body = TARGETS.map((target) => renderTable(target, tables[target])).join('\n');
  return `/**
 * 五端内置完整回退表（由 \`scripts/sign-tables.mjs generate\` 从 handoff/A 离线生成）。
 *
 * 这是「未激活精确匹配扫描表」时的同端内置全表；不要手工编辑，修改请重新运行：
 *   node --import tsx scripts/sign-tables.mjs generate [A_dir]
 * 并核验：
 *   node --import tsx scripts/sign-tables.mjs check [A_dir]
 *
 * 生成只包含命令分类与可追溯元数据（qqVersion / source / assetSha256 /
 * extractedAt / extractorCommit 等），不包含任何真实账号、密钥或签名实现。
 */
import type { SignTableSource, SignTarget } from './sign-types';

export const BUILTIN_SIGN_TABLE_SOURCES = {
${body}
} as const satisfies Readonly<Record<SignTarget, SignTableSource>>;
`;
}

function readTables(dir) {
  const tables = {};
  for (const target of TARGETS) {
    const file = join(dir, `${target}.json`);
    requireOk(existsSync(file), `缺少 A 表：${file}`);
    let data;
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      fail(`${file}: JSON 解析失败 ${error.message}`);
    }
    validateTable(data, target, file);
    tables[target] = data;
  }
  return tables;
}

function loadBaselineRules(rev) {
  const source = execFileSync('git', ['show', `${rev}:packages/protocol/src/sign-policy.ts`], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const marker = 'export const SIGN_RULES = ';
  const start = source.indexOf(marker);
  const end = source.indexOf('} as const satisfies', start);
  if (start < 0 || end < 0) fail(`无法从基线 ${rev} 解析 SIGN_RULES`);
  const objectText = `${source.slice(start + marker.length, end)}}`;
  return new Function(`return (${objectText})`)();
}

function oldNeedSign(rule, platform) {
  if (typeof rule === 'object') {
    if (platform === 'win32') return rule.win32;
    if (platform === 'darwin') return rule.darwin;
    return rule.linux;
  }
  if (rule === 'all') return true;
  if (rule === 'none') return false;
  if (rule === 'non-linux') return platform !== 'linux';
  return platform !== 'darwin';
}

function oldTables(rev) {
  const rules = loadBaselineRules(rev);
  const result = {};
  for (const target of TARGETS) {
    const platform = target.startsWith('win32')
      ? 'win32'
      : target.startsWith('darwin')
        ? 'darwin'
        : 'linux';
    const mode2 = [];
    const mode3 = [];
    for (const [command, rule] of Object.entries(rules)) {
      if (!oldNeedSign(rule.sign, platform)) continue;
      const mode = platform !== 'linux' && rule.mode2 ? 2 : 3;
      (mode === 2 ? mode2 : mode3).push(command);
    }
    const cmp = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
    result[target] = { mode2: mode2.sort(cmp), mode3: mode3.sort(cmp) };
  }
  return result;
}

function diffText(oldTable, newTable, registered) {
  const oldMode = new Map([
    ...oldTable.mode2.map((cmd) => [cmd, 2]),
    ...oldTable.mode3.map((cmd) => [cmd, 3]),
  ]);
  const newMode = new Map([
    ...newTable.mode2.map((cmd) => [cmd, 2]),
    ...newTable.mode3.map((cmd) => [cmd, 3]),
  ]);
  const all = [...new Set([...oldMode.keys(), ...newMode.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );
  const added = [];
  const removed = [];
  const changed = [];
  const unregistered = [];
  for (const cmd of all) {
    const before = oldMode.get(cmd);
    const after = newMode.get(cmd);
    if (before === undefined && after !== undefined) added.push([cmd, after]);
    else if (before !== undefined && after === undefined) removed.push([cmd, before]);
    else if (before !== after) changed.push([cmd, before, after]);
    if (after !== undefined && !registered.has(cmd)) unregistered.push([cmd, after]);
  }
  const lines = [];
  lines.push(
    `旧: mode2=${oldTable.mode2.length} mode3=${oldTable.mode3.length} 合计=${oldMode.size}`,
  );
  lines.push(
    `新: mode2=${newTable.mode2.length} mode3=${newTable.mode3.length} 合计=${newMode.size}`,
  );
  lines.push(
    `新增（仅新表）(${added.length}): ${added.map(([c, m]) => `${c} [mode${m}]`).join(', ') || '无'}`,
  );
  lines.push(
    `移除（仅旧表）(${removed.length}): ${removed.map(([c, m]) => `${c} [旧mode${m}]`).join(', ') || '无'}`,
  );
  lines.push(
    `换 mode (${changed.length}): ${changed.map(([c, b, a]) => `${c} [${b}->${a}]`).join(', ') || '无'}`,
  );
  lines.push(
    `新表命中但未注册 (${unregistered.length}): ${unregistered.map(([c, m]) => `${c} [mode${m}]`).join(', ') || '无'}`,
  );
  return lines.join('\n');
}

async function runDiff(rev) {
  const oldAll = oldTables(rev);
  const { BUILTIN_SIGN_TABLE_SOURCES } = await import(
    `${new URL(`../packages/protocol/src/sign-builtin-tables.ts?t=${Date.now()}`, import.meta.url).href}`
  );
  const { SIGN_REGISTRATIONS } = await import(
    `${new URL('../packages/protocol/src/sign-registration.ts', import.meta.url).href}`
  );
  const registered = new Set(Object.keys(SIGN_REGISTRATIONS));
  for (const target of TARGETS) {
    process.stdout.write(`\n=== ${target} ===\n`);
    process.stdout.write(
      `${diffText(oldAll[target], BUILTIN_SIGN_TABLE_SOURCES[target], registered)}\n`,
    );
  }
}

const [command = 'check', dirArg] = process.argv.slice(2);

if (command === 'diff') {
  const rev = dirArg ?? '31ca14a';
  await runDiff(rev);
  process.exit(0);
}

const sourceDir = resolve(dirArg ?? DEFAULT_A_DIR);
if (command !== 'generate' && command !== 'check') {
  fail(`未知命令 ${command}（只支持 generate / check / diff）`);
}
if (!existsSync(sourceDir)) {
  fail(`A 目录不存在：${sourceDir}（真实表未齐，不能生成/核验内置表）`);
}
const generated = render(readTables(sourceDir));

if (command === 'generate') {
  writeFileSync(OUTPUT, generated, 'utf8');
  const tables = readTables(sourceDir);
  for (const target of TARGETS) {
    process.stdout.write(
      `${target}: mode2=${tables[target].mode2.length} mode3=${tables[target].mode3.length}\n`,
    );
  }
  process.stdout.write(`已生成 ${OUTPUT}\n`);
} else {
  const current = readFileSync(OUTPUT, 'utf8');
  if (current !== generated) {
    fail('sign-builtin-tables.ts 与 A 表不一致，请重新运行 generate 并复核差异');
  }
  process.stdout.write('内置五端表与 A 源逐字节一致。\n');
}
