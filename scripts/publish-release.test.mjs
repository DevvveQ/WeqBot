import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  expectedReleaseArchiveNames,
  publishRelease,
  releaseCommands,
  verifyPublishAssets,
  verifyReleaseSums,
} from './publish-release.mjs';
import { RELEASE_TARGETS, targetSpec } from './release-candidate.mjs';
import { writeTarGz, writeZip } from './release-archive.mjs';
import { verifyReleaseTag } from './verify-release-tag.mjs';

const VERSION = '1.2.3';
const TAG = `v${VERSION}`;
const SOURCE = 'b'.repeat(40);
const REPO = 'owner/repo';

function releaseMetadata({ target, variant, version = VERSION, tag = TAG, sourceCommit = SOURCE }) {
  const spec = targetSpec(target);
  return {
    schemaVersion: 1,
    role: 'bot',
    target,
    platform: spec.platform,
    arch: spec.arch,
    tag,
    version,
    sourceCommit,
    variant,
    host: { path: spec.hostName, sha256: 'a'.repeat(64) },
    signature: { path: 'weq-bot.sig', sha256: 'c'.repeat(64), length: 64 },
    native: { addonSha256: 'd'.repeat(64), pin: { tag: 'native', manifestSha256: 'e'.repeat(64) } },
    candidateSha256: 'f'.repeat(64),
    files: [
      { path: 'weq-bot.sig', sha256: 'c'.repeat(64), size: 64, mode: 0o644 },
      { path: spec.hostName, sha256: 'a'.repeat(64), size: 10, mode: 0o755 },
    ],
  };
}

async function writeArchive(file, release) {
  const bytes = Buffer.from(`${JSON.stringify(release, null, 2)}\n`);
  if (release.platform === 'win32') {
    writeZip(file, [{ name: 'weqbot/release.json', data: bytes, mode: 0o644 }]);
  } else {
    await writeTarGz(file, [{ name: 'weqbot/release.json', data: bytes, mode: 0o644 }]);
  }
}

