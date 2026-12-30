#!/usr/bin/env node
/**
 * Generate light & dark pure-SVG repository progress charts for WeQ README:
 *   - Exact commit-time Lines of Code (LOC) along the richest linear dev lineage
 *   - Exact timestamped GitHub Star history
 *   - All GitHub Releases marked as hollow dots, with x.x.0 milestones labeled
 *     via deterministic collision-free placement
 *   - Code additions & deletions since the latest GitHub Release (same code-file filter)
 *
 * Zero external dependencies (Node.js >= 24 built-ins only).
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CST_OFFSET_SEC = 8 * 3600;
const ZERO_SHA = '0'.repeat(40);

export const CODE_EXTS = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'css',
  'scss',
  'less',
  'sass',
  'html',
  'htm',
  'vue',
  'svelte',
  'go',
  'py',
  'rs',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'm',
  'mm',
  'swift',
  'kt',
  'java',
  'sh',
  'zsh',
  'bash',
  'ps1',
  'bat',
  'cmd',
  'sql',
  'proto',
  'graphql',
]);

export const EXCLUDE_PATHS = new Set([
  'resources/assistant/tailwind.runtime.js',
  'resources/bot-runtime/bot.mjs',
  'resources/bot-runtime/ocrWorker.mjs',
]);

export function isCodePath(filePath) {
  if (EXCLUDE_PATHS.has(filePath)) return false;
  const slashIdx = filePath.lastIndexOf('/');
  const base = slashIdx === -1 ? filePath : filePath.slice(slashIdx + 1);
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  return CODE_EXTS.has(base.slice(dotIdx + 1).toLowerCase());
}

function runGit(repoDir, args, maxBuffer = 64 * 1024 * 1024) {
  return execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    maxBuffer,
  });
}

function countLinesInBuffer(buf, start, end) {
  if (end <= start) return 0;
  let lines = 0;
  for (let i = start; i < end; i++) {
    if (buf[i] === 0x0a) lines += 1;
  }
  if (buf[end - 1] !== 0x0a) lines += 1;
  return lines;
}

/**
 * Compute exact diff(parent[0] -> commit) for every commit in `order` using a single
 * streaming `git diff-tree --stdin` process.
 */
async function collectCommitDiffs(repoDir, order, meta) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      'git',
      [
        '-C',
        repoDir,
        '-c',
        'core.quotepath=false',
        'diff-tree',
        '--stdin',
        '-r',
        '--root',
        '--no-renames',
        '--no-abbrev',
        '--raw',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const commitChanges = new Map();
    const neededBlobs = new Set();
    let currSha = null;
    let leftover = '';
    let stderr = '';

    const handleLine = (rawLine) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line) return;
      if (line.startsWith(':')) {
        const tabIdx = line.indexOf('\t');
        if (tabIdx === -1 || !currSha) return;
        const filePath = line.slice(tabIdx + 1);
        if (!isCodePath(filePath)) return;
        const parts = line.slice(1, tabIdx).split(' ');
        const oldMode = parts[0];
        const newMode = parts[1];
        const oldSha = parts[2];
        const newSha = parts[3];
        const status = parts[4];
        const o = oldSha === ZERO_SHA || oldMode === '160000' || status === 'A' ? null : oldSha;
        const n = newSha === ZERO_SHA || newMode === '160000' || status === 'D' ? null : newSha;
        if (!o && !n) return;
        commitChanges.get(currSha).push([o, n]);
        if (o) neededBlobs.add(o);
        if (n) neededBlobs.add(n);
      } else {
        const spaceIdx = line.indexOf(' ');
        currSha = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
        commitChanges.set(currSha, []);
      }
    };

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      const text = leftover + chunk;
      const lines = text.split('\n');
      leftover = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (leftover) handleLine(leftover);
      if (code !== 0) {
        reject(new Error(`git diff-tree exited with code ${code}: ${stderr.trim()}`));
        return;
      }
      resolve({ commitChanges, neededBlobs });
    });

    const inputLines = order.map((sha) => {
      const ps = meta.get(sha).parents;
      return ps.length > 0 ? `${sha} ${ps[0]}` : sha;
    });
    proc.stdin.end(`${inputLines.join('\n')}\n`);
  });
}

/**
 * Batch count newline totals for unique git blobs using `git cat-file --batch`.
 */
async function countBlobsBatch(repoDir, blobShas) {
  const blobLines = new Map();
  const sorted = [...blobShas].sort();
  const chunkSize = 4000;

  for (let idx = 0; idx < sorted.length; idx += chunkSize) {
    const chunk = sorted.slice(idx, idx + chunkSize);
    const stdout = await new Promise((resolve, reject) => {
      const proc = spawn('git', ['-C', repoDir, 'cat-file', '--batch'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const chunks = [];
      let stderr = '';
      proc.stdout.on('data', (d) => chunks.push(d));
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (d) => {
        stderr += d;
      });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`git cat-file --batch failed (${code}): ${stderr.trim()}`));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
      proc.stdin.end(`${chunk.join('\n')}\n`);
    });

    let pos = 0;
    for (const sha of chunk) {
      const nl = stdout.indexOf(0x0a, pos);
      if (nl === -1) throw new Error(`Unexpected EOF in cat-file output at blob ${sha}`);
      const header = stdout.subarray(pos, nl).toString('utf8');
      const parts = header.split(' ');
      const size = Number.parseInt(parts[2], 10);
      const bodyStart = nl + 1;
      const bodyEnd = bodyStart + size;
      blobLines.set(sha, countLinesInBuffer(stdout, bodyStart, bodyEnd));
      pos = bodyEnd + 1;
    }
  }
  return blobLines;
}

/**
 * Pick the single richest linear commit lineage from `order` (topological reverse order).
 * At merge commits, follows the parent with the longest path length from root so PR merges
 * from dev -> main always expand the development branch rather than collapsing it into a line.
 */
export function buildDevLineage(order, meta, totals) {
  if (order.length === 0) return [];
  const longest = new Map();
  for (const sha of order) {
    const ps = meta.get(sha).parents;
    let best = 0;
    for (const p of ps) {
      const d = longest.get(p) ?? 0;
      if (d > best) best = d;
    }
    longest.set(sha, best + 1);
  }

  const chain = [];
  let curr = order[order.length - 1];
  while (curr) {
    chain.push(curr);
    const ps = meta.get(curr)?.parents ?? [];
    if (ps.length === 0) break;
    if (ps.length === 1) {
      curr = ps[0];
    } else {
      let bestParent = ps[0];
      let bestDepth = longest.get(ps[0]) ?? 0;
      for (let i = 1; i < ps.length; i++) {
        const d = longest.get(ps[i]) ?? 0;
        if (d > bestDepth) {
          bestDepth = d;
          bestParent = ps[i];
        }
      }
      curr = bestParent;
    }
  }
  chain.reverse();

  // Keep timestamps monotonically non-decreasing in case of minor author/committer clock skew
  const series = [];
  let lastTs = -Infinity;
  for (const sha of chain) {
    const rawTs = meta.get(sha).ts;
    const ts = rawTs < lastTs ? lastTs : rawTs;
    lastTs = ts;
    series.push({ sha, ts, total: totals.get(sha) });
  }
  return series;
}

export function findLatestRelease(releases) {
  if (!Array.isArray(releases) || releases.length === 0) return null;
  let latest = releases[0];
  for (let i = 1; i < releases.length; i++) {
    const r = releases[i];
    const rPub = r.publishedTs ?? r.commitTs ?? 0;
    const lPub = latest.publishedTs ?? latest.commitTs ?? 0;
    if (rPub > lPub || (rPub === lPub && (r.commitTs ?? 0) > (latest.commitTs ?? 0))) {
      latest = r;
    }
  }
  return latest;
}

export function parseDiffNumstat(output) {
  let additions = 0;
  let deletions = 0;
  for (const rawLine of output.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    const firstTab = line.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = line.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;
    const addStr = line.slice(0, firstTab);
    const delStr = line.slice(firstTab + 1, secondTab);
    if (addStr === '-' || delStr === '-') continue;
    const filePath = line.slice(secondTab + 1);
    if (!isCodePath(filePath)) continue;
    additions += Number.parseInt(addStr, 10) || 0;
    deletions += Number.parseInt(delStr, 10) || 0;
  }
  return { additions, deletions };
}

