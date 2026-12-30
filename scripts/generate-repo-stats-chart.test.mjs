import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDevLineage,
  computeDualScales,
  computeMonthlyTicks,
  findLatestRelease,
  formatLocTick,
  formatStarTick,
  isCodePath,
  isMajorReleaseTag,
  isSemverMajorTag,
  parseDiffNumstat,
  renderStatsSvg,
  simplifyPolyline,
} from './generate-repo-stats-chart.mjs';

test('isCodePath filters source files and excludes bundled runtimes', () => {
  assert.equal(isCodePath('apps/desktop/src/main.ts'), true);
  assert.equal(isCodePath('packages/codec/index.mts'), true);
  assert.equal(isCodePath('resources/assistant/tailwind.runtime.js'), false);
  assert.equal(isCodePath('resources/bot-runtime/bot.mjs'), false);
  assert.equal(isCodePath('README.md'), false);
  assert.equal(isCodePath('resources/brand/banner.png'), false);
  assert.equal(isCodePath('LICENSE'), false);
});

test('buildDevLineage picks the richer branch across merge commits', () => {
  // Root A -> B (main release) and A -> C -> D -> E (dev PR branch) -> M (merge)
  const order = ['A', 'B', 'C', 'D', 'E', 'M'];
  const meta = new Map([
    ['A', { ts: 100, parents: [], subj: 'init' }],
    ['B', { ts: 200, parents: ['A'], subj: 'Release v1.0.0' }],
    ['C', { ts: 120, parents: ['A'], subj: 'feat 1' }],
    ['D', { ts: 150, parents: ['C'], subj: 'feat 2' }],
    ['E', { ts: 180, parents: ['D'], subj: 'feat 3' }],
    ['M', { ts: 210, parents: ['B', 'E'], subj: 'Merge pull request #1' }],
  ]);
  const totals = new Map([
    ['A', 100],
    ['B', 100],
    ['C', 200],
    ['D', 350],
    ['E', 500],
    ['M', 500],
  ]);

  const chain = buildDevLineage(order, meta, totals);
  assert.deepEqual(
    chain.map((c) => c.sha),
    ['A', 'C', 'D', 'E', 'M'],
  );
  assert.equal(chain[chain.length - 1].total, 500);
});

function parseFormattedTick(label) {
  const clean = label.replaceAll(',', '');
  if (clean.endsWith('M')) return Number.parseFloat(clean.slice(0, -1)) * 1_000_000;
  if (clean.endsWith('K')) return Number.parseFloat(clean.slice(0, -1)) * 1_000;
  return Number.parseFloat(clean);
}

function tickDecimalPlaces(label) {
  const match = label.match(/\.(\d+)/);
  return match ? match[1].length : 0;
}

test('computeDualScales scales cleanly across current and future magnitudes without rounding ticks', () => {
  for (const [loc, stars] of [
    [15_000, 12],
    [85_000, 25],
    [950_000, 310],
    [1_000_000, 12],
    [1_100_000, 350],
    [1_502_000, 408],
    [1_562_378, 410],
    [1_850_000, 520],
    [2_850_000, 1_420],
    [5_400_000, 12_500],
    [15_600_000, 155_000],
    [1_562_378, 1_560_000],
  ]) {
    const s = computeDualScales(loc, stars);
    assert.ok(s.intervals >= 5 && s.intervals <= 8);
    assert.ok(s.locMax >= loc, `locMax ${s.locMax} should cover ${loc}`);
    assert.ok(s.starMax >= stars, `starMax ${s.starMax} should cover ${stars}`);
    assert.equal(s.locStep * s.intervals, s.locMax);
    assert.equal(s.starStep * s.intervals, s.starMax);

    for (let i = 0; i <= s.intervals; i++) {
      const locVal = i * s.locStep;
      const locLabel = formatLocTick(locVal, s.locStep);
      assert.equal(
        parseFormattedTick(locLabel),
        locVal,
        `LOC tick ${locVal} must not be rounded (got ${locLabel})`,
      );
      assert.ok(
        tickDecimalPlaces(locLabel) <= 1,
        `LOC tick ${locLabel} for (${loc}, ${stars}) should stay within 1 decimal place`,
      );

      const starVal = i * s.starStep;
      const starLabel = formatStarTick(starVal, s.starStep);
      assert.equal(
        parseFormattedTick(starLabel),
        starVal,
        `Star tick ${starVal} must not be rounded (got ${starLabel})`,
      );
      assert.ok(
        tickDecimalPlaces(starLabel) <= 1,
        `Star tick ${starLabel} for (${loc}, ${stars}) should stay within 1 decimal place`,
      );
    }
  }
});

