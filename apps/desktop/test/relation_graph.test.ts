// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PACKED_LINK_EDGE_THRESHOLD,
  packedLinkForce,
  packLinkEdges,
} from '../src/renderer/src/components/relationGraph/graphLinkForce';
import {
  buildCompactPeopleGraph,
  packCompactPeopleLinks,
} from '../src/renderer/src/components/relationGraph/graphTopology';
import { forEachIntersection } from '../src/renderer/src/components/relationGraph/intersections';
import {
  createGraphSimulation,
  fitGraphView,
} from '../src/renderer/src/components/relationGraph/graphLayout';
import {
  GRAPH_LABEL_MIN_SCREEN_RADIUS,
  graphLabelVisible,
  indexGraphHit,
  indexGraphRender,
} from '../src/renderer/src/components/relationGraph/graphRender';
import {
  buildGraph,
  buildOverlapModel,
  graphNodeLabel,
  SELF_ID,
} from '../src/renderer/src/components/relationGraph/graphModel';
import type {
  BuiltGraph,
  GEdge,
  GNode,
  GraphSettings,
  RelationGraphData,
} from '../src/renderer/src/components/relationGraph/types';
import {
  graphAvatarImage,
  observeGraphAvatarLoads,
} from '../src/renderer/src/components/relationGraph/graphAvatarImages';
import { physicsFixture } from './support/relation-physics-fixtures';
import {
  GPU_EDGE_CSS_PIXEL_THRESHOLD,
  graphEdgePixelRatio,
} from '../src/renderer/src/components/relationGraph/graphEdgeGpu';
import { graphCommunitySpacingForce } from '../src/renderer/src/components/relationGraph/graphCommunitySpacing';
import * as d3 from 'd3';
import { forceCollide, forceLink, forceManyBody, forceSimulation } from 'd3';
import {
  preparedChargeForce,
  preparedCollisionForce,
} from '../src/renderer/src/components/relationGraph/graphTreeForces';
import { performance } from 'node:perf_hooks';