function computeSinceLatestRelease(repoDir, headSha, releases) {
  const latest = findLatestRelease(releases);
  if (!latest?.sha || !headSha) return null;
  if (latest.sha === headSha) {
    return { tag: latest.tag, sha: latest.sha, additions: 0, deletions: 0 };
  }
  const output = runGit(repoDir, [
    '-c',
    'core.quotepath=false',
    'diff',
    '--numstat',
    '--no-renames',
    latest.sha,
    headSha,
  ]);
  const { additions, deletions } = parseDiffNumstat(output);
  return { tag: latest.tag, sha: latest.sha, additions, deletions };
}

export async function collectGitHistory(repoDir, ref, ghReleases) {
  let targetRef = ref;
  try {
    runGit(repoDir, ['rev-parse', '--verify', `${targetRef}^{commit}`]);
  } catch {
    targetRef = 'HEAD';
  }

  const rawMeta = runGit(repoDir, [
    'rev-list',
    '--topo-order',
    '--reverse',
    '--parents',
    '--format=%H|%ct|%at|%s',
    targetRef,
  ]);
  const metaLines = rawMeta.split('\n').filter(Boolean);
  const order = [];
  const meta = new Map();
  for (let i = 0; i + 1 < metaLines.length; i += 2) {
    let hdr = metaLines[i];
    const info = metaLines[i + 1];
    if (hdr.startsWith('commit ')) hdr = hdr.slice('commit '.length);
    const hdrParts = hdr.split(' ');
    const sha = hdrParts[0];
    const parents = hdrParts.slice(1);
    const [_, ctStr, atStr, ...subjRest] = info.split('|');
    order.push(sha);
    meta.set(sha, {
      ts: Number.parseInt(ctStr, 10),
      ats: Number.parseInt(atStr, 10),
      parents,
      subj: subjRest.join('|'),
    });
  }

  const { commitChanges, neededBlobs } = await collectCommitDiffs(repoDir, order, meta);

  // Resolve release tag commits
  const releases = [];
  const extraReleaseTrees = new Map();
  for (const r of ghReleases) {
    const tag = r.tagName;
    let sha;
    try {
      sha = runGit(repoDir, ['rev-parse', '--verify', `${tag}^{commit}`]).trim();
    } catch {
      continue;
    }
    const cts = Number.parseInt(runGit(repoDir, ['log', '-1', '--format=%ct', sha]).trim(), 10);
    const pts = Math.floor(Date.parse(r.publishedAt) / 1000);
    releases.push({
      tag,
      name: r.name ?? tag,
      sha,
      commitTs: cts,
      publishedTs: pts,
      publishedAt: r.publishedAt,
      isPrerelease: Boolean(r.isPrerelease),
      inDev: meta.has(sha),
    });
    if (!meta.has(sha) && !extraReleaseTrees.has(sha)) {
      const lsOut = runGit(repoDir, ['ls-tree', '-r', sha]);
      const bshas = [];
      for (const line of lsOut.split('\n')) {
        if (!line) continue;
        const tab = line.indexOf('\t');
        const filePath = line.slice(tab + 1);
        const [, type, bsha] = line.slice(0, tab).split(' ');
        if (type === 'blob' && isCodePath(filePath)) {
          bshas.push(bsha);
          neededBlobs.add(bsha);
        }
      }
      extraReleaseTrees.set(sha, bshas);
    }
  }

  const blobLines = await countBlobsBatch(repoDir, neededBlobs);

  const totals = new Map();
  for (const sha of order) {
    const ps = meta.get(sha).parents;
    const base = ps.length > 0 ? totals.get(ps[0]) : 0;
    let delta = 0;
    for (const [o, n] of commitChanges.get(sha) ?? []) {
      if (o) delta -= blobLines.get(o);
      if (n) delta += blobLines.get(n);
    }
    totals.set(sha, base + delta);
  }
  for (const [sha, bshas] of extraReleaseTrees.entries()) {
    let sum = 0;
    for (const b of bshas) sum += blobLines.get(b);
    totals.set(sha, sum);
  }

  // Spot-verify exact match against ls-tree at 50% and HEAD
  for (const frac of [0.5, 1.0]) {
    const idx = Math.min(order.length - 1, Math.floor(order.length * frac));
    const csha = order[idx];
    const lsOut = runGit(repoDir, ['ls-tree', '-r', csha]);
    let verified = 0;
    for (const line of lsOut.split('\n')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      const filePath = line.slice(tab + 1);
      const [, type, bsha] = line.slice(0, tab).split(' ');
      if (type === 'blob' && isCodePath(filePath)) {
        verified += blobLines.get(bsha);
      }
    }
    if (verified !== totals.get(csha)) {
      throw new Error(
        `LOC verification mismatch at ${csha.slice(0, 9)}: computed=${totals.get(csha)}, verified=${verified}`,
      );
    }
  }

  for (const r of releases) {
    r.total = totals.get(r.sha);
  }
  releases.sort((a, b) => a.commitTs - b.commitTs);

  const devChain = buildDevLineage(order, meta, totals);
  const headSha = devChain[devChain.length - 1]?.sha ?? null;
  const sinceLatestRelease = computeSinceLatestRelease(repoDir, headSha, releases);
  return { devChain, releases, sinceLatestRelease, totalCommitsScanned: order.length };
}

function resolveGithubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try {
    return execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

async function fetchJson(url, headers, body = null) {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: {
      'User-Agent': 'weq-repo-stats-chart',
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub API ${res.status} for ${url}: ${text.slice(0, 240)}`);
  }
  return res.json();
}

export async function fetchGitHubMetadata(repoSlug, token) {
  const [owner, repo] = repoSlug.split('/');
  const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};

  // 1. Repo created_at
  const repoInfo = await fetchJson(`https://api.github.com/repos/${owner}/${repo}`, {
    Accept: 'application/vnd.github+json',
    ...authHeaders,
  });
  const createdTs = Math.floor(Date.parse(repoInfo.created_at) / 1000);

  // 2. Releases (paginated REST)
  const releases = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await fetchJson(
      `https://api.github.com/repos/${owner}/${repo}/releases?per_page=100&page=${page}`,
      {
        Accept: 'application/vnd.github+json',
        ...authHeaders,
      },
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const r of batch) {
      if (r.draft || !r.tag_name?.startsWith('v')) continue;
      releases.push({
        tagName: r.tag_name,
        name: r.name || r.tag_name,
        publishedAt: r.published_at || r.created_at,
        isPrerelease: Boolean(r.prerelease),
      });
    }
    if (batch.length < 100) break;
  }
  releases.sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));

  // 3. Stargazers with timestamps (GraphQL cursor pagination if token available; REST fallback)
  const starTimestamps = [];
  if (token) {
    let cursor = null;
    const query = `
      query($owner: String!, $repo: String!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          stargazers(first: 100, after: $cursor) {
            edges { starredAt }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    `;
    while (true) {
      const data = await fetchJson(
        'https://api.github.com/graphql',
        {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        { query, variables: { owner, repo, cursor } },
      );
      if (data.errors?.length) {
        throw new Error(`GitHub GraphQL error: ${data.errors[0].message}`);
      }
      const sg = data.data?.repository?.stargazers;
      if (!sg) break;
      for (const edge of sg.edges) {
        starTimestamps.push(Math.floor(Date.parse(edge.starredAt) / 1000));
      }
      if (!sg.pageInfo?.hasNextPage) break;
      cursor = sg.pageInfo.endCursor;
    }
  } else {
    for (let page = 1; page <= 400; page++) {
      const batch = await fetchJson(
        `https://api.github.com/repos/${owner}/${repo}/stargazers?per_page=100&page=${page}`,
        {
          Accept: 'application/vnd.github.star+json',
        },
      );
      if (!Array.isArray(batch) || batch.length === 0) break;
      for (const item of batch) {
        if (item.starred_at) {
          starTimestamps.push(Math.floor(Date.parse(item.starred_at) / 1000));
        }
      }
      if (batch.length < 100) break;
    }
  }

  starTimestamps.sort((a, b) => a - b);
  const stars = starTimestamps.map((ts, i) => ({ ts, stars: i + 1 }));
  return { createdTs, releases, stars };
}

// ---------------------------------------------------------------------------
// Nice axis scaling & time ticks
// ---------------------------------------------------------------------------