test('computeMonthlyTicks adapts stride for long multi-year spans', () => {
  const june2026 = Math.floor(Date.parse('2026-06-07T00:00:00Z') / 1000);
  const dec2026 = Math.floor(Date.parse('2026-12-29T00:00:00Z') / 1000);
  const shortSpan = computeMonthlyTicks(june2026, dec2026);
  assert.equal(shortSpan.ticks[0].label, '2026-06');
  assert.ok(shortSpan.ticks.length >= 7 && shortSpan.ticks.length <= 9);

  const dec2028 = Math.floor(Date.parse('2028-12-20T00:00:00Z') / 1000);
  const longSpan = computeMonthlyTicks(june2026, dec2028);
  assert.ok(longSpan.ticks.length <= 14, `expected adaptive stride, got ${longSpan.ticks.length}`);
});

test('tag classification and formatting helpers', () => {
  assert.equal(isMajorReleaseTag('v0.1.0'), true);
  assert.equal(isMajorReleaseTag('v2.10.0'), true);
  assert.equal(isMajorReleaseTag('v2.8.13'), false);
  assert.equal(isMajorReleaseTag('v2.8.0-beta.1'), false);

  assert.equal(isSemverMajorTag('v1.0.0'), true);
  assert.equal(isSemverMajorTag('v2.0.0'), true);
  assert.equal(isSemverMajorTag('v0.1.0'), false);
  assert.equal(isSemverMajorTag('v2.8.0'), false);

  assert.equal(formatLocTick(0), '0');
  assert.equal(formatLocTick(200_000, 200_000), '200K');
  assert.equal(formatLocTick(1_000_000, 200_000), '1.0M');
  assert.equal(formatLocTick(1_600_000, 200_000), '1.6M');
  assert.equal(formatLocTick(1_250_000, 250_000), '1.25M');
  assert.equal(formatLocTick(1_500_000, 250_000), '1.50M');
  assert.equal(formatLocTick(5_000, 2_500), '5.0K');
  assert.equal(formatStarTick(480, 60), '480');
  assert.equal(formatStarTick(12_000), '12K');
  assert.equal(formatStarTick(10_000, 2_500), '10.0K');
  assert.equal(formatStarTick(12_500, 2_500), '12.5K');
  assert.equal(formatStarTick(1_250_000, 250_000), '1.25M');
});

test('simplifyPolyline preserves endpoints and bends while removing collinear clutter', () => {
  const pts = [
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 0],
    [10, 0],
    [10, 50],
  ];
  const simplified = simplifyPolyline(pts, 0.35);
  assert.deepEqual(simplified, [
    [0, 0],
    [10, 0],
    [10, 50],
  ]);
});

test('findLatestRelease prefers the most recently published release and falls back to commitTs', () => {
  assert.equal(findLatestRelease([]), null);
  assert.equal(
    findLatestRelease([
      { tag: 'v2.8.13', commitTs: 200, publishedTs: 210 },
      { tag: 'v2.8.14', commitTs: 190, publishedTs: 300 },
    ]).tag,
    'v2.8.14',
  );
  assert.equal(
    findLatestRelease([
      { tag: 'v1.0.0', commitTs: 100 },
      { tag: 'v1.1.0', commitTs: 200 },
    ]).tag,
    'v1.1.0',
  );
});

test('parseDiffNumstat sums only code paths and skips binaries and bundled runtimes', () => {
  const sample = [
    '120\t15\tapps/desktop/src/main.ts',
    '40\t10\tpackages/service/index.ts',
    '500\t200\tresources/bot-runtime/bot.mjs',
    '30\t5\tREADME.md',
    '-\t-\tresources/brand/logo.png',
    '12\t3\tpackages/codec/foo.mts',
  ].join('\n');
  assert.deepEqual(parseDiffNumstat(sample), { additions: 172, deletions: 28 });
});