async function createReleaseSet(dir, { version = VERSION, tag = TAG, sourceCommit = SOURCE } = {}) {
  const names = expectedReleaseArchiveNames(version);
  const lines = [];
  for (const name of names) {
    const target = Object.keys(RELEASE_TARGETS).find((candidate) => name.includes(`-${candidate}`));
    const variant = name.includes('-with-node.') ? 'with-node' : 'self-node';
    const release = releaseMetadata({ target, variant, version, tag, sourceCommit });
    const file = join(dir, name);
    await writeArchive(file, release);
    const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
    lines.push(`${digest}  ${name}`);
  }
  writeFileSync(join(dir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);
  return names;
}

function notesFile(dir) {
  const file = join(dir, 'notes.md');
  writeFileSync(file, 'fixture notes\n');
  return file;
}

function assetArgs(args) {
  return args.filter(
    (arg) =>
      arg === 'SHA256SUMS.txt' ||
      arg.endsWith('.tar.gz') ||
      arg.endsWith('.zip') ||
      arg.endsWith('SHA256SUMS.txt'),
  );
}

function makeRun({ exists = false, failOn, repoError, viewError } = {}) {
  const calls = [];
  const run = (args, options) => {
    calls.push({ args, options });
    if (args[0] === 'api' && args[1] === `repos/${REPO}`) {
      if (repoError) throw repoError;
      return '';
    }
    if (args[0] === 'release' && args[1] === 'view') {
      if (viewError) throw viewError;
      if (!exists) throw new Error('release not found');
      return '';
    }
    if (failOn && args[1] === failOn) throw new Error(`mock failure: ${failOn}`);
    return '';
  };
  return { calls, run };
}

test('publishRelease 创建/更新/预发布都上传完整十包 + SHA256SUMS.txt 共 11 件', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-publish-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'release');
  await createReleaseSet(dir);
  const notes = notesFile(base);
  const expectedNames = [...expectedReleaseArchiveNames(VERSION), 'SHA256SUMS.txt'];

  // 创建
  {
    const { calls, run } = makeRun({ exists: false });
    const result = publishRelease({
      repo: REPO,
      tag: TAG,
      version: VERSION,
      sourceCommit: SOURCE,
      assetsDir: dir,
      notesFile: notes,
      run,
    });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].args, ['api', `repos/${REPO}`]);
    assert.deepEqual(calls[1].args, ['release', 'view', TAG, '--repo', REPO]);
    assert.equal(calls[1].options.env.GH_REPO, REPO);
    const create = calls[2].args;
    assert.deepEqual(create.slice(0, 3), ['release', 'create', TAG]);
    assert.ok(create.includes('--verify-tag'));
    assert.ok(create.includes('--repo'));
    assert.ok(create.includes(REPO));
    assert.ok(create.includes('--title'));
    assert.ok(create.includes('--notes-file'));
    const assets = assetArgs(create);
    assert.equal(assets.length, 11);
    for (const name of expectedNames)
      assert.ok(
        assets.some((arg) => arg.endsWith(`/${name}`)),
        `create 缺少 ${name}`,
      );
    assert.equal(result.assets.length, 11);
    assert.ok(result.assets.includes('SHA256SUMS.txt'));
  }

  // 已有 Release 更新
  {
    const { calls, run } = makeRun({ exists: true });
    publishRelease({
      repo: REPO,
      tag: TAG,
      version: VERSION,
      sourceCommit: SOURCE,
      assetsDir: dir,
      notesFile: notes,
      run,
    });
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[0].args, ['api', `repos/${REPO}`]);
    assert.deepEqual(calls[1].args, ['release', 'view', TAG, '--repo', REPO]);
    assert.deepEqual(calls[2].args.slice(0, 3), ['release', 'edit', TAG]);
    assert.ok(calls[2].args.includes('--repo') && calls[2].args.includes(REPO));
    const upload = calls[3].args;
    assert.deepEqual(upload.slice(0, 3), ['release', 'upload', TAG]);
    assert.ok(upload.includes('--clobber'));
    assert.ok(upload.includes('--repo') && upload.includes(REPO));
    const assets = assetArgs(upload);
    assert.equal(assets.length, 11);
    for (const name of expectedNames)
      assert.ok(
        assets.some((arg) => arg.endsWith(`/${name}`)),
        `upload 缺少 ${name}`,
      );
  }

  // 预发布版本
  {
    const preVersion = '1.2.3-beta.1';
    const preTag = `v${preVersion}`;
    const preDir = join(base, 'prerelease');
    await createReleaseSet(preDir, { version: preVersion, tag: preTag });
    for (const exists of [false, true]) {
      const { calls, run } = makeRun({ exists });
      const result = publishRelease({
        repo: REPO,
        tag: preTag,
        version: preVersion,
        sourceCommit: SOURCE,
        assetsDir: preDir,
        notesFile: notes,
        run,
      });
      assert.equal(result.prerelease, true);
      const command = calls.at(-1).args;
      if (exists) {
        assert.equal(calls.length, 4);
        assert.ok(command.includes('--clobber'));
        assert.ok(calls[2].args.includes('--prerelease'));
        assert.ok(calls[2].args.includes(REPO));
      } else {
        assert.equal(calls.length, 3);
        assert.ok(command.includes('--verify-tag'));
        assert.ok(command.includes('--prerelease'));
      }
      assert.ok(command.includes('--repo') && command.includes(REPO));
      assert.equal(assetArgs(command).length, 11);
    }
  }

  // releaseCommands 直接调用也保留 sums
  const commands = releaseCommands({
    repo: REPO,
    tag: TAG,
    version: VERSION,
    assets: ['a.tar.gz', 'SHA256SUMS.txt'],
    notesFile: notes,
    releaseExists: true,
  });
  assert.deepEqual(commands[1], [
    'release',
    'upload',
    TAG,
    'a.tar.gz',
    'SHA256SUMS.txt',
    '--clobber',
    '--repo',
    REPO,
  ]);
  assert.throws(
    () =>
      releaseCommands({
        repo: '../bad',
        tag: TAG,
        version: VERSION,
        assets: ['a'],
        notesFile: notes,
        releaseExists: false,
      }),
    /目标仓库无效/,
  );
});