const NICE_MULTIPLIERS = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
const PREFERRED_MULTIPLIERS = new Set([1, 2, 2.5, 5, 10]);

function snapNiceStep(rawStep, minUnit = 1, { integerOnly = false } = {}) {
  const safe = Math.max(rawStep, minUnit);
  const exp = Math.floor(Math.log10(safe));
  const base = 10 ** exp;
  for (const m of NICE_MULTIPLIERS) {
    const cand = Math.round(m * base * 1e6) / 1e6;
    if (integerOnly && !Number.isInteger(cand)) continue;
    if (cand >= safe - 1e-9) {
      return { step: cand, mult: m };
    }
  }
  return { step: 10 * base, mult: 10 };
}

function decimalsForScaledValue(val, unit) {
  if (!(val > 0)) return 0;
  const ratio = val / unit;
  for (let d = 0; d <= 6; d++) {
    const scaled = ratio * 10 ** d;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-6) return d;
  }
  return 6;
}

function formatCompactUnit(val, step, unit, suffix) {
  const decimals = Math.max(
    step > 0 ? decimalsForScaledValue(step, unit) : 0,
    decimalsForScaledValue(val, unit),
  );
  return `${(val / unit).toFixed(decimals)}${suffix}`;
}

function maxAxisTickDecimals(step, intervals, kThreshold) {
  let maxDec = 0;
  for (let i = 1; i <= intervals; i++) {
    const v = i * step;
    let d = 0;
    if (v >= 1_000_000) d = decimalsForScaledValue(step, 1_000_000);
    else if (v >= kThreshold) d = decimalsForScaledValue(step, 1_000);
    if (d > maxDec) maxDec = d;
  }
  return maxDec;
}

/**
 * Pick a shared number of Y-axis grid intervals (5..8) so both LOC and Stars
 * land on crisp round tick steps with balanced headroom.
 */
export function computeDualScales(maxLoc, maxStars) {
  let best = null;

  for (const intervals of [5, 6, 7, 8]) {
    const locMinUnit = maxLoc >= 100_000 ? 10_000 : 1_000;
    const locCand = snapNiceStep((Math.max(maxLoc, 10_000) * 1.05) / intervals, locMinUnit);
    const starCand = snapNiceStep((Math.max(maxStars, 10) * 1.08) / intervals, 1, {
      integerOnly: true,
    });

    const locMax = locCand.step * intervals;
    const starMax = starCand.step * intervals;

    // Require LOC step >= 1万 to be a clean multiple of 1万 or 0.5万 when >= 50万
    if (maxLoc >= 500_000 && locCand.step % 10_000 !== 0) continue;
    if (!Number.isInteger(starCand.step)) continue;

    const locFill = maxLoc / locMax;
    const starFill = maxStars / starMax;
    const locDecimals = maxAxisTickDecimals(locCand.step, intervals, 1_000);
    const starDecimals = maxAxisTickDecimals(starCand.step, intervals, 10_000);

    // Score: prefer fills around 0.85, clean multipliers, <= 1 decimal in display units, and 6-8 intervals
    let score = 0;
    score += Math.abs(locFill - 0.88) * 12;
    score += Math.abs(starFill - 0.85) * 10;
    if (!PREFERRED_MULTIPLIERS.has(locCand.mult)) score += 1.6;
    if (!PREFERRED_MULTIPLIERS.has(starCand.mult)) score += 1.2;
    if (locDecimals > 1) score += (locDecimals - 1) * 20;
    if (starDecimals > 1) score += (starDecimals - 1) * 20;
    if (intervals === 8) score -= 0.4;
    if (intervals === 6) score -= 0.3;
    if (locFill > 0.96) score += 6;
    if (starFill > 0.96) score += 6;

    if (!best || score < best.score) {
      best = {
        intervals,
        locStep: locCand.step,
        locMax,
        starStep: starCand.step,
        starMax,
        score,
      };
    }
  }

  return best;
}

export function formatLocTick(val, step = 0) {
  if (val === 0) return '0';
  if (val >= 1_000_000) return formatCompactUnit(val, step, 1_000_000, 'M');
  if (val >= 1_000) return formatCompactUnit(val, step, 1_000, 'K');
  return String(val);
}

export function formatStarTick(val, step = 0) {
  if (val === 0) return '0';
  if (val >= 1_000_000) return formatCompactUnit(val, step, 1_000_000, 'M');
  if (val >= 10_000) return formatCompactUnit(val, step, 1_000, 'K');
  return val.toLocaleString('en-US');
}

function cstYearMonth(ts) {
  const d = new Date((ts + CST_OFFSET_SEC) * 1000);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

function cstMonthStartTs(year, month) {
  return Math.floor(Date.UTC(year, month - 1, 1, 0, 0, 0) / 1000) - CST_OFFSET_SEC;
}

export function computeMonthlyTicks(startTs, endTs) {
  const start = cstYearMonth(startTs);
  const end = cstYearMonth(endTs);

  // Next month boundary strictly after endTs
  let endYear = end.year;
  let endMonth = end.month + 1;
  if (endMonth > 12) {
    endMonth = 1;
    endYear += 1;
  }

  const tMin = cstMonthStartTs(start.year, start.month);
  let tMax = cstMonthStartTs(endYear, endMonth);

  // Ensure a tiny breathing margin on the right if endTs sits right at month end
  const rawSpan = Math.max(tMax - tMin, 86400 * 30);
  if (tMax - endTs < rawSpan * 0.028) {
    tMax = Math.round(endTs + rawSpan * 0.032);
  }

  const allMonths = [];
  let y = start.year;
  let m = start.month;
  while (true) {
    const ts = cstMonthStartTs(y, m);
    if (ts > tMax + 1) break;
    allMonths.push({
      year: y,
      month: m,
      ts,
      label: `${y}-${String(m).padStart(2, '0')}`,
    });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }

  const count = allMonths.length;
  let stride = 1;
  if (count > 36) stride = 6;
  else if (count > 20) stride = 3;
  else if (count > 10) stride = 2;

  const ticks = allMonths.filter((_, idx) => idx % stride === 0);
  return { tMin, tMax, ticks };
}

// ---------------------------------------------------------------------------
// Pixel-space Ramer-Douglas-Peucker simplification (keeps SVG compact & crisp)
// ---------------------------------------------------------------------------

function perpDistSq(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ex = p[0] - a[0];
    const ey = p[1] - a[1];
    return ex * ex + ey * ey;
  }
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  const px = a[0] + t * dx;
  const py = a[1] + t * dy;
  const ex = p[0] - px;
  const ey = p[1] - py;
  return ex * ex + ey * ey;
}

export function simplifyPolyline(points, epsilon = 0.35) {
  if (points.length <= 2) return points;
  const epsSq = epsilon * epsilon;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop();
    let maxDistSq = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const d = perpDistSq(points[i], points[start], points[end]);
      if (d > maxDistSq) {
        maxDistSq = d;
        maxIdx = i;
      }
    }
    if (maxDistSq > epsSq && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push(points[i]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Geometry & deterministic collision-free milestone label placement
// ---------------------------------------------------------------------------

function rectsOverlap(a, b, pad = 0) {
  return a.x1 < b.x2 + pad && a.x2 + pad > b.x1 && a.y1 < b.y2 + pad && a.y2 + pad > b.y1;
}

function pointToRectDist(px, py, r) {
  const dx = px < r.x1 ? r.x1 - px : px > r.x2 ? px - r.x2 : 0;
  const dy = py < r.y1 ? r.y1 - py : py > r.y2 ? py - r.y2 : 0;
  return Math.hypot(dx, dy);
}

function ccw(ax, ay, bx, by, cx, cy) {
  return (cy - ay) * (bx - ax) > (by - ay) * (cx - ax);
}

function segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const d1 = ccw(ax, ay, cx, cy, dx, dy);
  const d2 = ccw(bx, by, cx, cy, dx, dy);
  const d3 = ccw(ax, ay, bx, by, cx, cy);
  const d4 = ccw(ax, ay, bx, by, dx, dy);
  return d1 !== d2 && d3 !== d4;
}

function segmentIntersectsRect(x1, y1, x2, y2, r, pad = 0) {
  const rx1 = r.x1 - pad;
  const ry1 = r.y1 - pad;
  const rx2 = r.x2 + pad;
  const ry2 = r.y2 + pad;
  if (Math.max(x1, x2) < rx1 || Math.min(x1, x2) > rx2) return false;
  if (Math.max(y1, y2) < ry1 || Math.min(y1, y2) > ry2) return false;
  if (x1 >= rx1 && x1 <= rx2 && y1 >= ry1 && y1 <= ry2) return true;
  if (x2 >= rx1 && x2 <= rx2 && y2 >= ry1 && y2 <= ry2) return true;
  return (
    segmentsIntersect(x1, y1, x2, y2, rx1, ry1, rx2, ry1) ||
    segmentsIntersect(x1, y1, x2, y2, rx2, ry1, rx2, ry2) ||
    segmentsIntersect(x1, y1, x2, y2, rx2, ry2, rx1, ry2) ||
    segmentsIntersect(x1, y1, x2, y2, rx1, ry2, rx1, ry1)
  );
}

function anchorPointOnRect(px, py, r) {
  const cx = (r.x1 + r.x2) / 2;
  const cy = (r.y1 + r.y2) / 2;
  const dx = px - cx;
  const dy = py - cy;
  const hw = (r.x2 - r.x1) / 2;
  const hh = (r.y2 - r.y1) / 2;
  if (dx === 0 && dy === 0) return [cx, cy];
  const sx = dx !== 0 ? hw / Math.abs(dx) : Infinity;
  const sy = dy !== 0 ? hh / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy);
  return [cx + dx * s, cy + dy * s];
}