describe('relation_graph_algorithms', () => {
  const settings: GraphSettings = {
    mode: 'people',
    nodeLimit: 500,
    minCommon: 2,
    friendsOnly: false,
    intimacySize: false,
    groupLevelSize: false,
    groupFilterMode: 'all',
    groupFilter: [],
    overlapGroupLimit: 3,
    overlapThreshold: 1,
    overlapDirection: 'large',
    overlapSort: 'overlap',
    showAvatars: false,
    showValues: true,
  };

  function fixture(count: number, groups: number, width: number): RelationGraphData {
    return {
      selfUin: '',
      scannedGroups: groups,
      builtAt: 0,
      nodes: Array.from({ length: count }, (_, i) => ({
        uid: `u${i}`,
        uin: '',
        nick: `成员${i}`,
        card: '',
        groupCount: width,
        groupCodes: Array.from({ length: width }, (_, j) => `g${(i * 13 + j) % groups}`),
        intimacy: i,
        isFriend: i % 2 === 0,
      })),
      groups: Array.from({ length: groups }, (_, i) => ({
        code: `g${i}`,
        name: `群${i}`,
        memberCount: 100,
        sharedCount: 10,
        myLevel: 0,
      })),
    };
  }

  function brute(rows: string[][], minimum: number) {
    const sets = rows.map((row) => new Set(row));
    const pairs: number[][] = [];
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        let weight = 0;
        for (const value of sets[i]) if (sets[j].has(value)) weight++;
        if (weight >= minimum) pairs.push([i, j, weight]);
      }
    }
    return pairs;
  }

  describe('精确自适应交集', () => {
    it('单个热门群不产生二次方无效候选；稀有前缀不漏计真实关系', () => {
      const rows = Array.from({ length: 300 }, (_, i) => [
        '热门群',
        `独有${i}`,
        `小圈${Math.floor(i / 3)}`,
      ]);
      for (const minimum of [2, 3]) {
        const actual: number[][] = [];
        forEachIntersection(rows, minimum, (a, b, weight) => actual.push([a, b, weight]));
        expect(actual).toEqual(brute(rows, minimum));
      }
    });

    it('前缀次序在不同集合长度、相同频次及输入顺序下保持精确', () => {
      const rows = Array.from({ length: 240 }, (_, i) => {
        const values = [
          '热门',
          `独有${i}`,
          ...Array.from({ length: (i % 5) + 1 }, (_, j) => `圈${Math.floor(i / 4) + j}`),
        ];
        return i % 2 ? values.reverse() : values;
      });
      for (const minimum of [2, 3, 4, 5, 6]) {
        const actual: number[][] = [];
        forEachIntersection(rows, minimum, (a, b, weight) => actual.push([a, b, weight]));
        expect(actual).toEqual(brute(rows, minimum));
      }
    });
    it.each([
      [100, 800, 4],
      [100, 64, 64],
      [120, 97, 40],
      [80, 8, 2],
    ])('%i 行、%i 特征、每行 %i 项与独立朴素实现一致', (count, groups, width) => {
      const rows = fixture(count, groups, width).nodes.map((node) => node.groupCodes);
      for (const minimum of [1, 2, 4, width + 1]) {
        const actual: number[][] = [];
        forEachIntersection(rows, minimum, (a, b, weight) => actual.push([a, b, weight]));
        expect(actual).toEqual(brute(rows, minimum));
      }
    });

    it('空集合、重复项、位 31/32/63 边界及不存在的交集', () => {
      const all = Array.from({ length: 65 }, (_, i) => `${i}`);
      const rows = [[], all, [...all, '0', '32'], ['31', '32', '63'], ['outside']];
      const actual: number[][] = [];
      forEachIntersection(rows, 1, (a, b, weight) => actual.push([a, b, weight]));
      expect(actual).toEqual(brute(rows, 1));
    });
  });

  describe('群交集模型与渲染索引', () => {
    it('数组拓扑保留边顺序、圈子、弹簧及 Canvas 分组', () => {
      const data = fixture(80, 14, 7);
      data.nodes[0].intimacy = 1800;
      const options: GraphSettings = {
        ...settings,
        groupFilterMode: 'blacklist',
        groupFilter: ['g4'],
      };
      const original = buildGraph(data, options);
      expect(
        original.edges.find((edge) => edge.source === SELF_ID && edge.target === 'u0'),
      ).toMatchObject({ dist: 360 / Math.sqrt(6), strength: 0.006 });
      const compact = buildCompactPeopleGraph(data, options);
      const { endpoints, weights } = compact.topology;
      expect(compact.nodes.map((node) => [node.id, node.community])).toEqual(
        original.nodes.map((node) => [node.id, node.community]),
      );
      expect(compact.communityCount).toBe(original.communityCount);
      expect(packCompactPeopleLinks(compact)).toEqual(
        packLinkEdges(original.nodes, original.edges),
      );
      const edges = Array.from(weights, (weight, i) => ({
        source: compact.nodes[endpoints[2 * i]!]!.id,
        target: compact.nodes[endpoints[2 * i + 1]!]!.id,
        weight,
      }));
      expect(edges).toEqual(
        original.edges.map(({ source, target, weight }) => ({ source, target, weight })),
      );
      const render = indexGraphRender(compact);
      const reference = indexGraphRender(original);
      for (const id of [compact.nodes[0]!.id, compact.nodes.at(-1)!.id, 'absent']) {
        expect([...render.adjacent.get(id)!]).toEqual([...(reference.adjacent.get(id) ?? [])]);
        expect(render.incident.get(id)).toEqual(reference.incident.get(id) ?? []);
      }
      expect(
        render.batches.map(({ self, width, edges: indices }) => ({
          self,
          width,
          edges: Array.from(indices as Uint32Array, (i) => edges[i]!),
        })),
      ).toEqual(
        reference.batches.map(({ self, width, edges }) => ({
          self,
          width,
          edges: edges.map(({ source, target, weight }) => ({
            source: source.id,
            target: target.id,
            weight,
          })),
        })),
      );
    });

    it('外围群聊参与自动取景时仍可辨认', () => {
      const data = fixture(35, 16, 12);
      const sharedGroupCodes = data.groups.slice(0, 12).map((group) => group.code);
      for (const person of data.nodes) person.groupCodes = sharedGroupCodes;
      for (const [index, group] of data.groups.entries()) {
        group.sharedCount = index < 12 ? 35 : 0;
        group.myLevel = index < 12 ? 50 : 0;
      }
      data.groups[0].myLevel = 100;
      const graph = buildGraph(data, { ...settings, mode: 'groups' });
      for (const target of ['g0', 'g1']) {
        expect(
          graph.edges.find((edge) => edge.source === SELF_ID && edge.target === target),
        ).toMatchObject({ dist: 380 / Math.sqrt(35), strength: 0.06 });
      }
      createGraphSimulation(graph).stop().tick(300);
      const { scale } = fitGraphView(graph.nodes, 390, 520, 80);
      expect(graph.nodes).toHaveLength(17);
      expect(graph.edges).toHaveLength(82); // 66 条群间交集，16 条本人连线
      expect(Math.min(...graph.nodes.map((node) => 2 * node.radius * scale))).toBeGreaterThan(24);
    });

    it('密集群聊网络的圈子仍能分辨', () => {
      const groupsPerCommunity = 24;
      const data = fixture(140, 99, groupsPerCommunity);
      for (const [index, person] of data.nodes.entries()) {
        const start = Math.floor(index / 35) * groupsPerCommunity;
        person.groupCodes = data.groups.slice(start, start + groupsPerCommunity).map((g) => g.code);
      }
      for (const [index, group] of data.groups.entries()) {
        group.sharedCount = index < 96 ? 35 : 0;
        group.myLevel = index < 96 ? 50 : 0;
      }
      const graph = buildGraph(data, { ...settings, mode: 'groups', minCommon: 5 });
      createGraphSimulation(graph).stop().tick(300);
      const { scale } = fitGraphView(graph.nodes, 390, 520, 80);
      const connected = graph.nodes.slice(0, 96);
      let gap = Infinity;
      for (const [i, a] of connected.entries()) {
        for (let j = i + 1; j < connected.length; j++) {
          const b = connected[j]!;
          if (a.community === b.community) continue;
          gap = Math.min(gap, Math.hypot(a.x - b.x, a.y - b.y) - a.radius - b.radius);
        }
      }
      expect(new Set(connected.map((group) => group.community)).size).toBe(4);
      expect(graph.edges).toHaveLength(4 * ((24 * 23) / 2) + 99);
      expect(gap * scale).toBeGreaterThan(20);
    });

    it('备注与原名分别保留，兼容无备注的旧数据', () => {
      const data = fixture(2, 4, 2);
      data.nodes[0].remark = ' 我的备注 ';
      const graph = buildGraph(data, settings);
      const person = graph.nodes[0];
      expect(person.label).toBe(data.nodes[0].nick);
      expect(graphNodeLabel(person)).toBe('我的备注');
      expect(graphNodeLabel(graph.nodes[1])).toBe(data.nodes[1].nick);
      data.groups[0].remark = ' 我的群备注 ';
      const { nodes: groups } = buildGraph(data, { ...settings, mode: 'groups' });
      expect(groups[0].label).toBe(data.groups[0].name);
      expect(graphNodeLabel(groups[0])).toBe('我的群备注');
      expect(graphNodeLabel(groups[1])).toBe(data.groups[1].name);
    });
    it('大量未显示的群不展开全量群对，排序仍计入全部重合贡献', () => {
      const model = buildOverlapModel(fixture(16, 512, 512), settings);
      expect(model.groups.map((group) => group.code)).toEqual(['g0', 'g1', 'g2']);
      expect(
        model.groups.every((group) => group.poolSize === 16 && group.overlapSum === 16 * 511),
      ).toBe(true);
      expect(model.pairs).toHaveLength(3);
      expect(model.pairs.every((pair) => pair.weight === 16 && pair.ratio === 1)).toBe(true);
      expect(model.totalPeople).toBe(16);
    });
    it.each([500, 1000])('%i 个节点保留全部精确关系，筛选仍发生在计数之前', (count) => {
      const data = fixture(count, 300, 6);
      const graph = buildGraph(data, { ...settings, nodeLimit: count });
      expect(graph.nodes).toHaveLength(count + 1);
      expect(
        graph.edges
          .filter((edge) => edge.source !== '__self__')
          .map((edge) => [Number(edge.source.slice(1)), Number(edge.target.slice(1)), edge.weight]),
      ).toEqual(
        brute(
          data.nodes.map((node) => node.groupCodes),
          2,
        ),
      );
      const filtered = buildGraph(data, {
        ...settings,
        friendsOnly: true,
        groupFilterMode: 'whitelist',
        groupFilter: ['g0', 'g1'],
      });
      expect(
        filtered.nodes.filter((node) => node.kind === 'person').every((node) => node.isFriend),
      ).toBe(true);
      expect(
        filtered.edges
          .filter((edge) => edge.source !== '__self__')
          .every((edge) => edge.weight === 2),
      ).toBe(true);
    });

    it('重合排序保留未选中群的贡献；群对、人数、零交集与朴素计数一致', () => {
      const data = fixture(100, 11, 4);
      for (const overlapSort of ['overlap', 'name', 'size'] as const) {
        for (const overlapDirection of ['small', 'large'] as const) {
          const options = { ...settings, overlapSort, overlapDirection };
          const model = buildOverlapModel(data, options);
          const pool = (code: string) =>
            data.nodes.filter((node) => node.groupCodes.includes(code));
          for (const group of model.groups) {
            expect(group.poolSize).toBe(pool(group.code).length);
            expect(group.overlapSum).toBe(
              pool(group.code).reduce((sum, node) => sum + node.groupCodes.length - 1, 0),
            );
          }
          const expected = new Map<string, number>();
          for (let i = 0; i < model.groups.length; i++) {
            for (let j = i + 1; j < model.groups.length; j++) {
              const [a, b] = [model.groups[i].code, model.groups[j].code].sort();
              const weight = pool(a).filter((node) => node.groupCodes.includes(b)).length;
              if (
                overlapDirection === 'small'
                  ? weight <= options.overlapThreshold
                  : weight >= options.overlapThreshold
              )
                expected.set(`${a}|${b}`, weight);
            }
          }
          expect(new Map(model.pairs.map((pair) => [`${pair.a}|${pair.b}`, pair.weight]))).toEqual(
            expected,
          );
        }
      }
    });

    it('群模式精确计数与好友过滤无关，索引缓存邻接和全部连线', () => {
      const data = fixture(100, 10, 4);
      const graph = buildGraph(data, { ...settings, mode: 'groups', friendsOnly: true });
      const rows = data.groups.map((group) =>
        data.nodes.filter((node) => node.groupCodes.includes(group.code)).map((node) => node.uid),
      );
      expect(
        graph.edges
          .filter((edge) => edge.source !== '__self__')
          .map((edge) => [Number(edge.source.slice(1)), Number(edge.target.slice(1)), edge.weight]),
      ).toEqual(brute(rows, 2));
      createGraphSimulation(graph).stop();
      const index = indexGraphRender(graph);
      expect(index.batches.flatMap((batch) => batch.edges)).toHaveLength(graph.edges.length);
      expect(index.adjacent.get('__self__')?.size).toBe(10);
      expect(index.incident.get('__self__')).toHaveLength(10);
      graph.nodes[0].x = 321;
      expect(
        index.incident
          .get(graph.nodes[0].id)
          ?.some((edge) => edge.source.x === 321 || edge.target.x === 321),
      ).toBe(true);
    });

    it('空间命中与反向线性扫描一致，重合坐标保留后画优先', () => {
      const graph = buildGraph(fixture(100, 20, 2), settings);
      graph.nodes.forEach((node, i) => {
        node.x = (i % 10) * 30;
        node.y = Math.floor(i / 10) * 30;
      });
      graph.nodes[1].x = graph.nodes[0].x;
      graph.nodes[1].y = graph.nodes[0].y;
      graph.nodes[2].radius = 45;
      const hit = indexGraphHit(graph.nodes);
      for (let x = -30; x <= 340; x += 7) {
        for (let y = -30; y <= 340; y += 11) {
          expect(hit(x, y)).toBe(
            graph.nodes.findLast(
              (node) => (node.x - x) ** 2 + (node.y - y) ** 2 <= (node.radius + 2) ** 2,
            ) ?? null,
          );
        }
      }
    });
  });
});