test('publishRelease 失败分支向上传播且不会继续执行后续 gh 命令', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-publish-fail-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'release');
  await createReleaseSet(dir);
  const notes = notesFile(base);
  const common = {
    repo: REPO,
    tag: TAG,
    version: VERSION,
    sourceCommit: SOURCE,
    assetsDir: dir,
    notesFile: notes,
  };
  {
    const { calls, run } = makeRun({ exists: false, failOn: 'create' });
    assert.throws(() => publishRelease({ ...common, run }), /mock failure: create/);
    assert.equal(calls.length, 3);
  }
  {
    const { calls, run } = makeRun({ exists: true, failOn: 'edit' });
    assert.throws(() => publishRelease({ ...common, run }), /mock failure: edit/);
    assert.equal(calls.length, 3);
  }
  {
    const { calls, run } = makeRun({ exists: true, failOn: 'upload' });
    assert.throws(() => publishRelease({ ...common, run }), /mock failure: upload/);
    assert.equal(calls.length, 4);
  }
  // 仓库确认失败或 Release 查询异常不得进入创建/写入
  {
    const { calls, run } = makeRun({ repoError: new Error('HTTP 500: server error') });
    assert.throws(() => publishRelease({ ...common, run }), /无法确认目标仓库/);
    assert.equal(calls.length, 1);
    assert.equal(
      calls.some((call) => call.args[0] === 'release'),
      false,
    );
  }
  for (const viewError of [
    new Error(
      'Get "https://api.github.com/repos/owner/repo/releases/tags/v1.2.3": connection refused',
    ),
    new Error('fatal: not a git repository (or any of the parent directories): .git'),
  ]) {
    const { calls, run } = makeRun({ viewError });
    assert.throws(() => publishRelease({ ...common, run }), /查询 Release .*失败/);
    assert.equal(calls.length, 2);
    assert.equal(
      calls.some((call) => ['create', 'edit', 'upload'].includes(call.args[1])),
      false,
    );
  }
  // HTTP 404/明确不存在才进入创建
  for (const viewError of [
    new Error('release not found'),
    new Error('HTTP 404: Not Found (HTTP 404)'),
    new Error('Could not find a release of v1.2.3 for owner/repo'),
  ]) {
    const { calls, run } = makeRun({ viewError });
    const result = publishRelease({ ...common, run });
    assert.equal(result.tag, TAG);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2].args.slice(0, 3), ['release', 'create', TAG]);
  }
});

test('发布资产与身份校验拒绝缺失、重复、多余、错版、tag 漂移与源码提交不符', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-publish-reject-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const make = async (name) => {
    const dir = join(base, name);
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dir, { recursive: true });
    await createReleaseSet(dir);
    return dir;
  };
  const notes = notesFile(base);
  let dir = await make('missing');
  unlinkSync(join(dir, 'weqbot-1.2.3-linux-x64.tar.gz'));
  assert.throws(() => verifyReleaseSums(dir), /缺少发布资产/);
  // 删除文件及 sums 行 -> 完整集合缺失
  dir = await make('missing-line');
  unlinkSync(join(dir, 'weqbot-1.2.3-linux-x64.tar.gz'));
  const sumsPath = join(dir, 'SHA256SUMS.txt');
  const lines = readFileSync(sumsPath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => !line.endsWith('weqbot-1.2.3-linux-x64.tar.gz'));
  writeFileSync(sumsPath, `${lines.join('\n')}\n`);
  assert.throws(
    () => verifyPublishAssets({ assetsDir: dir, tag: TAG, version: VERSION, sourceCommit: SOURCE }),
    /完整十包/,
  );
  // 重复资产行
  dir = await make('duplicate');
  {
    const p = join(dir, 'SHA256SUMS.txt');
    const text = readFileSync(p, 'utf8').trim().split('\n');
    writeFileSync(p, `${[...text, text[0]].join('\n')}\n`);
    assert.throws(() => verifyReleaseSums(dir), /重复资产/);
  }
  // 多余文件
  dir = await make('extra');
  writeFileSync(join(dir, 'unexpected.txt'), 'x\n');
  assert.throws(() => verifyReleaseSums(dir), /未列入/);
  // 多余/错版资产名在图片外额外条目
  dir = await make('wrong-version');
  assert.throws(
    () =>
      verifyPublishAssets({
        assetsDir: dir,
        tag: 'v1.2.4',
        version: '1.2.4',
        sourceCommit: SOURCE,
      }),
    /完整十包/,
  );
  // tag 与 version 不一致
  dir = await make('tag-drift');
  assert.throws(
    () =>
      verifyPublishAssets({
        assetsDir: dir,
        tag: 'v1.2.4',
        version: VERSION,
        sourceCommit: SOURCE,
      }),
    /tag 与 version 不一致/,
  );
  assert.throws(
    () =>
      verifyPublishAssets({
        assetsDir: dir,
        tag: TAG,
        version: VERSION,
        sourceCommit: 'c'.repeat(40),
      }),
    /sourceCommit/,
  );
  // release.json sourceCommit 与当前提交不符
  const badDir = await make('bad-source');
  const badName = 'weqbot-1.2.3-linux-x64.tar.gz';
  const badRelease = releaseMetadata({
    target: 'linux-x64',
    variant: 'self-node',
    sourceCommit: 'c'.repeat(40),
  });
  await writeArchive(join(badDir, badName), badRelease);
  {
    const p = join(badDir, 'SHA256SUMS.txt');
    const updated = readFileSync(p, 'utf8')
      .trim()
      .split('\n')
      .map((line) =>
        line.endsWith(badName)
          ? `${createHash('sha256')
              .update(readFileSync(join(badDir, badName)))
              .digest('hex')}  ${badName}`
          : line,
      );
    writeFileSync(p, `${updated.join('\n')}\n`);
  }
  assert.throws(
    () =>
      verifyPublishAssets({ assetsDir: badDir, tag: TAG, version: VERSION, sourceCommit: SOURCE }),
    /sourceCommit/,
  );
  // 缺 SHA256SUMS.txt
  dir = await make('no-sums');
  unlinkSync(join(dir, 'SHA256SUMS.txt'));
  assert.throws(
    () =>
      publishRelease({
        repo: REPO,
        tag: TAG,
        version: VERSION,
        sourceCommit: SOURCE,
        assetsDir: dir,
        notesFile: notes,
        run: () => {
          throw new Error('不应调用 gh');
        },
      }),
    /缺少/,
  );
});