export function isMajorReleaseTag(tag) {
  return /^v\d+\.\d+\.0$/.test(tag);
}

export function isSemverMajorTag(tag) {
  return /^v[1-9]\d*\.0\.0$/.test(tag);
}

/**
 * Deterministic multi-pass coordinate descent placement for x.x.0 milestone pills.
 * Avoids both curves, release dots, endpoint callouts, other pills, and leader crossings.
 */
export function placeMilestoneLabels(milestones, obstacles) {
  const { plotBounds, locSegments, starSegments, allDots, reservedRects } = obstacles;

  // Candidate offset ring (polar angles across 4 radial tiers)
  const anglesDeg = [-135, -90, -45, 45, 90, 135, -160, -112, -68, -20, 20, 68, 112, 160, 0, 180];
  const radii = [30, 44, 62, 84];

  const items = milestones.map((m, idx) => {
    const strong = isSemverMajorTag(m.tag);
    const bw = Math.max(strong ? 56 : 52, Math.round(m.tag.length * 6.9 + (strong ? 16 : 14)));
    const bh = strong ? 23 : 21;

    const candidates = [];
    for (const r of radii) {
      for (const deg of anglesDeg) {
        const rad = (deg * Math.PI) / 180;
        const rawCx = m.x + Math.cos(rad) * r;
        const rawCy = m.y + Math.sin(rad) * r;
        const cx = Math.max(
          plotBounds.x1 + bw / 2 + 6,
          Math.min(plotBounds.x2 - bw / 2 - 6, rawCx),
        );
        const cy = Math.max(
          plotBounds.y1 + bh / 2 + 6,
          Math.min(plotBounds.y2 - bh / 2 - 8, rawCy),
        );
        const rect = { x1: cx - bw / 2, y1: cy - bh / 2, x2: cx + bw / 2, y2: cy + bh / 2 };
        const [tx, ty] = anchorPointOnRect(m.x, m.y, rect);
        const leaderLen = Math.hypot(tx - m.x, ty - m.y);
        if (leaderLen < 8) continue;

        // Precompute static cost against curves, dots, and reserved rects
        let staticCost = leaderLen * 3.4 + (leaderLen > 52 ? (leaderLen - 52) * 8 : 0);
        if (Math.abs(rawCx - cx) > 1 || Math.abs(rawCy - cy) > 1) {
          staticCost += 120; // slight nudge away from clamped boundary
        }

        // Strongly penalize overlapping reserved areas (e.g., endpoint labels)
        for (const rr of reservedRects) {
          if (rectsOverlap(rect, rr, 6)) staticCost += 2_000_000;
        }

        // Penalize covering any release dot
        for (const d of allDots) {
          const dist = pointToRectDist(d.x, d.y, rect);
          if (dist < d.r + 5) staticCost += 250_000;
          else if (dist < d.r + 10) staticCost += (d.r + 10 - dist) * 400;
        }

        // Penalize intersecting or hugging either curve
        for (const [ax, ay, bx, by] of locSegments) {
          if (segmentIntersectsRect(ax, ay, bx, by, rect, 2)) {
            staticCost += 90_000;
          } else if (segmentIntersectsRect(ax, ay, bx, by, rect, 8)) {
            staticCost += 1_800;
          }
          // Leader crossing the LOC curve away from its own dot
          const nearOwn =
            Math.hypot(ax - m.x, ay - m.y) < 10 || Math.hypot(bx - m.x, by - m.y) < 10;
          if (!nearOwn && segmentsIntersect(m.x, m.y, tx, ty, ax, ay, bx, by)) {
            staticCost += 3_500;
          }
        }

        for (const [ax, ay, bx, by] of starSegments) {
          if (segmentIntersectsRect(ax, ay, bx, by, rect, 2)) {
            staticCost += 90_000;
          } else if (segmentIntersectsRect(ax, ay, bx, by, rect, 8)) {
            staticCost += 1_800;
          }
          if (segmentsIntersect(m.x, m.y, tx, ty, ax, ay, bx, by)) {
            staticCost += 4_500;
          }
        }

        // Slight visual preference for fanning cleanly perpendicular to rising curve
        if ((cx - m.x) * (cy - m.y) < 0) staticCost -= 12;

        candidates.push({ cx, cy, bw, bh, rect, tx, ty, leaderLen, staticCost });
      }
    }

    // Deduplicate near-identical clamped candidates and sort by staticCost
    candidates.sort((a, b) => a.staticCost - b.staticCost);
    const dedup = [];
    for (const c of candidates) {
      if (!dedup.some((e) => Math.hypot(e.cx - c.cx, e.cy - c.cy) < 5)) {
        dedup.push(c);
      }
    }

    return { idx, milestone: m, strong, bw, bh, candidates: dedup };
  });

  // Compute crowding around each milestone so dense clusters claim clean alternating slots first
  const density = items.map((it) => {
    let count = 0;
    for (const other of items) {
      if (
        other.idx !== it.idx &&
        Math.hypot(other.milestone.x - it.milestone.x, other.milestone.y - it.milestone.y) < 110
      ) {
        count += 1;
      }
    }
    return count;
  });

  const placementOrder = items
    .map((it) => it.idx)
    .sort((a, b) => {
      if (items[a].strong !== items[b].strong) return items[a].strong ? -1 : 1;
      if (density[b] !== density[a]) return density[b] - density[a];
      return items[a].milestone.x - items[b].milestone.x;
    });

  const chosen = new Array(items.length).fill(null);

  const dynamicCost = (itemIdx, cand) => {
    let cost = cand.staticCost;
    const m = items[itemIdx].milestone;
    for (let j = 0; j < items.length; j++) {
      if (j === itemIdx || !chosen[j]) continue;
      const other = chosen[j];
      const om = items[j].milestone;
      if (rectsOverlap(cand.rect, other.rect, 6)) {
        cost += 2_000_000;
      } else if (rectsOverlap(cand.rect, other.rect, 12)) {
        cost += 400;
      }
      if (segmentsIntersect(m.x, m.y, cand.tx, cand.ty, om.x, om.y, other.tx, other.ty)) {
        cost += 45_000;
      }
      if (segmentIntersectsRect(m.x, m.y, cand.tx, cand.ty, other.rect, 2)) {
        cost += 60_000;
      }
      if (segmentIntersectsRect(om.x, om.y, other.tx, other.ty, cand.rect, 2)) {
        cost += 60_000;
      }
    }
    return cost;
  };

  // Initial greedy placement
  for (const idx of placementOrder) {
    let bestCand = items[idx].candidates[0];
    let bestCost = Infinity;
    for (const cand of items[idx].candidates) {
      const c = dynamicCost(idx, cand);
      if (c < bestCost) {
        bestCost = c;
        bestCand = cand;
      }
    }
    chosen[idx] = bestCand;
  }

  // Multi-pass coordinate descent refinement
  for (let pass = 0; pass < 5; pass++) {
    let changed = false;
    for (const idx of placementOrder) {
      let bestCand = chosen[idx];
      let bestCost = dynamicCost(idx, bestCand);
      for (const cand of items[idx].candidates) {
        const c = dynamicCost(idx, cand);
        if (c + 1e-6 < bestCost) {
          bestCost = c;
          bestCand = cand;
        }
      }
      if (bestCand !== chosen[idx]) {
        chosen[idx] = bestCand;
        changed = true;
      }
    }
    if (!changed) break;
  }

  return items.map((it, idx) => ({
    ...it.milestone,
    strong: it.strong,
    ...chosen[idx],
  }));
}