describe('relation_graph_avatars', () => {
  class AvatarImage {
    static requests: AvatarImage[] = [];
    complete = false;
    naturalWidth = 0;
    src = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor() {
      AvatarImage.requests.push(this);
    }

    finish(ok: boolean) {
      this.complete = true;
      this.naturalWidth = ok ? 100 : 0;
      (ok ? this.onload : this.onerror)?.();
    }

    removeAttribute(name: string) {
      if (name === 'src') this.src = '';
    }
  }

  beforeEach(() => {
    AvatarImage.requests = [];
    vi.useFakeTimers();
    vi.stubGlobal('Image', AvatarImage);
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('可见头像分批启动，加载完成后沿用原图，后台只复用已有图片', () => {
    const images = new Map<string, HTMLImageElement>();
    const urls = Array.from({ length: 30 }, (_, i) => `/_media/avatar?uin=${i}&v=big`);
    const frame = () => urls.map((url) => graphAvatarImage(images, url, true));

    frame();
    expect(AvatarImage.requests).toHaveLength(8);
    expect(frame().every((image) => image === null)).toBe(true);
    expect(AvatarImage.requests).toHaveLength(8);

    const first = AvatarImage.requests[0]!;
    first.finish(true);
    expect(first.src).toBe(urls[0]);
    expect(graphAvatarImage(images, urls[0]!, false)).toBe(first);
    expect(graphAvatarImage(images, urls[8]!, false)).toBeNull();
    expect(AvatarImage.requests).toHaveLength(8);
    frame();
    expect(AvatarImage.requests).toHaveLength(9);
    expect(AvatarImage.requests.at(-1)?.src).toBe(urls[8]);
  });

  it('关掉旧图后仍计入已发出的请求，失败释放额度并唤醒当前图', () => {
    const oldImages = new Map<string, HTMLImageElement>();
    const newImages = new Map<string, HTMLImageElement>();
    const oldDraw = vi.fn();
    const newDraw = vi.fn();
    const closeOld = observeGraphAvatarLoads(oldDraw);
    for (let i = 0; i < 8; i++) graphAvatarImage(oldImages, `/old/${i}`, true);
    closeOld();
    const closeNew = observeGraphAvatarLoads(newDraw);
    try {
      graphAvatarImage(newImages, '/new/0', true);
      expect(AvatarImage.requests).toHaveLength(8);
      AvatarImage.requests[0]?.finish(false);
      expect(oldDraw).not.toHaveBeenCalled();
      expect(newDraw).toHaveBeenCalledOnce();
      graphAvatarImage(newImages, '/new/0', true);
      expect(AvatarImage.requests.at(-1)?.src).toBe('/new/0');
    } finally {
      closeNew();
    }
  });

  it('超时头像腾出额度，后续头像可以继续加载', () => {
    const images = new Map<string, HTMLImageElement>();
    for (let i = 0; i < 8; i++) graphAvatarImage(images, `/slow/${i}`, true);
    vi.runOnlyPendingTimers();
    expect(AvatarImage.requests.every((image) => !image.src)).toBe(true);
    graphAvatarImage(images, '/slow/8', true);
    expect(AvatarImage.requests.at(-1)?.src).toBe('/slow/8');
  });
});

describe('relation_graph_labels', () => {
  describe('关系图屏幕尺寸标签', () => {
    it('Worker 提前更新坐标时，命中仍使用用户已看到的画面', () => {
      const nodes = physicsFixture(4, 'star').nodes.slice(0, 2);
      const positions = new Float64Array([0, 0, 100, 0]);
      nodes[0]!.x = 500;
      nodes[1]!.x = 0;
      const hit = indexGraphHit(nodes, positions);
      expect(hit(0, 0)).toBe(nodes[0]);
      expect(hit(100, 0)).toBe(nodes[1]);
      expect(hit(500, 0)).toBeNull();
    });
    it('只有密集远景连线使用 CSS 像素，近景恢复屏幕像素比', () => {
      expect(graphEdgePixelRatio(GPU_EDGE_CSS_PIXEL_THRESHOLD - 1, 0.3, 2)).toBe(2);
      expect(graphEdgePixelRatio(GPU_EDGE_CSS_PIXEL_THRESHOLD, 0.3, 2)).toBe(1);
      expect(graphEdgePixelRatio(GPU_EDGE_CSS_PIXEL_THRESHOLD, 1, 2)).toBe(2);
      expect(graphEdgePixelRatio(GPU_EDGE_CSS_PIXEL_THRESHOLD, 0.3, 0.75)).toBe(0.75);
    });
    it('缩小后不因原始半径大或属于焦点邻居就铺满不可读标签', () => {
      for (const neighbour of [false, true])
        expect(graphLabelVisible({ kind: 'person', radius: 24 }, 0.3, false, neighbour)).toBe(
          false,
        );
    });
    it('自身和当前焦点始终可读', () => {
      expect(graphLabelVisible({ kind: 'self', radius: 24 }, 0.02, false, false)).toBe(true);
      expect(graphLabelVisible({ kind: 'person', radius: 10 }, 0.02, true, false)).toBe(true);
    });
    it('放大后沿用重要节点、邻居和近景的显示规则', () => {
      expect(graphLabelVisible({ kind: 'person', radius: 24 }, 1, false, false)).toBe(true);
      expect(graphLabelVisible({ kind: 'person', radius: 10 }, 2, false, false)).toBe(true);
      expect(
        graphLabelVisible(
          { kind: 'person', radius: GRAPH_LABEL_MIN_SCREEN_RADIUS },
          1,
          false,
          true,
        ),
      ).toBe(true);
      expect(graphLabelVisible({ kind: 'person', radius: 16 }, 1, false, false)).toBe(false);
    });
  });
});

describe('relation_graph_layout', () => {
  function fixture(count = 100, connected = true): BuiltGraph {
    const nodes: GNode[] = Array.from({ length: count }, (_, i) => ({
      id: `node-${i}`,
      kind: 'person',
      label: `成员 ${i}`,
      avatarUrl: null,
      community: connected ? Math.floor(i / 25) : i,
      weight: 100,
      radius: 14,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fx: null,
      fy: null,
    }));
    const edges: BuiltGraph['edges'] = [];
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; connected && j < count; j++) {
        if (nodes[i].community === nodes[j].community)
          edges.push({ source: nodes[i].id, target: nodes[j].id, weight: 2, dist: 140 });
      }
    }
    nodes.push({ ...nodes[0], id: '__self__', kind: 'self', radius: 26 });
    for (const node of nodes.slice(0, -1))
      edges.push({ source: '__self__', target: node.id, weight: 2, dist: 250, strength: 0.006 });
    return { nodes, edges, communityCount: connected ? Math.ceil(count / 25) : count };
  }

  describe('群交集紧凑布局', () => {
    it('重合初始坐标被分散，结果可重复，且不改变关系数量', () => {
      const graph = fixture();
      const other = fixture();
      const sim = createGraphSimulation(graph).stop();
      const second = createGraphSimulation(other).stop();
      expect(new Set(graph.nodes.map((n) => `${n.x},${n.y}`)).size).toBe(graph.nodes.length);
      expect(graph.nodes.map((n) => [n.x, n.y])).toEqual(other.nodes.map((n) => [n.x, n.y]));
      expect(graph.edges).toHaveLength(1300);
      sim.tick(240);
      second.tick(240);
      expect(graph.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(
        true,
      );
      expect(graph.nodes.map((n) => [n.x, n.y])).toEqual(other.nodes.map((n) => [n.x, n.y]));
    });

    it('模拟冷却后缩小圈间空白并保留圈内节点间距', () => {
      const before = fixture(50);
      const after = fixture(50);
      createGraphSimulation(before).force('community-spacing', null).stop().tick(300);
      createGraphSimulation(after).stop().tick(300);

      expect(fitGraphView(after.nodes, 1180, 620).scale).toBeGreaterThan(
        fitGraphView(before.nodes, 1180, 620).scale * 1.15,
      );
      for (let i = 0; i < 50; i++) {
        for (let j = i + 1; j < 50; j++) {
          const a = before.nodes[i]!;
          const b = before.nodes[j]!;
          if (a.community !== b.community) continue;
          const distance = Math.hypot(a.x - b.x, a.y - b.y);
          const c = after.nodes[i]!;
          const d = after.nodes[j]!;
          expect(Math.abs(Math.hypot(c.x - d.x, c.y - d.y) - distance)).toBeLessThan(
            distance * 0.035,
          );
        }
      }
    });

    it('收拢时整圈平移且保持间隔，拖动固定节点期间不参与', () => {
      const nodes = fixture(4).nodes.slice(0, 4);
      for (let i = 0; i < nodes.length; i++) {
        Object.assign(nodes[i]!, { community: i < 2 ? 0 : 1, x: i < 2 ? i * 36 : 500 + i * 36 });
      }
      const force = graphCommunitySpacingForce();
      force.initialize?.(nodes, () => 0.5);
      const original = nodes.map((node) => node.x);

      nodes[0]!.fx = nodes[0]!.x;
      force(0.001);
      expect(nodes.map((node) => node.x)).toEqual(original);

      nodes[0]!.fx = null;
      for (let tick = 0; tick < 40; tick++) force(0.001);
      expect(nodes[1]!.x - nodes[0]!.x).toBeCloseTo(original[1]! - original[0]!);
      expect(nodes[3]!.x - nodes[2]!.x).toBeCloseTo(original[3]! - original[2]!);
      const gap = nodes[2]!.x - nodes[2]!.radius - nodes[1]!.x - nodes[1]!.radius;
      expect(gap).toBeGreaterThan(35);
      expect(gap).toBeLessThan(55);
    });

    it('高阈值下只连接自己的零散节点仍保持有限坐标', () => {
      const graph = fixture(200, false);
      const sim = createGraphSimulation(graph).stop();
      sim.tick(300);
      expect(graph.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
    });

    it('相同节点保留原位置与速度，新加入节点不堆在原点', () => {
      const graph = fixture(3);
      const old = { ...graph.nodes[0], x: 350, y: -120, vx: 2, vy: -1 };
      const sim = createGraphSimulation(graph, [old]).stop();
      expect(graph.nodes[0]).toMatchObject({ x: 350, y: -120, vx: 2, vy: -1 });
      expect(graph.nodes[1].x !== 0 || graph.nodes[1].y !== 0).toBe(true);
      sim.stop();
    });
  });

  describe('群交集自动取景', () => {
    it.each([
      [1180, 620, 90],
      [390, 280, 130],
      [320, 280, 150],
    ])('%i × %i 中头像与标签完整显示，避开 %i px 工具栏', (width, height, top) => {
      const graph = fixture(200, false);
      createGraphSimulation(graph).stop().tick(240);
      const view = fitGraphView(graph.nodes, width, height, top);
      for (const node of graph.nodes) {
        expect((node.x - node.radius - 24) * view.scale + view.x).toBeGreaterThanOrEqual(15);
        expect((node.x + node.radius + 24) * view.scale + view.x).toBeLessThanOrEqual(width - 15);
        expect((node.y - node.radius) * view.scale + view.y).toBeGreaterThanOrEqual(top - 0.001);
        expect((node.y + node.radius + 24) * view.scale + view.y).toBeLessThanOrEqual(height - 39);
      }
    });

    it('空图和暂时为零的容器尺寸不产生无穷或 NaN', () => {
      for (const nodes of [[], fixture(1).nodes]) {
        const view = fitGraphView(nodes, 0, 0, 100);
        expect(Object.values(view).every(Number.isFinite)).toBe(true);
      }
    });
  });
});

describe('relation_graph_link_force', () => {
  function referenceLink(edges: GEdge[]) {
    const id = (value: string | GNode) => (typeof value === 'string' ? value : value.id);
    const degree = new Map<string, number>();
    for (const edge of edges)
      for (const value of [edge.source, edge.target]) {
        const key = id(value);
        degree.set(key, (degree.get(key) ?? 0) + 1);
      }
    return forceLink<GNode, GEdge>(edges)
      .id((node) => node.id)
      .distance((edge) => edge.dist)
      .strength(
        (edge) =>
          edge.strength ?? 1 / Math.min(degree.get(id(edge.source))!, degree.get(id(edge.target))!),
      );
  }

  function compare(nodes: GNode[], edges: GEdge[], ticks: number) {
    const other = structuredClone(nodes);
    const actual = forceSimulation(nodes).force('link', packedLinkForce(edges)).stop();
    const referenceEdges = structuredClone(edges);
    const reference = forceSimulation(other).force('link', referenceLink(referenceEdges)).stop();
    actual.tick(ticks);
    reference.tick(ticks);
    const positions = (input: GNode[]) => input.map((node) => [node.x, node.y, node.vx, node.vy]);
    expect(positions(nodes)).toEqual(positions(other));
  }

  describe('密集图双精度连线内核', () => {
    it.each(['star', 'clusters', 'complete'] as const)('%s 与 D3 原公式逐步相同', (shape) => {
      const graph = physicsFixture(40, shape);
      compare(graph.nodes, graph.edges, 301);
    });
    it('重合位置、零轴、自环、重复边、显式零强度和固定节点仍使用相同随机序列', () => {
      const graph = physicsFixture(8, 'star');
      graph.nodes[0]!.fx = 0;
      graph.nodes[0]!.fy = 0;
      const edges: GEdge[] = [
        { source: 'person-0', target: 'person-0', weight: 1, dist: 0 },
        { source: 'person-0', target: 'person-1', weight: 1, dist: 30, strength: 0 },
        { source: 'person-0', target: 'person-1', weight: 1, dist: 20, strength: 0.3 },
        { source: 'person-2', target: 'person-0', weight: 1, dist: 40 },
      ];
      compare(graph.nodes, edges, 120);
    });
    it('打乱节点与边顺序、已有速度和断连节点仍保持轨迹', () => {
      const graph = physicsFixture(40, 'clusters');
      graph.nodes.reverse().forEach((node, i) => {
        node.x = i % 3;
        node.y = i % 5;
        node.vx = i / 7;
        node.vy = -i / 9;
      });
      compare(graph.nodes, graph.edges.toReversed().slice(5), 120);
    });
    it('跨块重排遇到零位移时，恢复原边序和随机扰动', () => {
      const graph = physicsFixture(365, 'complete');
      const nodes = graph.nodes;
      nodes.forEach((node, i) => {
        node.x = i + 0.1;
        node.y = i * i + 0.2;
      });
      const anchor = { ...nodes[0]!, id: 'anchor', x: 0, y: 0, vx: 0, vy: 0 };
      nodes.push(anchor, { ...anchor, id: 'overlap' });
      graph.edges.push({ source: anchor.id, target: 'overlap', weight: 1, dist: 30 });
      compare(nodes, graph.edges, 3);
    });
    it('阈值以上完整布局仍与四种原 D3 力的结果一致', () => {
      const graph = physicsFixture(160, 'complete');
      expect(graph.edges.length).toBeGreaterThan(PACKED_LINK_EDGE_THRESHOLD);
      const other = structuredClone(graph);
      const actual = createGraphSimulation(graph).stop();
      const original = createGraphSimulation(other).stop();
      original.force('link', referenceLink(other.edges));
      actual.tick(120);
      original.tick(120);
      expect(graph.nodes.map(({ x, y, vx, vy }) => [x, y, vx, vy])).toEqual(
        other.nodes.map(({ x, y, vx, vy }) => [x, y, vx, vy]),
      );
    });
  });

  it.each([-300, -100])(
    '斥力为 %i 时，预排四叉树在重合叶、不同半径和拖动下与 D3 逐步相同',
    (strength) => {
      const { nodes } = physicsFixture(150, 'clusters');
      for (const [i, node] of nodes.entries()) {
        node.x = 16 * (i % 5);
        node.y = 11 * (i % 6);
        node.radius = 8 + (i % 19);
        node.vx = 0;
        node.vy = 0;
      }
      const other = structuredClone(nodes);
      const preparedCharge = preparedChargeForce(strength);
      const referenceCharge = forceManyBody<GNode>().strength(strength);
      const actual = forceSimulation(nodes)
        .stop()
        .force('charge', preparedCharge)
        .force('collide', preparedCollisionForce());
      const reference = forceSimulation(other)
        .stop()
        .force('charge', referenceCharge)
        .force(
          'collide',
          forceCollide<GNode>()
            .radius((node) => node.radius + 3)
            .iterations(2),
        );
      const positions = (input: GNode[]) => input.map(({ x, y, vx, vy }) => [x, y, vx, vy]);
      for (let i = 0; i < 80; i++) {
        if (i === 40) {
          preparedCharge.setStrength(strength * 2.5);
          referenceCharge.strength(strength * 2.5);
        }
        for (const sim of [actual, reference]) {
          const target = sim.nodes()[27]!;
          target.fx = i >= 20 && i < 50 ? i * 2 : null;
          target.fy = i >= 20 && i < 50 ? i : null;
          sim.alphaTarget(target.fx === null ? 0 : 0.3).tick();
        }
        expect(positions(nodes)).toEqual(positions(other));
      }
    },
  );
});

describe('relation_graph_motion', () => {
  function fixture(): BuiltGraph {
    const nodes: GNode[] = Array.from({ length: 20 }, (_, i) => ({
      id: `node-${i}`,
      kind: 'person',
      label: `成员 ${i}`,
      avatarUrl: null,
      community: Math.floor(i / 10),
      weight: 1,
      radius: 14,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fx: null,
      fy: null,
    }));
    const edges: GEdge[] = [];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        edges.push({
          source: nodes[i].id,
          target: nodes[j].id,
          weight: j - i,
          dist: 80 + j,
          ...(i === 0 ? { strength: 0.18 } : {}),
        });
      }
    }
    return { nodes, edges, communityCount: 2 };
  }

  describe('群交集恢复 2026-11-09 拉力核心', () => {
    it('轨迹与昨晚 769fead6 的 D3 受力配置一致，保留独立的初始占位和镜头', () => {
      const graph = fixture();
      const edges = graph.edges.map((edge) => ({ ...edge }));
      const actual = createGraphSimulation(graph).stop();
      const nodes = graph.nodes.map((node) => ({ ...node }));
      const id = (endpoint: string | GNode) =>
        typeof endpoint === 'string' ? endpoint : endpoint.id;
      const degree = new Map<string, number>();
      for (const edge of edges)
        for (const endpoint of [edge.source, edge.target]) {
          const key = id(endpoint);
          degree.set(key, (degree.get(key) ?? 0) + 1);
        }
      // 快照仅还原当时的物理核心；旧像素中心平移为当前镜头使用的世界原点。
      const reference = d3
        .forceSimulation(nodes)
        .force(
          'link',
          d3
            .forceLink<GNode, GEdge>(edges)
            .id((node) => node.id)
            .distance((edge) => edge.dist)
            .strength(
              (edge) =>
                edge.strength ??
                1 / Math.min(degree.get(id(edge.source)) ?? 1, degree.get(id(edge.target)) ?? 1),
            ),
        )
        .force('charge', d3.forceManyBody<GNode>().strength(-300))
        .force(
          'collide',
          d3
            .forceCollide<GNode>()
            .radius((node) => node.radius + 3)
            .iterations(2),
        )
        .force('center', d3.forceCenter<GNode>(0, 0))
        .stop();
      expect(actual.alphaDecay()).toBe(reference.alphaDecay());
      expect(actual.velocityDecay()).toBe(reference.velocityDecay());
      expect(actual.force('x')).toBeUndefined();
      expect(actual.force('y')).toBeUndefined();
      actual.tick(80);
      reference.tick(80);
      expect(graph.nodes.map((node) => [node.x, node.y, node.vx, node.vy])).toEqual(
        nodes.map((node) => [node.x, node.y, node.vx, node.vy]),
      );
    });

    it('恢复默认冷却时长以及拖动持续加热、松手后自然冷却', () => {
      const sim = createGraphSimulation(fixture()).stop();
      sim.tick(130);
      expect(sim.alpha()).toBeGreaterThan(sim.alphaMin());
      sim.alphaTarget(0.3).tick(100);
      expect(sim.alpha()).toBeGreaterThan(0.2);
      sim.alphaTarget(0).tick(301);
      expect(sim.alpha()).toBeLessThan(sim.alphaMin());
    });
  });
});

