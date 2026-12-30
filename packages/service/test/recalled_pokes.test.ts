import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { POKE_DETAILED_ID, POKE_RECALL_COMPAT_TEXT, POKE_RECALL_FALLBACK_TEXT } from '@weq/codec';
import { RecalledPokeStore, extractRecalledPokeOriginal } from '../src/account/recalled_pokes';
import { grayTipText } from '../src/common/gray_tip_text';

describe('RecalledPokeStore & grayTipText', () => {
  it('persists and reloads recalled poke original snapshots by msgId', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-recalled-pokes-store-'));
    try {
      const filePath = join(dir, 'recalled_pokes.json');
      const store = new RecalledPokeStore(filePath);
      const original = extractRecalledPokeOriginal({
        detailedId: POKE_DETAILED_ID,
        actionUniqueId: '1798000000123456',
        tipJson: JSON.stringify({
          align: 'center',
          items: [
            { type: 'qq', uid: 'u_self', nm: '我' },
            { type: 'nor', txt: '拍了拍' },
            { type: 'qq', uid: 'u_peer', nm: '同学' },
          ],
        }),
        actionInitiator: { uid: 'u_self', nickname: '我' },
        actionTarget: { uid: 'u_peer', nickname: '同学' },
      });
      expect(original).not.toBeNull();
      store.add('7000000000000000123', {
        kind: 'group',
        conv: '123456',
        recalledAt: 1798000500,
        original: original!,
      });

      const reloaded = new RecalledPokeStore(filePath);
      expect(reloaded.get('7000000000000000123')).toMatchObject({
        kind: 'group',
        conv: '123456',
        recalledAt: 1798000500,
        original: {
          detailedId: POKE_DETAILED_ID,
          actionUniqueId: '1798000000123456',
          actionInitiator: { uid: 'u_self', nickname: '我' },
        },
      });
      expect(reloaded.has('7000000000000000123')).toBe(true);
      expect(reloaded.has('999')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('grayTipText renders recalled pokes with original suffix or clean fallback', () => {
    expect(
      grayTipText({
        tipType: POKE_DETAILED_ID,
        grayTipFlag48272: false,
        tipJson: JSON.stringify({
          align: 'center',
          items: [{ type: 'nor', txt: POKE_RECALL_COMPAT_TEXT }],
        }),
      }),
    ).toBe(POKE_RECALL_FALLBACK_TEXT);

    expect(
      grayTipText({
        recalledPoke: true,
        recalledPokeHasOriginal: true,
        tipJson: JSON.stringify({
          align: 'center',
          items: [
            { type: 'qq', uid: 'u_self', nm: '我' },
            { type: 'nor', txt: '拍了拍' },
            { type: 'qq', uid: 'u_peer', nm: '同学' },
          ],
        }),
      }),
    ).toBe('我拍了拍同学（已撤回）');

    expect(
      grayTipText({
        recalledPoke: true,
        recalledPokeHasOriginal: false,
        tipJson: JSON.stringify({
          align: 'center',
          items: [{ type: 'nor', txt: POKE_RECALL_COMPAT_TEXT }],
        }),
      }),
    ).toBe(POKE_RECALL_FALLBACK_TEXT);
  });
});