// ---------------------------------------------------------------------------
// Swiss Technical Blueprint themes & pure SVG renderer
// ---------------------------------------------------------------------------

// Pure vector silhouette traced from resources/brand/logo.png (100x100 viewBox)
const WEQ_LOGO_PATH =
  'M41.2,1.7Q44.7,1.2 48.3,1.3Q51.8,1.4 54.5,1.8Q57.1,2.2 60.2,3.1Q63.3,4.1 66.1,5.3Q68.9,6.6 71.2,8.0Q73.4,9.4 75.5,11.0Q77.5,12.6 79.8,15.0Q82.0,17.3 84.3,20.5Q86.6,23.8 87.5,25.5Q88.4,27.3 89.5,30.0Q90.6,32.8 91.2,35.2Q91.8,37.5 92.2,40.2Q92.6,42.9 92.6,47.6Q92.6,52.3 91.9,56.5Q91.1,60.6 90.5,62.3Q89.9,63.9 86.3,64.0Q82.7,64.0 81.4,64.5Q80.0,65.0 79.0,65.7Q78.0,66.4 77.3,67.3Q76.6,68.2 76.0,69.5Q75.4,70.7 75.2,71.6Q75.0,72.5 75.0,74.5Q74.9,76.4 74.0,77.1Q73.0,77.7 72.9,78.3Q72.7,79.0 73.0,79.6Q73.3,80.2 73.5,80.3Q73.8,80.4 74.2,79.6Q74.6,78.8 75.8,78.5Q76.9,78.1 77.0,75.3Q77.0,72.5 77.2,71.8Q77.4,71.0 78.0,69.7Q78.6,68.5 79.7,67.5Q80.7,66.6 82.8,65.9Q84.8,65.2 87.3,65.2Q89.8,65.2 90.9,65.8Q92.1,66.4 92.6,67.2Q93.1,68.0 93.6,70.1Q94.1,72.2 94.3,75.2Q94.4,78.1 95.4,78.3Q96.5,78.5 97.1,79.3Q97.6,80.0 97.7,87.9Q97.7,95.8 97.5,96.2Q97.4,96.6 97.0,97.0Q96.6,97.4 96.0,97.5Q95.5,97.7 86.6,97.7Q77.7,97.7 76.9,97.5Q76.1,97.4 75.0,96.3Q73.8,95.2 66.2,86.9Q58.7,78.5 61.8,76.6Q64.9,74.7 66.4,73.1Q67.9,71.5 69.0,69.6Q70.1,67.6 70.6,65.2Q71.1,62.8 72.9,64.6Q74.7,66.3 75.2,66.5Q75.7,66.8 76.0,66.7Q76.3,66.6 76.5,66.3Q76.8,65.9 76.9,64.8Q77.0,63.7 76.5,61.5Q75.9,59.2 75.3,57.6Q74.7,55.9 73.7,53.9Q72.6,51.9 71.4,50.2Q70.2,48.5 70.4,46.2Q70.6,44.0 70.4,42.1Q70.3,40.2 69.6,37.3Q68.9,34.4 68.3,32.6Q67.6,30.9 66.6,29.2Q65.5,27.5 64.2,26.0Q63.0,24.5 61.0,23.1Q59.1,21.7 57.3,20.9Q55.5,20.0 52.3,19.4Q49.2,18.8 47.8,18.8Q46.4,18.9 44.1,19.2Q41.9,19.6 40.3,20.1Q38.6,20.6 37.1,21.4Q35.6,22.2 34.3,23.1Q33.0,24.0 31.8,25.3Q30.6,26.5 29.2,28.6Q27.8,30.7 27.1,32.4Q26.4,34.1 25.9,36.2Q25.4,38.2 25.1,40.1Q24.9,42.0 25.0,45.3Q25.1,48.6 23.6,50.8Q22.1,53.1 21.0,55.2Q19.9,57.3 19.2,59.3Q18.5,61.4 18.4,63.2Q18.2,65.1 18.5,65.7Q18.7,66.3 19.2,66.5Q19.6,66.6 21.6,65.0Q23.5,63.4 23.8,63.3Q24.0,63.3 24.7,65.8Q25.3,68.2 26.8,70.6Q28.4,73.0 30.4,74.6Q32.4,76.3 34.9,77.5Q37.5,78.7 39.1,79.2Q40.7,79.6 42.9,80.0Q45.2,80.3 47.3,80.3Q49.5,80.3 52.3,80.0Q55.1,79.6 60.8,85.8Q66.5,92.0 66.8,92.5Q67.1,93.0 63.8,94.1Q60.4,95.3 55.8,96.0Q51.2,96.7 47.3,96.5Q43.5,96.3 39.1,95.3Q34.7,94.3 32.6,93.5Q30.5,92.7 28.0,91.3Q25.5,90.0 22.4,87.7Q19.4,85.5 17.9,84.1Q16.5,82.7 14.5,80.5Q12.6,78.2 10.5,74.8Q8.3,71.4 6.7,67.7Q5.1,64.1 4.5,62.2Q3.9,60.3 3.3,57.5Q2.7,54.8 2.4,52.2Q2.2,49.7 2.2,47.4Q2.2,45.2 2.5,42.0Q2.9,38.9 4.0,35.0Q5.0,31.0 6.2,28.3Q7.4,25.6 9.4,22.5Q11.4,19.4 13.0,17.4Q14.6,15.5 17.0,13.3Q19.3,11.1 21.6,9.5Q23.9,7.9 26.1,6.7Q28.3,5.5 30.6,4.6Q32.9,3.6 35.3,2.9Q37.7,2.2 41.2,1.7Z M86.0,69.0Q84.7,68.9 83.6,69.3Q82.5,69.8 81.7,70.9Q80.9,71.9 80.7,72.8Q80.5,73.7 80.5,75.9Q80.6,78.1 81.0,78.2Q81.3,78.3 85.9,78.3Q90.4,78.3 90.5,76.1Q90.6,73.9 90.2,72.5Q89.8,71.1 89.3,70.5Q88.9,70.0 88.1,69.5Q87.4,69.1 86.0,69.0Z M85.7,82.9Q85.0,82.9 84.6,83.1Q84.1,83.2 83.6,83.7Q83.1,84.1 82.9,85.0Q82.7,86.0 83.4,87.3Q84.1,88.5 84.2,90.7Q84.2,92.8 85.4,92.9Q86.6,93.0 86.8,92.7Q87.0,92.5 87.0,90.6Q87.0,88.7 87.7,87.8Q88.3,86.9 88.4,86.0Q88.5,85.0 87.9,84.2Q87.4,83.4 86.9,83.1Q86.3,82.9 85.7,82.9Z';

