// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyMcpResponseBudget,
  clearMcpSpillFiles,
  type SpilledMcpResponse,
} from '../src/main/mcp/response_budget';
import { createHeavyQueryLimiter, runHeavyMcpQuery } from '../src/main/mcp/heavy_query_guard';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempSpillDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'weq-mcp-budget-test-'));
  tempDirs.push(dir);
  return dir;
}

describe('MCP response budget & spill-to-file', () => {
  it('returns payload verbatim when within budget', async () => {
    const payload = { count: 2, hasMore: false, messages: [{ text: 'hello' }, { text: 'world' }] };
    const result = await applyMcpResponseBudget('get_messages', payload, { maxChars: 10_000 });
    expect(result).toBe(payload);
  });

  it('spills oversized array payloads to private 0o600 file while preserving top-level cursors', async () => {
    const spillDir = await makeTempSpillDir();
    const messages = Array.from({ length: 400 }, (_, i) => ({
      time: `2026-12-13 10:${String(i % 60).padStart(2, '0')}:00`,
      sender: `成员${i}`,
      text: `测试消息内容 ${i} `.repeat(12),
    }));
    const payload = {
      kind: 'group',
      conv: '123456',
      count: messages.length,
      hasMore: true,
      nextBefore: 'cursor_abc_999',
      messages,
    };

    const out = (await applyMcpResponseBudget('get_messages', payload, {
      maxChars: 12_000,
      previewChars: 6_000,
      spillDir,
    })) as SpilledMcpResponse;

    expect(out._spilled).toBe(true);
    expect(out.tool).toBe('get_messages');
    expect(out.spilledArrayKey).toBe('messages');
    expect(out.totalItems).toBe(400);
    expect(out.previewItems).toBeGreaterThan(0);
    expect(out.previewItems).toBeLessThan(400);
    expect(out.hasMore).toBe(true);
    expect(out.nextBefore).toBe('cursor_abc_999');
    expect(out.conv).toBe('123456');
    expect(Array.isArray(out.messages)).toBe(true);
    expect((out.messages as unknown[]).length).toBe(out.previewItems);
    expect(out.filePath).toBeTruthy();

    const fullJson = JSON.parse(await readFile(out.filePath!, 'utf8')) as typeof payload;
    expect(fullJson.messages).toHaveLength(400);
    expect(fullJson.nextBefore).toBe('cursor_abc_999');

    if (process.platform !== 'win32') {
      const fileStat = await stat(out.filePath!);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    // Re-applying budget on an already-spilled envelope is a no-op (no double wrapping).
    const secondPass = await applyMcpResponseBudget('get_messages', out, {
      maxChars: 4_000,
      spillDir,
    });
    expect(secondPass).toBe(out);

    // Cleanup removes spilled files cleanly.
    await clearMcpSpillFiles(spillDir);
    await expect(stat(out.filePath!)).rejects.toThrow();
  });

  it('spills oversized flat objects with head preview and preserves BigInt serialization', async () => {
    const spillDir = await makeTempSpillDir();
    const payload = {
      id: 9007199254740993n,
      body: '长文本'.repeat(10_000),
    };

    const out = (await applyMcpResponseBudget('get_mail_message', payload, {
      maxChars: 8_000,
      previewChars: 4_000,
      spillDir,
    })) as SpilledMcpResponse;

    expect(out._spilled).toBe(true);
    expect(out.filePath).toBeTruthy();
    expect(typeof out.preview).toBe('string');
    const saved = JSON.parse(await readFile(out.filePath!, 'utf8')) as {
      id: string;
      body: string;
    };
    expect(saved.id).toBe('9007199254740993');
    expect(saved.body.length).toBe(30_000);
  });
});

describe('heavy_query_guard queue time isolation', () => {
  it('starts execution timeout only after acquiring slot so queued queries do not starve', async () => {
    const limiter = createHeavyQueryLimiter(1);
    let releaseFirst!: () => void;
    const firstAcquired = new Promise<void>((resolve) => {
      void runHeavyMcpQuery({ timeoutMs: 2_000, limiter }, async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
      });
    });
    await firstAcquired;

    // Second query waits ~120ms in queue, then runs for 40ms under a 1000ms budget:
    // remainingMs upon entry must be close to the full budget rather than drained by queue wait.
    const secondPromise = runHeavyMcpQuery({ timeoutMs: 1_000, limiter }, async (ctx) => {
      const remainingAtStart = ctx.remainingMs();
      await new Promise((r) => setTimeout(r, 40));
      return { remainingAtStart, timedOut: ctx.timedOut() };
    });

    await new Promise((r) => setTimeout(r, 120));
    releaseFirst();

    const second = await secondPromise;
    expect(second.timedOut).toBe(false);
    expect(second.remainingAtStart).toBeGreaterThan(900);
  });
});
