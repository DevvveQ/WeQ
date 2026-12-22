import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planFromGit } from './release-control.mjs';
import { lintChangelogSection, prepareStableRelease } from './release-prepare.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function writePkg(dir, rel, name, version) {
  const full = join(dir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, `${JSON.stringify({ name, version }, null, 2)}\n`);
}

function initFixtureRepo(initialVersion = '2.8.4') {
  const dir = mkdtempSync(join(tmpdir(), 'weq-release-control-'));
  git(dir, ['init', '-b', 'dev']);
  writePkg(dir, 'package.json', 'weq', initialVersion);
  writePkg(dir, 'apps/desktop/package.json', '@weq/desktop', initialVersion);
  writePkg(dir, 'packages/service/package.json', '@weq/service', initialVersion);
  writeFileSync(
    join(dir, 'CHANGELOG.md'),
    '# Changelog\n\n## Unreleased - 进行中\n\n## 2.8.5 - 2026-12-14\n\n### 小幅改进\n\n- **测试**：补齐版本校验。\n',
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  const initSha = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['branch', 'main', initSha]);
  git(dir, ['update-ref', 'refs/remotes/origin/dev', initSha]);
  git(dir, ['update-ref', 'refs/remotes/origin/main', initSha]);
  return dir;
}

test('planFromGit: 正式版在 dev 升版本号后经 PR merge 合入 main 应通过', () => {
  const dir = initFixtureRepo('2.8.4');
  try {
    // 模拟在 dev 升版本号到 2.8.5
    prepareStableRelease({ repoRoot: dir, rawVersion: '2.8.5', branch: 'dev' });
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'chore(release): v2.8.5']);
    const devSha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['update-ref', 'refs/remotes/origin/dev', devSha]);

    // 模拟 main 上有一个非版本提交，然后用 PR merge commit 把 dev 合入 main
    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'README.md'), 'main note\n');
    git(dir, ['add', 'README.md']);
    git(dir, ['commit', '-m', 'docs: main note']);
    git(dir, ['merge', '--no-ff', 'dev', '-m', 'Merge pull request #200 from DevvveQ/dev']);
    const mainSha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['update-ref', 'refs/remotes/origin/main', mainSha]);
    git(dir, ['tag', 'v2.8.5', mainSha]);

    const plan = planFromGit('v2.8.5', { cwd: dir });
    assert.equal(plan.version, '2.8.5');
    assert.equal(plan.prerelease, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planFromGit: 仅在 main 上单独改版本号发正式版应被拦截', () => {
  const dir = initFixtureRepo('2.8.4');
  try {
    // dev 仍停留在 2.8.4，直接在 main 上改版本号并打 v2.8.5
    git(dir, ['checkout', 'main']);
    writePkg(dir, 'package.json', 'weq', '2.8.5');
    writePkg(dir, 'apps/desktop/package.json', '@weq/desktop', '2.8.5');
    writePkg(dir, 'packages/service/package.json', '@weq/service', '2.8.5');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'chore(release): v2.8.5']);
    const mainSha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['update-ref', 'refs/remotes/origin/main', mainSha]);
    git(dir, ['tag', 'v2.8.5', mainSha]);

    assert.throws(() => planFromGit('v2.8.5', { cwd: dir }), /版本号尚未落入 dev 分支/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planFromGit: 正式版忘记改 package.json 版本号应被拦截', () => {
  const dir = initFixtureRepo('2.8.4');
  try {
    git(dir, ['checkout', 'main']);
    const mainSha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['tag', 'v2.8.5', mainSha]);

    assert.throws(() => planFromGit('v2.8.5', { cwd: dir }), /源码版本号未对齐/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planFromGit: dev 上的 beta 预发布标签不要求修改源码版本号', () => {
  const dir = initFixtureRepo('2.8.4');
  try {
    const devSha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['tag', 'v2.8.5-beta.1', devSha]);

    const plan = planFromGit('v2.8.5-beta.1', { cwd: dir });
    assert.equal(plan.version, '2.8.5-beta.1');
    assert.equal(plan.prerelease, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lintChangelogSection: 干净章节无告警，常见问题仅返回提示且不阻断发版', () => {
  const clean = [
    '### 轻快一点',
    '',
    '- **设备来源**：气泡显示发送端和渠道，支持手动标注。',
    '- **浮层层级**：浮窗内打开的预览不再被父窗压住。',
    '',
    '**变更规模**：这是一次规模适中的更新。',
  ].join('\n');
  assert.deepEqual(lintChangelogSection(clean), []);

  const messy = [
    '- 漏掉加粗前缀的一条改动。',
    '',
    '- **旧版样式**：为 `index.css` 的 `--weq-chat-bg` 补齐回退，支持查看图片、视频、封面、闪照和相册；同时修复另一件完全无关的问题，顺带把这句话写得很长超过五十二个字符上限。',
  ].join('\n');
  const warnings = lintChangelogSection(messy);
  assert.ok(warnings.some((item) => item.includes('空行')));
  assert.ok(warnings.some((item) => item.includes('前缀')));
  assert.ok(warnings.some((item) => item.includes('偏长')));
  assert.ok(warnings.some((item) => item.includes('分号')));
  assert.ok(warnings.some((item) => item.includes('顿号')));
  assert.ok(warnings.some((item) => item.includes('内部实现标识')));

  const manyBullets = Array.from({ length: 35 }, (_, idx) => `- **项目${idx}**：调整界面。`).join(
    '\n',
  );
  const rawChangelog = [
    '## 2.9.0 - 2026-12-23',
    '',
    manyBullets,
    '',
    '## 2.8.7 - 2026-12-20',
    '',
    '- **旧版**：一条。',
  ].join('\n');
  const countWarnings = lintChangelogSection(manyBullets, {
    rawChangelog,
    targetVersion: '2.9.0',
  });
  assert.ok(countWarnings.some((item) => item.includes('高于近期版本')));

  const dir = initFixtureRepo('2.8.4');
  try {
    writeFileSync(join(dir, 'CHANGELOG.md'), `# Changelog\n\n## 2.8.5 - 2026-12-14\n\n${messy}\n`);
    const res = prepareStableRelease({
      repoRoot: dir,
      rawVersion: '2.8.5',
      branch: 'dev',
      dryRun: true,
    });
    assert.equal(res.changed.length, 3);
    assert.ok(res.changelogWarnings.length >= 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareStableRelease: 拦截非 dev 分支、预发布版本和缺失的 changelog', () => {
  const dir = initFixtureRepo('2.8.4');
  try {
    assert.throws(
      () => prepareStableRelease({ repoRoot: dir, rawVersion: '2.8.5', branch: 'main' }),
      /只能在 dev 分支修改/,
    );
    assert.throws(
      () => prepareStableRelease({ repoRoot: dir, rawVersion: '2.8.6-beta.1', branch: 'dev' }),
      /预发布版本/,
    );
    assert.throws(
      () => prepareStableRelease({ repoRoot: dir, rawVersion: '2.8.6', branch: 'dev' }),
      /CHANGELOG\.md 中尚未找到 2\.8\.6/,
    );
    const res = prepareStableRelease({
      repoRoot: dir,
      rawVersion: '2.8.6',
      branch: 'dev',
      skipChangelog: true,
      dryRun: true,
    });
    assert.equal(res.changed.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
