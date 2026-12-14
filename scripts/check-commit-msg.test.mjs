import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCommitMessage } from './check-commit-msg.mjs';

test('允许使用 GitHub 英文关闭关键字的提交', () => {
  const result = validateCommitMessage(
    'fix(update): 启用防缓存刷新\n\n修复 #146 的更新索引缓存问题。\n\nclose #146\n',
  );
  assert.deepEqual(result, { ok: true, missingClosingIssues: [] });
});

test('允许仅写 close/fixes/resolves 的提交', () => {
  assert.equal(validateCommitMessage('fix(chat): 修正提示\n\nFixes #42\n').ok, true);
  assert.equal(validateCommitMessage('fix(chat): 修正提示\n\nCloses DevvveQ/WeQ#42\n').ok, true);
  assert.equal(validateCommitMessage('fix(chat): 修正提示\n\nresolves: #42\n').ok, true);
});

test('拦截仅写中文修复措辞而缺少英文关闭关键字的提交', () => {
  const result = validateCommitMessage(
    'fix(update): 为应用更新索引启用防缓存刷新\n\n修复 #146：\n- 绕过镜像缓存\n',
  );
  assert.deepEqual(result, { ok: false, missingClosingIssues: ['146'] });
});

test('多编号漏写时仅报告未配对的编号', () => {
  const result = validateCommitMessage(
    'fix(update): 批量修复\n\n修复 #146，解决 #147\n\nclose #146\n',
  );
  assert.deepEqual(result, { ok: false, missingClosingIssues: ['147'] });
});

test('放行显式背景关联、普通提及与 Merge/Revert 提交', () => {
  assert.equal(validateCommitMessage('chore(docs): 补充说明\n\n关联 #146\n').ok, true);
  assert.equal(validateCommitMessage('chore(release): 核对 #146 的发布状态\n').ok, true);
  assert.equal(validateCommitMessage('Merge branch dev into main (修复 #146)\n').ok, true);
  assert.equal(validateCommitMessage('Revert "修复 #146"\n').ok, true);
});

test('忽略 Git 注释行与裁剪线以下内容', () => {
  const result = validateCommitMessage(
    [
      'chore(docs): 调整排版',
      '# 修复 #146 仅在注释中',
      '# ------------------------ >8 ------------------------',
      '修复 #999 在 diff 预览中',
    ].join('\n'),
  );
  assert.deepEqual(result, { ok: true, missingClosingIssues: [] });
});