describe('relation_graph_performance', () => {
  it('交集规模实验：与原逐对集合算法比较，关系数和权重和必须完全相同', () => {
    const report: object[] = [];
    for (const count of [200, 500, 1000]) {
      for (const density of ['sparse', 'dense', 'hot-group']) {
        const groups = density === 'dense' ? 64 : count * 4;
        const width = density === 'dense' ? 32 : 4;
        const rows = Array.from({ length: count }, (_, i) =>
          density === 'hot-group'
            ? [0, i + 1, count + Math.floor(i / 3)]
            : Array.from({ length: width }, (_, j) => (i * 13 + j) % groups),
        );
        function original() {
          const sets = rows.map((row) => new Set(row));
          let edges = 0;
          let sum = 0;
          for (let i = 0; i < count; i++) {
            for (let j = i + 1; j < count; j++) {
              let weight = 0;
              for (const value of sets[i]!) if (sets[j]!.has(value)) weight++;
              if (weight >= 2) {
                edges++;
                sum += weight;
              }
            }
          }
          return { edges, sum };
        }
        function optimized() {
          let edges = 0;
          let sum = 0;
          forEachIntersection(rows, 2, (_a, _b, weight) => {
            edges++;
            sum += weight;
          });
          return { edges, sum };
        }
        expect(optimized()).toEqual(original());
        const median = (run: () => unknown) => {
          const samples = Array.from({ length: 3 }, () => {
            const start = performance.now();
            run();
            return performance.now() - start;
          }).sort((a, b) => a - b);
          return Number(samples[1]!.toFixed(3));
        };
        report.push({
          count,
          density,
          edges: optimized().edges,
          originalMs: median(original),
          optimizedMs: median(optimized),
        });
      }
    }
    console.table(report);
  }, 60_000);
});