test('无 .git 的发布工作根目录：CLI 显式绑定仓库并离线验证创建/更新/预发布/错误停止与 11 件参数', {
  skip: process.platform === 'win32',
}, async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-publish-layout-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'runner');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  assert.equal(existsSync(join(root, '.git')), false);
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  cpSync(join(repoRoot, 'scripts'), join(root, '.tools', 'scripts'), { recursive: true });
  mkdirSync(join(root, '.tools', 'packages', 'node', 'src'), { recursive: true });
  cpSync(
    join(repoRoot, 'packages', 'node', 'src', 'host-keys.json'),
    join(root, '.tools', 'packages', 'node', 'src', 'host-keys.json'),
  );
  const bin = join(base, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(base, 'gh-calls.jsonl');
  const fakeGh = join(bin, 'gh');
  writeFileSync(
    fakeGh,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, cwd: process.cwd(), ghRepo: process.env.GH_REPO }) + '\\n');
const mode = process.env.FAKE_GH_MODE || 'create';
if (args[0] === 'api' && args[1] && args[1].startsWith('repos/')) {
  if (mode === 'repo-fail') {
    process.stderr.write('gh: HTTP 500: server error\\n');
    process.exit(1);
  }
  process.exit(0);
}
if (args[0] === 'release' && args[1] === 'view') {
  if (mode === 'view-fail') {
    process.stderr.write('error connecting to api.github.com: connection refused\\n');
    process.exit(1);
  }
  if (mode === 'update' || mode === 'upload-fail') process.exit(0);
  process.stderr.write('release not found\\n');
  process.exit(1);
}
if (mode === 'upload-fail' && args[1] === 'upload') {
  process.stderr.write('mock upload failed\\n');
  process.exit(1);
}
if (mode === 'create-fail' && args[1] === 'create') {
  process.stderr.write('mock create failed\\n');
  process.exit(1);
}
process.exit(0);
`,
  );
  chmodSync(fakeGh, 0o755);
  const releaseDir = join(base, 'release');
  mkdirSync(releaseDir, { recursive: true });
  await createReleaseSet(releaseDir);
  const notes = notesFile(base);
  const runCli = (mode, { dir = releaseDir, version = VERSION, tag = TAG } = {}) => {
    if (existsSync(log)) rmSync(log);
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      GH_TOKEN: 'offline-placeholder',
      GH_REPO: REPO,
      FAKE_GH_LOG: log,
      FAKE_GH_MODE: mode,
    };
    const readCalls = () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
    try {
      execFileSync(
        process.execPath,
        [
          join(root, '.tools', 'scripts', 'publish-release.mjs'),
          '--repo',
          REPO,
          '--tag',
          tag,
          '--version',
          version,
          '--source-commit',
          SOURCE,
          '--assets-dir',
          dir,
          '--notes-file',
          notes,
        ],
        { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      return { ok: true, calls: readCalls() };
    } catch (error) {
      return { ok: false, error, calls: readCalls() };
    }
  };

  // 创建：根目录无 .git，仓库确认/查询/创建全部显式绑定 + 11 件
  const created = runCli('create');
  assert.equal(created.ok, true, String(created.error?.stderr ?? ''));
  assert.equal(created.calls.length, 3);
  assert.equal(created.calls[0].cwd, root);
  assert.equal(created.calls[0].ghRepo, REPO);
  assert.deepEqual(created.calls[0].args, ['api', `repos/${REPO}`]);
  assert.deepEqual(created.calls[1].args, ['release', 'view', TAG, '--repo', REPO]);
  const create = created.calls[2].args;
  assert.deepEqual(create.slice(0, 3), ['release', 'create', TAG]);
  assert.ok(create.includes('--repo') && create.includes(REPO));
  assert.equal(assetArgs(create).length, 11);

  // 更新：edit + upload 都带 repo 与 11 件
  const updated = runCli('update');
  assert.equal(updated.ok, true, String(updated.error?.stderr ?? ''));
  assert.equal(updated.calls.length, 4);
  assert.ok(updated.calls[2].args.includes(REPO));
  const upload = updated.calls[3].args;
  assert.deepEqual(upload.slice(0, 3), ['release', 'upload', TAG]);
  assert.ok(upload.includes('--clobber') && upload.includes('--repo') && upload.includes(REPO));
  assert.equal(assetArgs(upload).length, 11);

  // 预发布
  const preVersion = '1.2.3-beta.1';
  const preTag = `v${preVersion}`;
  const preDir = join(base, 'pre-release');
  mkdirSync(preDir, { recursive: true });
  await createReleaseSet(preDir, { version: preVersion, tag: preTag });
  const pre = runCli('create', { dir: preDir, version: preVersion, tag: preTag });
  assert.equal(pre.ok, true, String(pre.error?.stderr ?? ''));
  assert.ok(pre.calls[2].args.includes('--prerelease'));
  assert.equal(assetArgs(pre.calls[2].args).length, 11);

  // 仓库确认失败：只有 api 查询，绝不进入 release 请求
  const repoFail = runCli('repo-fail');
  assert.equal(repoFail.ok, false);
  assert.equal(repoFail.calls.length, 1);
  assert.equal(repoFail.calls[0].args[0], 'api');

  // 查询失败：只查询仓库与 view，不创建/写入
  const viewFail = runCli('view-fail');
  assert.equal(viewFail.ok, false);
  assert.equal(viewFail.calls.length, 2);
  assert.equal(
    viewFail.calls.some((call) => ['create', 'edit', 'upload'].includes(call.args[1])),
    false,
  );

  // 创建/上传失败向上传播
  const createFail = runCli('create-fail');
  assert.equal(createFail.ok, false);
  assert.equal(createFail.calls.length, 3);
  const uploadFail = runCli('upload-fail');
  assert.equal(uploadFail.ok, false);
  assert.equal(uploadFail.calls.length, 4);
  assert.equal(uploadFail.calls[3].args[1], 'upload');
});

test('verifyReleaseTag 接受轻量/附注 tag 指向精确提交并拒绝 tag 漂移', () => {
  const tag = TAG;
  const commit = SOURCE;
  let calls = [];
  const runLight = (args) => {
    calls.push(args);
    return { object: { type: 'commit', sha: commit } };
  };
  assert.deepEqual(
    verifyReleaseTag({ tag, sourceCommit: commit, repo: 'owner/repo', run: runLight }),
    {
      tag,
      sourceCommit: commit,
    },
  );
  assert.equal(calls.length, 1);
  calls = [];
  const runAnnotated = (args) => {
    calls.push(args);
    if (args[1].includes('/git/ref/tags/')) return { object: { type: 'tag', sha: '1'.repeat(40) } };
    return { object: { type: 'commit', sha: commit } };
  };
  assert.equal(
    verifyReleaseTag({ tag, sourceCommit: commit, repo: 'owner/repo', run: runAnnotated })
      .sourceCommit,
    commit,
  );
  assert.equal(calls.length, 2);
  assert.throws(
    () =>
      verifyReleaseTag({
        tag,
        sourceCommit: commit,
        repo: 'owner/repo',
        run: () => ({ object: { type: 'commit', sha: '9'.repeat(40) } }),
      }),
    /已漂移/,
  );
  assert.throws(
    () =>
      verifyReleaseTag({
        tag,
        sourceCommit: commit,
        repo: 'owner/repo',
        run: () => {
          throw new Error('not found');
        },
      }),
    /无法解析发布 tag/,
  );
  assert.throws(
    () => verifyReleaseTag({ tag, sourceCommit: 'not-a-sha', repo: 'owner/repo', run: runLight }),
    /40 位/,
  );
});