const THEMES = {
  light: {
    bg: '#F7F6F2',
    ink: '#18181B',
    inkSub: '#52525B',
    inkMuted: '#71717A',
    frameOuter: '#18181B',
    frameInner: '#18181B',
    frameInnerOpacity: 0.3,
    plotFrame: '#18181B',
    plotFrameOpacity: 0.28,
    gridH: '#DFDDD6',
    gridV: '#E6E4DD',
    dotBg: '#A1A1AA',
    dotBgOpacity: 0.34,
    loc: '#0047AB',
    locHatchOpacity: 0.11,
    star: '#D9480F',
    starAxis: '#C2410C',
    add: '#157F4A',
    del: '#C92A2A',
    specTag: '#3F3F46',
    logoStart: '#1D5EFF',
    logoMid: '#1A84FF',
    logoEnd: '#18B4FF',
    leaderStrong: '#18181B',
    leaderMinor: '#52525B',
    strongFill: '#F7F6F2',
    strongStroke: '#18181B',
    strongBar: '#0047AB',
    strongText: '#18181B',
    minorFill: '#F7F6F2',
    minorStroke: '#A1A1AA',
    minorText: '#3F3F46',
    rugOpacity: 0.3,
  },
  dark: {
    bg: '#0D1117',
    ink: '#E6EDF3',
    inkSub: '#8B949E',
    inkMuted: '#7D8590',
    frameOuter: '#30363D',
    frameInner: '#30363D',
    frameInnerOpacity: 0.55,
    plotFrame: '#30363D',
    plotFrameOpacity: 0.8,
    gridH: '#21262D',
    gridV: '#1B2028',
    dotBg: '#484F58',
    dotBgOpacity: 0.38,
    loc: '#4D9BFF',
    locHatchOpacity: 0.14,
    star: '#F97316',
    starAxis: '#FB923C',
    add: '#3FB950',
    del: '#F85149',
    specTag: '#C9D1D9',
    logoStart: '#2F81F7',
    logoMid: '#3B9EFF',
    logoEnd: '#38BDF8',
    leaderStrong: '#E6EDF3',
    leaderMinor: '#8B949E',
    strongFill: '#0D1117',
    strongStroke: '#8B949E',
    strongBar: '#4D9BFF',
    strongText: '#E6EDF3',
    minorFill: '#0D1117',
    minorStroke: '#484F58',
    minorText: '#C9D1D9',
    rugOpacity: 0.35,
  },
};

function fmt(n) {
  return Number(n.toFixed(1));
}

function escapeXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function buildSegments(coords) {
  const segs = [];
  for (let i = 1; i < coords.length; i++) {
    segs.push([coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]]);
  }
  return segs;
}

function elbowLeaderPath(x, y, tx, ty) {
  const dx = tx - x;
  const dy = ty - y;
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx < 6 || ady < 6) {
    return `M ${fmt(x)},${fmt(y)} L ${fmt(tx)},${fmt(ty)}`;
  }
  const diag = Math.min(adx, ady) * 0.72;
  const mx = x + Math.sign(dx) * diag;
  const my = y + Math.sign(dy) * diag;
  return `M ${fmt(x)},${fmt(y)} L ${fmt(mx)},${fmt(my)} L ${fmt(tx)},${fmt(ty)}`;
}

/**
 * Render a self-contained, GitHub-safe pure SVG Swiss Blueprint chart ('light' | 'dark').
 */