test('renderStatsSvg produces valid light and dark SVGs with zero overlapping milestone pills', () => {
  const baseTs = Math.floor(Date.parse('2026-06-07T00:00:00Z') / 1000);
  const day = 86400;
  const commits = [];
  for (let i = 0; i <= 180; i++) {
    commits.push({
      sha: `c${i}`,
      ts: baseTs + i * day,
      total: Math.round(15_000 + i * i * 45),
    });
  }
  const releases = [
    { tag: 'v0.1.0', commitTs: baseTs + 20 * day, total: commits[20].total },
    { tag: 'v0.1.1', commitTs: baseTs + 28 * day, total: commits[28].total },
    { tag: 'v1.0.0', commitTs: baseTs + 90 * day, total: commits[90].total },
    { tag: 'v2.0.0', commitTs: baseTs + 130 * day, total: commits[130].total },
    { tag: 'v2.1.0', commitTs: baseTs + 140 * day, total: commits[140].total },
    { tag: 'v2.2.0', commitTs: baseTs + 148 * day, total: commits[148].total },
    { tag: 'v2.3.0', commitTs: baseTs + 158 * day, total: commits[158].total },
  ];
  const stars = [];
  for (let i = 1; i <= 420; i++) {
    stars.push({ ts: baseTs + Math.floor((i / 420) * 180 * day), stars: i });
  }
  const dataset = {
    createdTs: baseTs,
    commits,
    releases,
    sinceLatestRelease: { tag: 'v2.3.0', additions: 19_567, deletions: 2_125 },
    stars,
  };

  for (const theme of ['light', 'dark']) {
    const { svg, placedMilestones } = renderStatsSvg(dataset, theme);
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('>DevvveQ</tspan>') && svg.includes('>WeQ</tspan>'));
    assert.equal(
      /[\u4e00-\u9fff]/.test(svg),
      false,
      `${theme} SVG should contain zero CJK characters`,
    );
    assert.ok(svg.includes('v1.0.0'));
    assert.ok(svg.includes('v2.3.0'));
    assert.ok(svg.includes('SINCE <tspan class="spec-k-tag">v2.3.0</tspan>'));
    assert.ok(svg.includes('+19,567'));
    assert.ok(svg.includes('-2,125'));
    assert.equal(placedMilestones.length, 6);

    // Ensure the entire Stars series (curve & endpoint) renders beneath the LOC curve & endpoint
    const starColor = theme === 'light' ? '#D9480F' : '#F97316';
    const locColor = theme === 'light' ? '#0047AB' : '#4D9BFF';
    const starLineIdx = svg.indexOf(`stroke="${starColor}" stroke-width="2.1"`);
    const starEndIdx = svg.indexOf(`r="3.6" fill="${starColor}"`);
    const locLineIdx = svg.indexOf(`stroke="${locColor}" stroke-width="2.15"`);
    const locEndIdx = svg.indexOf(`width="7" height="7" fill="${locColor}"`);
    assert.ok(starLineIdx !== -1 && starEndIdx !== -1 && locLineIdx !== -1 && locEndIdx !== -1);
    assert.ok(
      starLineIdx < locLineIdx && starEndIdx < locLineIdx && locLineIdx < locEndIdx,
      `${theme} SVG must render LOC curve and endpoint above Stars curve and endpoint`,
    );

    // Assert zero pairwise overlap among placed milestone pills
    for (let i = 0; i < placedMilestones.length; i++) {
      for (let j = i + 1; j < placedMilestones.length; j++) {
        const a = placedMilestones[i].rect;
        const b = placedMilestones[j].rect;
        const overlaps = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
        assert.equal(
          overlaps,
          false,
          `Overlap in ${theme}: ${placedMilestones[i].tag} vs ${placedMilestones[j].tag}`,
        );
      }
    }
  }

  // Also verify graceful fallback when sinceLatestRelease is absent
  const { svg: noDeltaSvg } = renderStatsSvg(
    { createdTs: baseTs, commits, releases, stars },
    'light',
  );
  assert.equal(noDeltaSvg.includes('SINCE '), false);
  assert.ok(noDeltaSvg.includes('LINES OF CODE'));
});
