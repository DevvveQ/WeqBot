#!/usr/bin/env node
/** 复核远端精确 tag 仍指向受审核的不可变源码提交（签名前、发布前调用，不写远端）。 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function verifyReleaseTag({
  tag,
  sourceCommit,
  repo,
  gh = 'gh',
  run = (args) => JSON.parse(execFileSync(gh, args, { encoding: 'utf8' })),
}) {
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(tag)))
    throw new Error(`发布 tag 无效：${tag}`);
  if (!/^[a-f0-9]{40}$/.test(String(sourceCommit)))
    throw new Error(`sourceCommit 必须是 40 位提交 SHA：${sourceCommit}`);
  if (!/^[^/]+\/[^/]+$/.test(String(repo))) throw new Error(`仓库名无效：${repo}`);
  let ref;
  try {
    ref = run(['api', `repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`]);
  } catch {
    throw new Error(`无法解析发布 tag：${tag}`);
  }
  let object = ref?.object;
  let hops = 0;
  while (object?.type === 'tag') {
    hops += 1;
    if (hops > 4) throw new Error(`tag 解引用层数过多：${tag}`);
    const annotated = run(['api', `repos/${repo}/git/tags/${object.sha}`]);
    object = annotated?.object;
  }
  if (object?.type !== 'commit' || object?.sha !== sourceCommit)
    throw new Error(
      `发布 tag ${tag} 已漂移：当前提交 ${object?.sha ?? '未知'}，期望 ${sourceCommit}`,
    );
  return { tag, sourceCommit };
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const result = verifyReleaseTag({
      tag: option('--tag'),
      sourceCommit: option('--source-commit'),
      repo: option('--repo'),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