export function renderStatsSvg(dataset, themeName = 'light') {
  const t = THEMES[themeName];
  if (!t) throw new Error(`Unknown theme: ${themeName}`);

  const { commits, releases, stars, createdTs, sinceLatestRelease } = dataset;
  if (!commits?.length) throw new Error('Dataset has no commits');

  const W = 1160;
  const H = 600;
  const ML = 70;
  const MR = 64;
  const MT = 98;
  const MB = 54;
  const PW = W - ML - MR;
  const PH = H - MT - MB;

  const lastCommit = commits[commits.length - 1];
  const lastStar = stars.length > 0 ? stars[stars.length - 1] : { ts: lastCommit.ts, stars: 0 };
  const startTs = Math.min(commits[0].ts, createdTs ?? commits[0].ts);
  const endTs = Math.max(lastCommit.ts, lastStar.ts);

  const starPts = [{ ts: createdTs ?? startTs, stars: 0 }, ...stars];
  if (starPts[starPts.length - 1].ts < endTs) {
    starPts.push({ ts: endTs, stars: starPts[starPts.length - 1].stars });
  }

  let maxLoc = 0;
  for (const c of commits) if (c.total > maxLoc) maxLoc = c.total;
  for (const r of releases) if (r.total > maxLoc) maxLoc = r.total;
  const maxStars = starPts[starPts.length - 1].stars;

  const scales = computeDualScales(maxLoc, maxStars);
  const { tMin, tMax, ticks } = computeMonthlyTicks(startTs, endTs);

  const sx = (ts) => ML + ((ts - tMin) / (tMax - tMin)) * PW;
  const syLoc = (v) => MT + PH - (v / scales.locMax) * PH;
  const syStar = (v) => MT + PH - (v / scales.starMax) * PH;
  const baseY = syLoc(0);

  const rawLocCoords = commits.map((c) => [sx(c.ts), syLoc(c.total)]);
  const locCoords = simplifyPolyline(rawLocCoords, 0.35);
  const locLineD = `M ${locCoords.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(' L ')}`;
  const locAreaD = `M ${fmt(locCoords[0][0])},${fmt(baseY)} L ${locCoords.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(' L ')} L ${fmt(locCoords[locCoords.length - 1][0])},${fmt(baseY)} Z`;

  const rawStarCoords = starPts.map((p) => [sx(p.ts), syStar(p.stars)]);
  const starCoords = simplifyPolyline(rawStarCoords, 0.35);
  const starLineD = `M ${starCoords.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(' L ')}`;

  // Horizontal dashed gridlines, caliper ticks & dual Y-axis ticks (no axis title text)
  const yGridParts = [];
  for (let i = 0; i <= scales.intervals; i++) {
    const lv = i * scales.locStep;
    const sv = i * scales.starStep;
    const y = syLoc(lv);
    const dash = i > 0 && i < scales.intervals ? ' stroke-dasharray="2 3"' : '';
    yGridParts.push(
      `<line x1="${ML}" y1="${fmt(y)}" x2="${ML + PW}" y2="${fmt(y)}" stroke="${i === 0 ? t.ink : t.gridH}" stroke-width="${i === 0 ? 1.3 : 0.85}"${dash}/>`,
    );
    yGridParts.push(
      `<line x1="${ML - 5}" y1="${fmt(y)}" x2="${ML}" y2="${fmt(y)}" stroke="${t.ink}" stroke-width="1"/>`,
    );
    yGridParts.push(
      `<line x1="${ML + PW}" y1="${fmt(y)}" x2="${ML + PW + 5}" y2="${fmt(y)}" stroke="${t.ink}" stroke-width="1"/>`,
    );
    yGridParts.push(
      `<text x="${ML - 10}" y="${fmt(y + 3.5)}" text-anchor="end" class="ax-l">${escapeXml(formatLocTick(lv, scales.locStep))}</text>`,
    );
    yGridParts.push(
      `<text x="${ML + PW + 10}" y="${fmt(y + 3.5)}" text-anchor="start" class="ax-r">${escapeXml(formatStarTick(sv, scales.starStep))}</text>`,
    );
  }

  // Monthly X-axis gridlines & top/bottom caliper ticks
  const xGridParts = [];
  for (const tk of ticks) {
    const x = sx(tk.ts);
    if (x < ML - 1 || x > ML + PW + 1) continue;
    xGridParts.push(
      `<line x1="${fmt(x)}" y1="${MT}" x2="${fmt(x)}" y2="${fmt(baseY)}" stroke="${t.gridV}" stroke-width="0.8"/>`,
    );
    xGridParts.push(
      `<line x1="${fmt(x)}" y1="${fmt(baseY)}" x2="${fmt(x)}" y2="${fmt(baseY + 6)}" stroke="${t.ink}" stroke-width="1.1"/>`,
    );
    xGridParts.push(
      `<line x1="${fmt(x)}" y1="${MT - 5}" x2="${fmt(x)}" y2="${MT}" stroke="${t.inkMuted}" stroke-width="0.9"/>`,
    );
    xGridParts.push(
      `<text x="${fmt(x)}" y="${fmt(baseY + 21)}" text-anchor="middle" class="ax-x">${tk.label}</text>`,
    );
  }

  // Separate minor releases and x.x.0 major milestones
  const minorReleases = [];
  const majorReleases = [];
  const allDots = [];
  for (const r of releases) {
    const x = sx(r.commitTs);
    const y = syLoc(r.total);
    if (isMajorReleaseTag(r.tag)) {
      const strong = isSemverMajorTag(r.tag);
      majorReleases.push({ ...r, x, y });
      allDots.push({ x, y, r: strong ? 5.5 : 4.5 });
    } else {
      minorReleases.push({ ...r, x, y });
      allDots.push({ x, y, r: 2.3 });
    }
  }

  const exLoc = sx(lastCommit.ts);
  const eyLoc = syLoc(lastCommit.total);
  const exStar = sx(lastStar.ts);
  const eyStar = syStar(lastStar.stars);
  allDots.push({ x: exLoc, y: eyLoc, r: 4.5 }, { x: exStar, y: eyStar, r: 4.5 });

  // Deterministic collision-free placement for x.x.0 milestone labels
  const placedMilestones = placeMilestoneLabels(majorReleases, {
    plotBounds: { x1: ML, y1: MT, x2: ML + PW, y2: baseY },
    locSegments: buildSegments(simplifyPolyline(rawLocCoords, 1.2)),
    starSegments: buildSegments(simplifyPolyline(rawStarCoords, 1.2)),
    allDots,
    reservedRects: [
      { x1: exLoc - 14, y1: eyLoc - 14, x2: exLoc + 10, y2: eyLoc + 10 },
      { x1: exStar - 14, y1: eyStar - 14, x2: exStar + 10, y2: eyStar + 10 },
    ],
  });

  const minorMarksSvg = minorReleases
    .map(
      (r) =>
        `<rect x="${fmt(r.x - 1.6)}" y="${fmt(r.y - 1.6)}" width="3.2" height="3.2" transform="rotate(45 ${fmt(r.x)} ${fmt(r.y)})" fill="${t.bg}" stroke="${t.loc}" stroke-width="1.05"/>` +
        `<line x1="${fmt(r.x)}" y1="${fmt(baseY - 4)}" x2="${fmt(r.x)}" y2="${fmt(baseY)}" stroke="${t.loc}" stroke-opacity="${t.rugOpacity}" stroke-width="0.8"/>`,
    )
    .join('\n    ');

  const leadersSvg = [];
  const majorMarksSvg = [];
  const tagsSvg = [];

  for (const p of placedMilestones) {
    leadersSvg.push(
      `<path d="${elbowLeaderPath(p.x, p.y, p.tx, p.ty)}" fill="none" stroke="${p.strong ? t.leaderStrong : t.leaderMinor}" stroke-width="${p.strong ? 1.15 : 0.9}" stroke-opacity="${p.strong ? 0.85 : 0.65}"/>`,
    );

    if (p.strong) {
      majorMarksSvg.push(
        `<rect x="${fmt(p.x - 3.8)}" y="${fmt(p.y - 3.8)}" width="7.6" height="7.6" fill="${t.strongBar}" stroke="${t.bg}" stroke-width="1.6"/>`,
      );
      tagsSvg.push(
        `<g><rect x="${fmt(p.rect.x1)}" y="${fmt(p.rect.y1)}" width="${p.bw}" height="${p.bh}" fill="${t.strongFill}" fill-opacity="0.97" stroke="${t.strongStroke}" stroke-width="1.25"/><rect x="${fmt(p.rect.x1)}" y="${fmt(p.rect.y1)}" width="3.2" height="${p.bh}" fill="${t.strongBar}"/><text x="${fmt(p.cx + 1.5)}" y="${fmt(p.cy + 4)}" text-anchor="middle" class="tag-strong">${escapeXml(p.tag)}</text></g>`,
      );
    } else {
      majorMarksSvg.push(
        `<rect x="${fmt(p.x - 2.9)}" y="${fmt(p.y - 2.9)}" width="5.8" height="5.8" transform="rotate(45 ${fmt(p.x)} ${fmt(p.y)})" fill="${t.loc}" stroke="${t.bg}" stroke-width="1.35"/>`,
      );
      tagsSvg.push(
        `<g><rect x="${fmt(p.rect.x1)}" y="${fmt(p.rect.y1)}" width="${p.bw}" height="${p.bh}" fill="${t.minorFill}" fill-opacity="0.95" stroke="${t.minorStroke}" stroke-width="0.9"/><text x="${fmt(p.cx)}" y="${fmt(p.cy + 3.8)}" text-anchor="middle" class="tag-minor">${escapeXml(p.tag)}</text></g>`,
      );
    }
  }

  const cross = (cx, cy) =>
    `<path d="M ${cx - 5},${cy} L ${cx + 5},${cy} M ${cx},${cy - 5} L ${cx},${cy + 5}" stroke="${t.ink}" stroke-width="0.9" stroke-opacity="0.45"/>`;

  const hatchId = `bpHatch_${themeName}`;
  const dotsId = `bpDots_${themeName}`;
  const logoGradId = `weqLogo_${themeName}`;
  const sansFont = `-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif`;
  const monoFont = `ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace`;

  const [repoOwner, repoName] = (dataset.repo || 'DevvveQ/WeQ').split('/');
  const titleSvg = repoName
    ? `<text x="70" y="52"><tspan class="brand-owner">${escapeXml(repoOwner)}</tspan><tspan class="brand-slash" dx="6">/</tspan><tspan class="brand" dx="6">${escapeXml(repoName)}</tspan></text>`
    : `<text x="70" y="52" class="brand">${escapeXml(repoOwner || 'WeQ')}</text>`;

  // Dynamic right-aligned header spec cells so large numbers or tags never overflow
  const locStr = lastCommit.total.toLocaleString('en-US');
  const starStr = lastStar.stars.toLocaleString('en-US');
  const relStr = releases.length.toLocaleString('en-US');
  const specPadL = 18;
  const specPadR = 22;
  const charW18 = 10.9;
  const charWLabel = 6.7;
  const deltaGap = 11;

  const specCells = [
    {
      w: Math.max(
        164,
        Math.ceil(Math.max(locStr.length * charW18, 18 + 'LINES OF CODE'.length * charWLabel)) +
          specPadL +
          specPadR,
      ),
      render: (x) =>
        `  <rect x="${x + specPadL}" y="27" width="12" height="3" fill="${t.loc}"/>\n` +
        `  <text x="${x + specPadL + 18}" y="32" class="spec-k">LINES OF CODE</text>\n` +
        `  <text x="${x + specPadL}" y="58" class="spec-loc">${locStr}</text>`,
    },
    {
      w: Math.max(
        114,
        Math.ceil(Math.max(starStr.length * charW18, 18 + 'STARS'.length * charWLabel)) +
          specPadL +
          specPadR,
      ),
      render: (x) =>
        `  <rect x="${x + specPadL}" y="27" width="12" height="3" fill="${t.star}"/>\n` +
        `  <text x="${x + specPadL + 18}" y="32" class="spec-k">STARS</text>\n` +
        `  <text x="${x + specPadL}" y="58" class="spec-star">${starStr}</text>`,
    },
    {
      w: Math.max(
        122,
        Math.ceil(Math.max(relStr.length * charW18, 18 + 'RELEASES'.length * charWLabel)) +
          specPadL +
          specPadR,
      ),
      render: (x) =>
        `  <rect x="${x + specPadL + 2}" y="25" width="6" height="6" transform="rotate(45 ${x + specPadL + 5} 28)" fill="${t.ink}"/>\n` +
        `  <text x="${x + specPadL + 16}" y="32" class="spec-k">RELEASES</text>\n` +
        `  <text x="${x + specPadL}" y="58" class="spec-rel">${relStr}</text>`,
    },
  ];

  if (sinceLatestRelease?.tag) {
    const addStr = `+${Math.max(0, sinceLatestRelease.additions || 0).toLocaleString('en-US')}`;
    const delStr = `-${Math.max(0, sinceLatestRelease.deletions || 0).toLocaleString('en-US')}`;
    const relTag = sinceLatestRelease.tag;
    const deltaValW = (addStr.length + delStr.length) * charW18 + deltaGap;
    const deltaLabelW = 18 + `SINCE ${relTag}`.length * charWLabel;
    specCells.push({
      w: Math.max(200, Math.ceil(Math.max(deltaValW, deltaLabelW)) + specPadL + specPadR),
      render: (x) => {
        const bx = x + specPadL;
        return (
          `  <rect x="${bx}" y="27" width="5.5" height="3" fill="${t.add}"/>\n` +
          `  <rect x="${bx + 6.5}" y="27" width="5.5" height="3" fill="${t.del}"/>\n` +
          `  <text x="${bx + 18}" y="32" class="spec-k">SINCE <tspan class="spec-k-tag">${escapeXml(relTag)}</tspan></text>\n` +
          `  <text x="${bx}" y="58" class="spec-delta"><tspan class="spec-add">${addStr}</tspan><tspan dx="${deltaGap}" class="spec-del">${delStr}</tspan></text>`
        );
      },
    });
  }

  const specRightEdge = W - 14;
  const specTotalW = specCells.reduce((sum, cell) => sum + cell.w, 0);
  let specCurX = specRightEdge - specTotalW;
  const specDividersSvg = [];
  const specContentsSvg = [];
  for (const cell of specCells) {
    specDividersSvg.push(
      `  <line x1="${specCurX}" y1="14" x2="${specCurX}" y2="74" stroke="${t.frameOuter}" stroke-width="0.9"/>`,
    );
    specContentsSvg.push(cell.render(specCurX));
    specCurX += cell.w;
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeXml(dataset.repo || 'DevvveQ/WeQ')} Lines of Code and GitHub Stars">
  <defs>
    <pattern id="${hatchId}" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="7" stroke="${t.loc}" stroke-opacity="${t.locHatchOpacity}" stroke-width="1.1"/>
    </pattern>
    <pattern id="${dotsId}" width="16" height="16" patternUnits="userSpaceOnUse">
      <circle cx="1" cy="1" r="0.6" fill="${t.dotBg}" fill-opacity="${t.dotBgOpacity}"/>
    </pattern>
    <linearGradient id="${logoGradId}" x1="0%" y1="100%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${t.logoStart}"/>
      <stop offset="55%" stop-color="${t.logoMid}"/>
      <stop offset="100%" stop-color="${t.logoEnd}"/>
    </linearGradient>
    <style>
      text { font-variant-numeric: tabular-nums; }
      .brand { font-family: ${sansFont}; font-size: 22px; font-weight: 800; fill: ${t.ink}; letter-spacing: -0.02em; }
      .brand-owner { font-family: ${sansFont}; font-size: 22px; font-weight: 500; fill: ${t.inkSub}; letter-spacing: -0.015em; }
      .brand-slash { font-family: ${monoFont}; font-size: 20px; font-weight: 400; fill: ${t.inkMuted}; }
      .spec-k { font-family: ${monoFont}; font-size: 9.5px; font-weight: 600; fill: ${t.inkMuted}; letter-spacing: 0.1em; }
      .spec-k-tag { fill: ${t.specTag}; letter-spacing: 0.04em; }
      .spec-loc { font-family: ${monoFont}; font-size: 18px; font-weight: 700; fill: ${t.loc}; }
      .spec-star { font-family: ${monoFont}; font-size: 18px; font-weight: 700; fill: ${t.star}; }
      .spec-rel { font-family: ${monoFont}; font-size: 18px; font-weight: 700; fill: ${t.ink}; }
      .spec-delta { font-family: ${monoFont}; font-size: 18px; font-weight: 700; }
      .spec-add { fill: ${t.add}; }
      .spec-del { fill: ${t.del}; }
      .ax-l { font-family: ${monoFont}; font-size: 11px; font-weight: 500; fill: ${t.loc}; }
      .ax-r { font-family: ${monoFont}; font-size: 11px; font-weight: 500; fill: ${t.starAxis}; }
      .ax-x { font-family: ${monoFont}; font-size: 11px; font-weight: 500; fill: ${t.inkSub}; }
      .tag-strong { font-family: ${monoFont}; font-size: 11px; font-weight: 700; fill: ${t.strongText}; }
      .tag-minor { font-family: ${monoFont}; font-size: 10.5px; font-weight: 600; fill: ${t.minorText}; }
    </style>
  </defs>

  <rect width="${W}" height="${H}" fill="${t.bg}"/>
  <rect x="10" y="10" width="${W - 20}" height="${H - 20}" fill="none" stroke="${t.frameOuter}" stroke-width="1.3"/>
  <rect x="14" y="14" width="${W - 28}" height="${H - 28}" fill="none" stroke="${t.frameInner}" stroke-width="0.5" stroke-opacity="${t.frameInnerOpacity}"/>

  <line x1="14" y1="74" x2="${W - 14}" y2="74" stroke="${t.frameOuter}" stroke-width="1.05"/>

  <g transform="translate(28, 28) scale(0.32)">
    <path d="${WEQ_LOGO_PATH}" fill="url(#${logoGradId})" fill-rule="evenodd"/>
  </g>
  ${titleSvg}

${specDividersSvg.join('\n')}

${specContentsSvg.join('\n\n')}

  <rect x="${ML}" y="${MT}" width="${PW}" height="${PH}" fill="url(#${dotsId})"/>
  <rect x="${ML}" y="${MT}" width="${PW}" height="${PH}" fill="none" stroke="${t.plotFrame}" stroke-width="0.9" stroke-opacity="${t.plotFrameOpacity}"/>

  <g>
    ${yGridParts.join('\n    ')}
    ${xGridParts.join('\n    ')}
    ${cross(ML, MT)}
    ${cross(ML + PW, MT)}
    ${cross(ML, baseY)}
    ${cross(ML + PW, baseY)}
  </g>

  <path d="${locAreaD}" fill="url(#${hatchId})"/>
  <g>
    <path d="${starLineD}" fill="none" stroke="${t.star}" stroke-width="2.1" stroke-linejoin="round"/>
    <circle cx="${fmt(exStar)}" cy="${fmt(eyStar)}" r="3.6" fill="${t.star}" stroke="${t.bg}" stroke-width="1.5"/>
  </g>
  <path d="${locLineD}" fill="none" stroke="${t.loc}" stroke-width="2.15" stroke-linejoin="round"/>

  <g>
    ${leadersSvg.join('\n    ')}
  </g>
  <g>
    ${minorMarksSvg}
  </g>
  <g>
    ${majorMarksSvg.join('\n    ')}
    <rect x="${fmt(exLoc - 3.5)}" y="${fmt(eyLoc - 3.5)}" width="7" height="7" fill="${t.loc}" stroke="${t.bg}" stroke-width="1.5"/>
  </g>
  <g>
    ${tagsSvg.join('\n    ')}
  </g>
</svg>
`;

  return { svg, placedMilestones, scales };
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    repoDir: process.cwd(),
    repoSlug: process.env.GITHUB_REPOSITORY || 'DevvveQ/WeQ',
    ref: 'dev',
    outDir: path.join(process.cwd(), '.tmp-stats'),
    inputJson: '',
    writeJson: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo-dir') opts.repoDir = path.resolve(argv[++i]);
    else if (arg === '--repo') opts.repoSlug = argv[++i];
    else if (arg === '--ref') opts.ref = argv[++i];
    else if (arg === '--out-dir') opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--input-json') opts.inputJson = path.resolve(argv[++i]);
    else if (arg === '--write-json') opts.writeJson = path.resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

async function main() {
  const t0 = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  let dataset;

  if (opts.inputJson) {
    dataset = JSON.parse(fs.readFileSync(opts.inputJson, 'utf8'));
  } else {
    const token = resolveGithubToken();
    const gh = await fetchGitHubMetadata(opts.repoSlug, token);
    const gitData = await collectGitHistory(opts.repoDir, opts.ref, gh.releases);
    dataset = {
      generatedAt: new Date().toISOString(),
      repo: opts.repoSlug,
      ref: opts.ref,
      createdTs: gh.createdTs,
      commits: gitData.devChain,
      releases: gitData.releases,
      sinceLatestRelease: gitData.sinceLatestRelease,
      stars: gh.stars,
    };
    if (opts.writeJson) {
      fs.mkdirSync(path.dirname(opts.writeJson), { recursive: true });
      fs.writeFileSync(opts.writeJson, JSON.stringify(dataset));
    }
  }

  fs.mkdirSync(opts.outDir, { recursive: true });
  const light = renderStatsSvg(dataset, 'light');
  const dark = renderStatsSvg(dataset, 'dark');

  const lightPath = path.join(opts.outDir, 'repo-stats-light.svg');
  const darkPath = path.join(opts.outDir, 'repo-stats-dark.svg');
  fs.writeFileSync(lightPath, light.svg, 'utf8');
  fs.writeFileSync(darkPath, dark.svg, 'utf8');

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const lastCommit = dataset.commits[dataset.commits.length - 1];
  const lastStar = dataset.stars[dataset.stars.length - 1];
  const deltaSummary = dataset.sinceLatestRelease
    ? `, since ${dataset.sinceLatestRelease.tag}=+${dataset.sinceLatestRelease.additions}/-${dataset.sinceLatestRelease.deletions}`
    : '';
  console.log(
    `Generated light (${Buffer.byteLength(light.svg)} B) & dark (${Buffer.byteLength(dark.svg)} B) SVGs in ${elapsed}s | commits=${dataset.commits.length}, releases=${dataset.releases.length}, loc=${lastCommit.total}, stars=${lastStar?.stars ?? 0}${deltaSummary}`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
