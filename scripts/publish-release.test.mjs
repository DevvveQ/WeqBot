import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

function makeRun({ exists = false, failOn } = {}) {
  const calls = [];
  const run = (args, options) => {
    calls.push({ args, options });
    if (args[0] === 'release' && args[1] === 'view' && !exists) throw new Error('not found');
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
      tag: TAG,
      version: VERSION,
      sourceCommit: SOURCE,
      assetsDir: dir,
      notesFile: notes,
      run,
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, ['release', 'view', TAG]);
    const create = calls[1].args;
    assert.deepEqual(create.slice(0, 3), ['release', 'create', TAG]);
    assert.ok(create.includes('--verify-tag'));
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
      tag: TAG,
      version: VERSION,
      sourceCommit: SOURCE,
      assetsDir: dir,
      notesFile: notes,
      run,
    });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].args, ['release', 'view', TAG]);
    assert.deepEqual(calls[1].args.slice(0, 3), ['release', 'edit', TAG]);
    const upload = calls[2].args;
    assert.deepEqual(upload.slice(0, 3), ['release', 'upload', TAG]);
    assert.ok(upload.includes('--clobber'));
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
        assert.ok(command.includes('--clobber'));
        assert.ok(calls[1].args.includes('--prerelease'));
      } else {
        assert.ok(command.includes('--verify-tag'));
        assert.ok(command.includes('--prerelease'));
      }
      assert.equal(assetArgs(command).length, 11);
    }
  }

  // releaseCommands 直接调用也保留 sums
  const commands = releaseCommands({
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
  ]);
});

test('publishRelease 失败分支向上传播且不会继续执行后续 gh 命令', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-publish-fail-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'release');
  await createReleaseSet(dir);
  const notes = notesFile(base);
  const common = {
    tag: TAG,
    version: VERSION,
    sourceCommit: SOURCE,
    assetsDir: dir,
    notesFile: notes,
  };
  {
    const { calls, run } = makeRun({ exists: false, failOn: 'create' });
    assert.throws(() => publishRelease({ ...common, run }), /mock failure: create/);
    assert.equal(calls.length, 2);
  }
  {
    const { calls, run } = makeRun({ exists: true, failOn: 'edit' });
    assert.throws(() => publishRelease({ ...common, run }), /mock failure: edit/);
    assert.equal(calls.length, 2);
  }
  {
    const { calls, run } = makeRun({ exists: true, failOn: 'upload' });
    assert.throws(() => publishRelease({ ...common, run }), /mock failure: upload/);
    assert.equal(calls.length, 3);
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
