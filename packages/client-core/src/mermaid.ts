// Zero-dependency, deterministic Mermaid parser & layout engine for Web, Desktop, and Mobile.
// Produces pure geometric layout primitives (never raw HTML/SVG strings) so renderers draw with
// Quiet Ink tokens and React JSX / react-native-svg with zero XSS surface.

export type FlowchartDirection = 'TD' | 'TB' | 'BT' | 'LR' | 'RL';
export type FlowchartNodeShape = 'rect' | 'rounded' | 'stadium' | 'diamond' | 'circle' | 'terminal';
export type EdgeLineStyle = 'solid' | 'dashed' | 'thick';

export interface FlowchartNodeLayout {
  id: string;
  label: string;
  lines: string[];
  shape: FlowchartNodeShape;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlowchartEdgeLayout {
  id: string;
  from: string;
  to: string;
  label?: string;
  style: EdgeLineStyle;
  arrowEnd: boolean;
  arrowStart: boolean;
  points: { x: number; y: number }[];
  labelPos?: { x: number; y: number };
}

export interface FlowchartGroupLayout {
  id: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlowchartDiagram {
  kind: 'flowchart';
  direction: FlowchartDirection;
  width: number;
  height: number;
  groups: FlowchartGroupLayout[];
  nodes: FlowchartNodeLayout[];
  edges: FlowchartEdgeLayout[];
}

export interface SequenceParticipantLayout {
  id: string;
  label: string;
  isActor: boolean;
  x: number;
  width: number;
  headerY: number;
  headerHeight: number;
  lifelineX: number;
  lifelineTop: number;
  lifelineBottom: number;
}

export interface SequenceMessageLayout {
  id: string;
  fromX: number;
  toX: number;
  y: number;
  label: string;
  dashed: boolean;
  self: boolean;
}

export interface SequenceNoteLayout {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  lines: string[];
}

export interface SequenceBlockLayout {
  id: string;
  kind: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  dividers: { y: number; label: string }[];
}

export interface SequenceDiagram {
  kind: 'sequence';
  width: number;
  height: number;
  participants: SequenceParticipantLayout[];
  messages: SequenceMessageLayout[];
  notes: SequenceNoteLayout[];
  blocks: SequenceBlockLayout[];
}

export type MermaidDiagram = FlowchartDiagram | SequenceDiagram;

const MAX_SOURCE_CHARS = 12_000;
const MAX_NODES = 40;
const MAX_EDGES = 80;
const MAX_PARTICIPANTS = 12;
const MAX_SEQ_ROWS = 60;

/** Approximate pixel width of a single line at 13px body font (CJK glyphs ~1.85x Latin). */
function measureLinePx(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      units += 13.5;
    } else {
      units += 7.4;
    }
  }
  return Math.ceil(units);
}

function unquote(raw: string): string {
  const s = raw.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n');
  }
  return s;
}

function splitLabelLines(raw: string, maxChars = 22): string[] {
  const normalized = unquote(raw)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\n/g, '\n')
    .trim();
  if (!normalized) return [''];
  const out: string[] = [];
  for (const para of normalized.split('\n')) {
    const trimmed = para.trim();
    if (!trimmed) continue;
    let cur = '';
    let curWeight = 0;
    for (const ch of trimmed) {
      const code = ch.charCodeAt(0);
      const w = code >= 0x2e80 ? 1.8 : 1;
      if (cur && curWeight + w > maxChars) {
        out.push(cur.trim());
        cur = ch === ' ' ? '' : ch;
        curWeight = ch === ' ' ? 0 : w;
      } else {
        cur += ch;
        curWeight += w;
      }
    }
    if (cur.trim()) out.push(cur.trim());
  }
  return out.length > 0 ? out.slice(0, 4) : [''];
}

interface RawNode {
  id: string;
  label: string;
  shape: FlowchartNodeShape;
  groupId?: string;
}

interface RawEdge {
  from: string;
  to: string;
  label?: string;
  style: EdgeLineStyle;
  arrowEnd: boolean;
  arrowStart: boolean;
}

interface RawGroup {
  id: string;
  title: string;
  nodeIds: string[];
}

function parseNodeToken(
  token: string,
): { id: string; label?: string; shape?: FlowchartNodeShape } | null {
  const s = token
    .trim()
    .replace(/:::[\w-]+$/, '')
    .trim();
  if (!s) return null;
  if (s === '[*]') return { id: '[*]', label: '', shape: 'terminal' };

  const patterns: [RegExp, FlowchartNodeShape][] = [
    [/^([\p{L}\p{N}_.-]+)\(\(([\s\S]+)\)\)$/u, 'circle'],
    [/^([\p{L}\p{N}_.-]+)\(\[([\s\S]+)\]\)$/u, 'stadium'],
    [/^([\p{L}\p{N}_.-]+)\[\(([\s\S]+)\)\]$/u, 'stadium'],
    [/^([\p{L}\p{N}_.-]+)\[\[([\s\S]+)\]\]$/u, 'rect'],
    [/^([\p{L}\p{N}_.-]+)\{\{([\s\S]+)\}\}$/u, 'diamond'],
    [/^([\p{L}\p{N}_.-]+)\{([\s\S]+)\}$/u, 'diamond'],
    [/^([\p{L}\p{N}_.-]+)\(([\s\S]+)\)$/u, 'rounded'],
    [/^([\p{L}\p{N}_.-]+)\[([\s\S]+)\]$/u, 'rect'],
  ];
  for (const [re, shape] of patterns) {
    const m = re.exec(s);
    if (m?.[1] && m[2] !== undefined) {
      return { id: m[1], label: unquote(m[2]), shape };
    }
  }
  const bare = /^([\p{L}\p{N}_.-]+)$/u.exec(s);
  if (bare?.[1]) return { id: bare[1] };
  return null;
}

interface ParsedConnector {
  style: EdgeLineStyle;
  arrowStart: boolean;
  arrowEnd: boolean;
  label?: string;
}

function isInlineSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

function scanInlineLabeledConnector(
  line: string,
  pos: number,
  prefix: string,
  forbiddenChar: string,
  closings: readonly { token: string; arrowEnd: boolean }[],
): { end: number; arrowEnd: boolean; label: string } | null {
  if (!line.startsWith(prefix, pos)) return null;
  let j = pos + prefix.length;
  if (!isInlineSpace(line[j])) return null;
  while (j < line.length && isInlineSpace(line[j])) j += 1;
  const labelStart = j;
  while (j < line.length) {
    const ch = line[j];
    if (ch === '\n' || ch === '>' || ch === forbiddenChar) return null;
    if (isInlineSpace(ch) && j > labelStart) {
      let k = j;
      while (k < line.length && isInlineSpace(line[k])) k += 1;
      for (const closing of closings) {
        if (line.startsWith(closing.token, k)) {
          return {
            end: k + closing.token.length,
            arrowEnd: closing.arrowEnd,
            label: line.slice(labelStart, j),
          };
        }
      }
      j = k;
      continue;
    }
    j += 1;
  }
  return null;
}

function scanConnectorAt(
  line: string,
  start: number,
): { end: number; connector: ParsedConnector } | null {
  let pos = start;
  let arrowStart = false;
  if (line[pos] === '<') {
    arrowStart = true;
    pos += 1;
  }

  let style: EdgeLineStyle;
  let arrowEnd = false;
  let inlineLabel: string | undefined;

  if (line.startsWith('-->', pos)) {
    style = 'solid';
    arrowEnd = true;
    pos += 3;
  } else if (line.startsWith('---', pos)) {
    style = 'solid';
    arrowEnd = false;
    pos += 3;
  } else if (line.startsWith('-.->', pos)) {
    style = 'dashed';
    arrowEnd = true;
    pos += 4;
  } else if (line.startsWith('-.-', pos)) {
    style = 'dashed';
    arrowEnd = false;
    pos += 3;
  } else if (line.startsWith('==>', pos)) {
    style = 'thick';
    arrowEnd = true;
    pos += 3;
  } else if (line.startsWith('===', pos)) {
    style = 'thick';
    arrowEnd = false;
    pos += 3;
  } else {
    const solid = scanInlineLabeledConnector(line, pos, '--', '-', [
      { token: '-->', arrowEnd: true },
      { token: '---', arrowEnd: false },
    ]);
    if (solid) {
      style = 'solid';
      arrowEnd = solid.arrowEnd;
      inlineLabel = solid.label;
      pos = solid.end;
    } else {
      const dashed = scanInlineLabeledConnector(line, pos, '-.', '.', [
        { token: '.->', arrowEnd: true },
      ]);
      if (dashed) {
        style = 'dashed';
        arrowEnd = dashed.arrowEnd;
        inlineLabel = dashed.label;
        pos = dashed.end;
      } else {
        const thick = scanInlineLabeledConnector(line, pos, '==', '=', [
          { token: '==>', arrowEnd: true },
        ]);
        if (!thick) return null;
        style = 'thick';
        arrowEnd = thick.arrowEnd;
        inlineLabel = thick.label;
        pos = thick.end;
      }
    }
  }

  let pipeLabel: string | undefined;
  if (line[pos] === '|') {
    const endPipe = line.indexOf('|', pos + 1);
    if (endPipe > pos + 1 && !line.slice(pos + 1, endPipe).includes('\n')) {
      pipeLabel = line.slice(pos + 1, endPipe);
      pos = endPipe + 1;
    }
  }

  const rawLabel = inlineLabel ?? pipeLabel;
  const cleanedLabel = rawLabel ? unquote(rawLabel).trim() : undefined;
  return {
    end: pos,
    connector: {
      style,
      arrowStart,
      arrowEnd,
      ...(cleanedLabel ? { label: cleanedLabel } : {}),
    },
  };
}

function splitChainedStatement(line: string): { parts: string[]; connectors: ParsedConnector[] } {
  const parts: string[] = [];
  const connectors: ParsedConnector[] = [];
  let lastIdx = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '<' || ch === '-' || ch === '=') {
      const hit = scanConnectorAt(line, i);
      if (hit) {
        parts.push(line.slice(lastIdx, i).trim());
        connectors.push(hit.connector);
        lastIdx = hit.end;
        i = hit.end;
        continue;
      }
    }
    i += 1;
  }
  parts.push(line.slice(lastIdx).trim());
  return { parts, connectors };
}

function layoutFlowchart(
  direction: FlowchartDirection,
  nodesMap: Map<string, RawNode>,
  edges: RawEdge[],
  groups: RawGroup[],
): FlowchartDiagram | null {
  if (nodesMap.size === 0 || nodesMap.size > MAX_NODES || edges.length > MAX_EDGES) return null;

  const isHorizontal = direction === 'LR' || direction === 'RL';
  const isReversed = direction === 'RL' || direction === 'BT';

  // Compute node boxes first (CJK-aware width)
  const boxes = new Map<string, { lines: string[]; width: number; height: number }>();
  for (const node of nodesMap.values()) {
    if (node.shape === 'terminal') {
      boxes.set(node.id, { lines: [], width: 22, height: 22 });
      continue;
    }
    const lines = splitLabelLines(node.label || node.id);
    const maxLineW = Math.max(...lines.map(measureLinePx), 36);
    const padX = node.shape === 'diamond' ? 38 : node.shape === 'circle' ? 28 : 26;
    const padY = node.shape === 'diamond' ? 24 : 18;
    let width = Math.min(220, Math.max(72, maxLineW + padX));
    let height = Math.max(38, lines.length * 19 + padY);
    if (node.shape === 'circle') {
      const side = Math.max(width, height, 48);
      width = side;
      height = side;
    } else if (node.shape === 'diamond') {
      width = Math.min(240, Math.max(width + 16, 86));
      height = Math.max(height + 14, 56);
    }
    boxes.set(node.id, { lines, width, height });
  }

  // Build adjacency and remove back-edges via DFS so cycles never loop layering.
  const nodeIds = [...nodesMap.keys()];
  const adj = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  for (const id of nodeIds) {
    adj.set(id, []);
    indeg.set(id, 0);
  }
  const color = new Map<string, 0 | 1 | 2>();
  const rawAdj = new Map<string, string[]>();
  for (const id of nodeIds) rawAdj.set(id, []);
  for (const e of edges) {
    if (e.from !== e.to && nodesMap.has(e.from) && nodesMap.has(e.to)) {
      rawAdj.get(e.from)!.push(e.to);
    }
  }
  const backEdges = new Set<string>();
  const dfs = (u: string) => {
    color.set(u, 1);
    for (const v of rawAdj.get(u) ?? []) {
      const c = color.get(v) ?? 0;
      if (c === 1) {
        backEdges.add(`${u}->${v}`);
      } else if (c === 0) {
        dfs(v);
      }
    }
    color.set(u, 2);
  };
  for (const id of nodeIds) {
    if ((color.get(id) ?? 0) === 0) dfs(id);
  }

  for (const e of edges) {
    if (e.from === e.to || !nodesMap.has(e.from) || !nodesMap.has(e.to)) continue;
    if (backEdges.has(`${e.from}->${e.to}`)) continue;
    adj.get(e.from)!.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  }

  // Longest-path layering (Kahn's topological relaxation)
  const layer = new Map<string, number>();
  const queue: string[] = [];
  for (const id of nodeIds) {
    layer.set(id, 0);
    if ((indeg.get(id) ?? 0) === 0) queue.push(id);
  }
  let qi = 0;
  while (qi < queue.length) {
    const u = queue[qi++]!;
    const ul = layer.get(u) ?? 0;
    for (const v of adj.get(u) ?? []) {
      layer.set(v, Math.max(layer.get(v) ?? 0, ul + 1));
      const rem = (indeg.get(v) ?? 1) - 1;
      indeg.set(v, rem);
      if (rem === 0) queue.push(v);
    }
  }

  let maxLayer = 0;
  for (const l of layer.values()) if (l > maxLayer) maxLayer = l;

  const layers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of nodeIds) {
    const rawL = layer.get(id) ?? 0;
    const finalL = isReversed ? maxLayer - rawL : rawL;
    layers[finalL]!.push(id);
  }

  const PAD = 28;
  const GROUP_PAD = 16;
  const MAIN_GAP = isHorizontal ? 68 : 54;
  const CROSS_GAP = isHorizontal ? 28 : 34;

  // Determine per-layer main-axis span and cross-axis total size
  const layerMainSize = layers.map((ids) =>
    Math.max(...ids.map((id) => (isHorizontal ? boxes.get(id)!.width : boxes.get(id)!.height)), 40),
  );
  const layerCrossTotal = layers.map((ids) =>
    ids.reduce(
      (sum, id, idx) =>
        sum +
        (idx > 0 ? CROSS_GAP : 0) +
        (isHorizontal ? boxes.get(id)!.height : boxes.get(id)!.width),
      0,
    ),
  );
  const maxCross = Math.max(...layerCrossTotal, 100);

  const hasGroups = groups.some((g) => g.nodeIds.length > 0);
  const outerPadX = PAD + (hasGroups ? GROUP_PAD : 0);
  const outerPadY = PAD + (hasGroups ? GROUP_PAD + 14 : 0);

  const nodeLayouts = new Map<string, FlowchartNodeLayout>();
  let cursorMain = isHorizontal ? outerPadX : outerPadY;

  for (let li = 0; li < layers.length; li++) {
    const ids = layers[li]!;
    const spanMain = layerMainSize[li]!;
    const crossTotal = layerCrossTotal[li]!;
    let cursorCross = (isHorizontal ? outerPadY : outerPadX) + (maxCross - crossTotal) / 2;

    for (const id of ids) {
      const raw = nodesMap.get(id)!;
      const box = boxes.get(id)!;
      const x = isHorizontal ? cursorMain + (spanMain - box.width) / 2 : cursorCross;
      const y = isHorizontal ? cursorCross : cursorMain + (spanMain - box.height) / 2;
      nodeLayouts.set(id, {
        id,
        label: raw.label || raw.id,
        lines: box.lines,
        shape: raw.shape,
        x: Math.round(x),
        y: Math.round(y),
        width: box.width,
        height: box.height,
      });
      cursorCross += (isHorizontal ? box.height : box.width) + CROSS_GAP;
    }
    cursorMain += spanMain + MAIN_GAP;
  }

  // Compute group bounding boxes
  const groupLayouts: FlowchartGroupLayout[] = [];
  for (const g of groups) {
    const members = g.nodeIds
      .map((id) => nodeLayouts.get(id))
      .filter((n): n is FlowchartNodeLayout => n !== undefined);
    if (members.length === 0) continue;
    const minX = Math.min(...members.map((n) => n.x)) - GROUP_PAD;
    const minY = Math.min(...members.map((n) => n.y)) - GROUP_PAD - 16;
    const maxX = Math.max(...members.map((n) => n.x + n.width)) + GROUP_PAD;
    const maxY = Math.max(...members.map((n) => n.y + n.height)) + GROUP_PAD;
    groupLayouts.push({
      id: g.id,
      title: g.title,
      x: Math.round(minX),
      y: Math.round(minY),
      width: Math.round(maxX - minX),
      height: Math.round(maxY - minY),
    });
  }

  // Compute clean edge paths between node borders
  const edgeLayouts: FlowchartEdgeLayout[] = [];
  let extraRight = 0;
  let extraBottom = 0;

  edges.forEach((e, idx) => {
    const src = nodeLayouts.get(e.from);
    const dst = nodeLayouts.get(e.to);
    if (!src || !dst) return;

    const srcCx = src.x + src.width / 2;
    const srcCy = src.y + src.height / 2;
    const dstCx = dst.x + dst.width / 2;
    const dstCy = dst.y + dst.height / 2;

    let points: { x: number; y: number }[];
    let labelPos: { x: number; y: number };

    if (src.id === dst.id) {
      const rx = src.x + src.width;
      const loopW = 28;
      points = [
        { x: rx, y: srcCy - 8 },
        { x: rx + loopW, y: srcCy - 8 },
        { x: rx + loopW, y: srcCy + 8 },
        { x: rx, y: srcCy + 8 },
      ];
      labelPos = { x: rx + loopW + 6, y: srcCy };
      extraRight = Math.max(extraRight, rx + loopW + 40);
    } else if (isHorizontal) {
      const goingForward = dstCx >= srcCx;
      const startX = goingForward ? src.x + src.width : src.x;
      const endX = goingForward ? dst.x : dst.x + dst.width;
      const midX = (startX + endX) / 2;
      if (Math.abs(srcCy - dstCy) < 2 && goingForward) {
        points = [
          { x: startX, y: srcCy },
          { x: endX, y: dstCy },
        ];
        labelPos = { x: midX, y: srcCy - 10 };
      } else if (goingForward) {
        points = [
          { x: startX, y: srcCy },
          { x: midX, y: srcCy },
          { x: midX, y: dstCy },
          { x: endX, y: dstCy },
        ];
        labelPos = { x: midX, y: (srcCy + dstCy) / 2 };
      } else {
        // Back edge routes slightly below the two nodes
        const bendY = Math.max(src.y + src.height, dst.y + dst.height) + 22;
        points = [
          { x: srcCx, y: src.y + src.height },
          { x: srcCx, y: bendY },
          { x: dstCx, y: bendY },
          { x: dstCx, y: dst.y + dst.height },
        ];
        labelPos = { x: (srcCx + dstCx) / 2, y: bendY - 8 };
        extraBottom = Math.max(extraBottom, bendY + 24);
      }
    } else {
      const goingForward = dstCy >= srcCy;
      const startY = goingForward ? src.y + src.height : src.y;
      const endY = goingForward ? dst.y : dst.y + dst.height;
      const midY = (startY + endY) / 2;
      if (Math.abs(srcCx - dstCx) < 2 && goingForward) {
        points = [
          { x: srcCx, y: startY },
          { x: dstCx, y: endY },
        ];
        labelPos = { x: srcCx, y: midY };
      } else if (goingForward) {
        points = [
          { x: srcCx, y: startY },
          { x: srcCx, y: midY },
          { x: dstCx, y: midY },
          { x: dstCx, y: endY },
        ];
        labelPos = { x: (srcCx + dstCx) / 2, y: midY };
      } else {
        // Back edge routes cleanly along the right edge
        const bendX = Math.max(src.x + src.width, dst.x + dst.width) + 26;
        points = [
          { x: src.x + src.width, y: srcCy },
          { x: bendX, y: srcCy },
          { x: bendX, y: dstCy },
          { x: dst.x + dst.width, y: dstCy },
        ];
        labelPos = { x: bendX, y: (srcCy + dstCy) / 2 };
        extraRight = Math.max(extraRight, bendX + 44);
      }
    }

    edgeLayouts.push({
      id: `e-${idx}`,
      from: e.from,
      to: e.to,
      ...(e.label ? { label: e.label } : {}),
      style: e.style,
      arrowEnd: e.arrowEnd,
      arrowStart: e.arrowStart,
      points,
      ...(e.label ? { labelPos } : {}),
    });
  });

  const allRight = Math.max(
    ...Array.from(nodeLayouts.values(), (n) => n.x + n.width),
    ...groupLayouts.map((g) => g.x + g.width),
    extraRight,
    180,
  );
  const allBottom = Math.max(
    ...Array.from(nodeLayouts.values(), (n) => n.y + n.height),
    ...groupLayouts.map((g) => g.y + g.height),
    extraBottom,
    100,
  );

  return {
    kind: 'flowchart',
    direction,
    width: Math.ceil(allRight + PAD),
    height: Math.ceil(allBottom + PAD),
    groups: groupLayouts,
    nodes: [...nodeLayouts.values()],
    edges: edgeLayouts,
  };
}

function parseFlowchart(lines: string[], header: string): FlowchartDiagram | null {
  const dirMatch = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(header);
  const direction = (dirMatch?.[1] ?? 'TD').toUpperCase() as FlowchartDirection;

  const nodes = new Map<string, RawNode>();
  const edges: RawEdge[] = [];
  const groups: RawGroup[] = [];
  const groupStack: RawGroup[] = [];

  const ensureNode = (token: string): string | null => {
    const parsed = parseNodeToken(token);
    if (!parsed) return null;
    const existing = nodes.get(parsed.id);
    const activeGroup = groupStack.at(-1);
    if (!existing) {
      if (nodes.size >= MAX_NODES) return null;
      nodes.set(parsed.id, {
        id: parsed.id,
        label: parsed.label ?? parsed.id,
        shape: parsed.shape ?? 'rect',
        ...(activeGroup ? { groupId: activeGroup.id } : {}),
      });
      if (activeGroup && !activeGroup.nodeIds.includes(parsed.id)) {
        activeGroup.nodeIds.push(parsed.id);
      }
    } else {
      if (parsed.label && existing.label === existing.id) existing.label = parsed.label;
      if (parsed.shape && existing.shape === 'rect') existing.shape = parsed.shape;
      if (activeGroup && !existing.groupId) {
        existing.groupId = activeGroup.id;
        if (!activeGroup.nodeIds.includes(parsed.id)) activeGroup.nodeIds.push(parsed.id);
      }
    }
    return parsed.id;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/%%.*$/, '').trim();
    if (!line) continue;
    if (/^(?:classDef|class|style|linkStyle|click|direction)\b/i.test(line)) continue;

    if (/^subgraph\b/i.test(line)) {
      const rest = line.replace(/^subgraph\b/i, '').trim();
      const bracketMatch = /^([^\s[\]]+)\s*\[([\s\S]+)\]$/.exec(rest);
      const id = bracketMatch?.[1] ?? `g-${groups.length}`;
      const title = unquote(bracketMatch?.[2] ?? (rest || id));
      const group: RawGroup = { id, title, nodeIds: [] };
      groups.push(group);
      groupStack.push(group);
      continue;
    }
    if (/^end$/i.test(line)) {
      groupStack.pop();
      continue;
    }

    // Strip trailing semicolons and process potential edge chain
    const stmt = line.replace(/;+$/, '').trim();
    const { parts, connectors } = splitChainedStatement(stmt);
    if (connectors.length === 0) {
      ensureNode(stmt);
      continue;
    }
    for (let i = 0; i < connectors.length; i++) {
      const leftTokens = parts[i]!.split('&')
        .map((s) => s.trim())
        .filter(Boolean);
      const rightTokens = parts[i + 1]!.split('&')
        .map((s) => s.trim())
        .filter(Boolean);
      const conn = connectors[i]!;
      for (const lt of leftTokens) {
        const from = ensureNode(lt);
        if (!from) continue;
        for (const rt of rightTokens) {
          const to = ensureNode(rt);
          if (!to) continue;
          if (edges.length >= MAX_EDGES) break;
          edges.push({
            from,
            to,
            style: conn.style,
            arrowStart: conn.arrowStart,
            arrowEnd: conn.arrowEnd,
            ...(conn.label ? { label: conn.label } : {}),
          });
        }
      }
    }
  }

  return layoutFlowchart(direction, nodes, edges, groups);
}

function parseStateDiagram(lines: string[]): FlowchartDiagram | null {
  let direction: FlowchartDirection = 'TD';
  const nodes = new Map<string, RawNode>();
  const edges: RawEdge[] = [];
  let startCount = 0;
  let endCount = 0;

  const ensureState = (
    rawId: string,
    role: 'from' | 'to' | 'decl',
    label?: string,
  ): string | null => {
    const trimmed = rawId.trim();
    if (!trimmed) return null;
    if (trimmed === '[*]') {
      const id = role === 'from' ? `__start_${startCount++}` : `__end_${endCount++}`;
      nodes.set(id, { id, label: '', shape: 'terminal' });
      return id;
    }
    const existing = nodes.get(trimmed);
    if (!existing) {
      if (nodes.size >= MAX_NODES) return null;
      nodes.set(trimmed, { id: trimmed, label: label ?? trimmed, shape: 'rounded' });
    } else if (label) {
      existing.label = label;
    }
    return trimmed;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/%%.*$/, '').trim();
    if (!line || line === '{' || line === '}') continue;
    const dir = /^direction\s+(TD|TB|BT|LR|RL)\b/i.exec(line);
    if (dir?.[1]) {
      direction = dir[1].toUpperCase() as FlowchartDirection;
      continue;
    }
    const stateDecl = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(line);
    if (stateDecl?.[1] && stateDecl[2]) {
      ensureState(stateDecl[2], 'decl', stateDecl[1]);
      continue;
    }
    const trans =
      /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(line);
    if (trans?.[1] && trans[2]) {
      const from = ensureState(trans[1], 'from');
      const to = ensureState(trans[2], 'to');
      if (from && to && edges.length < MAX_EDGES) {
        const label = trans[3]?.trim();
        edges.push({
          from,
          to,
          style: 'solid',
          arrowStart: false,
          arrowEnd: true,
          ...(label ? { label } : {}),
        });
      }
      continue;
    }
    const desc = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(line);
    if (desc?.[1] && desc[2]) {
      ensureState(desc[1], 'decl', desc[2].trim());
    }
  }

  return layoutFlowchart(direction, nodes, edges, []);
}

function parseSequenceDiagram(lines: string[]): SequenceDiagram | null {
  interface RawParticipant {
    id: string;
    label: string;
    isActor: boolean;
  }
  type SeqRow =
    | { kind: 'message'; from: string; to: string; label: string; dashed: boolean }
    | { kind: 'note'; position: 'left' | 'right' | 'over'; targets: string[]; text: string };

  interface OpenBlock {
    id: string;
    kind: string;
    label: string;
    startRow: number;
    dividers: { row: number; label: string }[];
  }

  const participants: RawParticipant[] = [];
  const pMap = new Map<string, RawParticipant>();
  const rows: SeqRow[] = [];
  const finishedBlocks: (OpenBlock & { endRow: number })[] = [];
  const blockStack: OpenBlock[] = [];

  const ensureParticipant = (
    rawId: string,
    label?: string,
    isActor = false,
  ): RawParticipant | null => {
    const id = rawId.trim();
    if (!id) return null;
    const existing = pMap.get(id);
    if (existing) {
      if (label && existing.label === existing.id) existing.label = label;
      if (isActor) existing.isActor = true;
      return existing;
    }
    if (participants.length >= MAX_PARTICIPANTS) return null;
    const item: RawParticipant = { id, label: label ?? id, isActor };
    pMap.set(id, item);
    participants.push(item);
    return item;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/%%.*$/, '').trim();
    if (!line || /^(?:autonumber|activate|deactivate|title)\b/i.test(line)) continue;

    const pDecl = /^(participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (pDecl?.[1] && pDecl[2]) {
      ensureParticipant(
        pDecl[2],
        pDecl[3] ? unquote(pDecl[3]) : undefined,
        pDecl[1].toLowerCase() === 'actor',
      );
      continue;
    }

    const blkStart = /^(alt|opt|loop|par|critical|break)\s*(.*)$/i.exec(line);
    if (blkStart?.[1]) {
      blockStack.push({
        id: `blk-${finishedBlocks.length + blockStack.length}`,
        kind: blkStart[1].toLowerCase(),
        label: blkStart[2]?.trim() ?? '',
        startRow: rows.length,
        dividers: [],
      });
      continue;
    }
    const blkElse = /^(else|and)\s*(.*)$/i.exec(line);
    if (blkElse && blockStack.length > 0) {
      blockStack.at(-1)!.dividers.push({ row: rows.length, label: blkElse[2]?.trim() ?? '' });
      continue;
    }
    if (/^end$/i.test(line)) {
      const closed = blockStack.pop();
      if (closed && rows.length > closed.startRow) {
        finishedBlocks.push({ ...closed, endRow: rows.length });
      }
      continue;
    }

    const noteMatch = /^Note\s+(left of|right of|over)\s+([^:]+):\s*(.+)$/i.exec(line);
    if (noteMatch?.[1] && noteMatch[2] && noteMatch[3]) {
      if (rows.length >= MAX_SEQ_ROWS) continue;
      const posRaw = noteMatch[1].toLowerCase();
      const position = posRaw.startsWith('left')
        ? 'left'
        : posRaw.startsWith('right')
          ? 'right'
          : 'over';
      const targets = noteMatch[2]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const tid of targets) ensureParticipant(tid);
      rows.push({ kind: 'note', position, targets, text: noteMatch[3].trim() });
      continue;
    }

    const msgMatch =
      /^([^\s:-][^:-]*?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))(?:\+|-)?\s*([^\s:][^:]*?)\s*:\s*(.*)$/.exec(
        line,
      );
    if (msgMatch?.[1] && msgMatch[2] && msgMatch[3]) {
      if (rows.length >= MAX_SEQ_ROWS) continue;
      const from = ensureParticipant(msgMatch[1]);
      const to = ensureParticipant(msgMatch[3]);
      if (!from || !to) continue;
      rows.push({
        kind: 'message',
        from: from.id,
        to: to.id,
        label: msgMatch[4]?.trim() ?? '',
        dashed: msgMatch[2].startsWith('--'),
      });
    }
  }

  if (participants.length === 0 || rows.length === 0) return null;

  const PAD = 24;
  const HEADER_H = 38;
  const COL_GAP = 32;
  const ROW_H = 44;

  // Layout participant headers horizontally
  const colWidths = participants.map((p) =>
    Math.min(168, Math.max(84, measureLinePx(p.label) + 28)),
  );
  const pLayouts: SequenceParticipantLayout[] = [];
  const xById = new Map<string, number>();

  let curX = PAD;
  for (let i = 0; i < participants.length; i++) {
    const p = participants[i]!;
    const w = colWidths[i]!;
    const lifelineX = Math.round(curX + w / 2);
    xById.set(p.id, lifelineX);
    pLayouts.push({
      id: p.id,
      label: p.label,
      isActor: p.isActor,
      x: curX,
      width: w,
      headerY: PAD,
      headerHeight: HEADER_H,
      lifelineX,
      lifelineTop: PAD + HEADER_H,
      lifelineBottom: PAD + HEADER_H + 24 + rows.length * ROW_H,
    });
    curX += w + COL_GAP;
  }

  const messages: SequenceMessageLayout[] = [];
  const notes: SequenceNoteLayout[] = [];
  const rowY = (idx: number) => PAD + HEADER_H + 34 + idx * ROW_H;

  rows.forEach((row, idx) => {
    const y = rowY(idx);
    if (row.kind === 'message') {
      const fromX = xById.get(row.from);
      const toX = xById.get(row.to);
      if (fromX === undefined || toX === undefined) return;
      messages.push({
        id: `m-${idx}`,
        fromX,
        toX,
        y,
        label: row.label,
        dashed: row.dashed,
        self: row.from === row.to,
      });
    } else {
      const noteLines = splitLabelLines(row.text, 24);
      const noteW = Math.min(200, Math.max(88, Math.max(...noteLines.map(measureLinePx)) + 20));
      const noteH = Math.max(28, noteLines.length * 17 + 12);
      const targetXs = row.targets
        .map((id) => xById.get(id))
        .filter((x): x is number => x !== undefined);
      const anchorX =
        targetXs.length > 0 ? (Math.min(...targetXs) + Math.max(...targetXs)) / 2 : curX / 2;
      const nx =
        row.position === 'right'
          ? anchorX + 12
          : row.position === 'left'
            ? Math.max(PAD, anchorX - noteW - 12)
            : Math.max(PAD, anchorX - noteW / 2);
      notes.push({
        id: `n-${idx}`,
        x: Math.round(nx),
        y: Math.round(y - noteH / 2),
        width: noteW,
        height: noteH,
        lines: noteLines,
      });
    }
  });

  const blocks: SequenceBlockLayout[] = finishedBlocks.map((b) => {
    const topY = rowY(b.startRow) - 24;
    const bottomY = rowY(b.endRow - 1) + 22;
    return {
      id: b.id,
      kind: b.kind,
      label: b.label,
      x: Math.max(8, PAD - 12),
      y: topY,
      width: Math.max(160, curX - COL_GAP - PAD + 24),
      height: Math.max(36, bottomY - topY),
      dividers: b.dividers.map((d) => ({ y: rowY(d.row) - 18, label: d.label })),
    };
  });

  const maxRight = Math.max(
    curX - COL_GAP + PAD,
    ...notes.map((n) => n.x + n.width + PAD),
    ...messages.filter((m) => m.self).map((m) => m.fromX + 72 + PAD),
    240,
  );
  const totalHeight = PAD + HEADER_H + 32 + rows.length * ROW_H + PAD;

  return {
    kind: 'sequence',
    width: Math.ceil(maxRight),
    height: Math.ceil(totalHeight),
    participants: pLayouts,
    messages,
    notes,
    blocks,
  };
}

/**
 * Parse and deterministically lay out a Mermaid diagram (flowchart/graph, sequenceDiagram,
 * stateDiagram/stateDiagram-v2). Returns `null` for unsupported or malformed diagrams so callers
 * can fall back to the standard code block.
 */
export function parseMermaidDiagram(source: string): MermaidDiagram | null {
  if (!source || source.length > MAX_SOURCE_CHARS) return null;
  const rawLines = source.replace(/\r\n?/g, '\n').split('\n');
  let headerIdx = -1;
  let header = '';
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.replace(/%%.*$/, '').trim();
    if (!trimmed) continue;
    headerIdx = i;
    header = trimmed;
    break;
  }
  if (headerIdx < 0) return null;
  const body = rawLines.slice(headerIdx + 1);

  if (/^(?:flowchart|graph)(?:\s+(?:TD|TB|BT|LR|RL))?\s*$/i.test(header)) {
    return parseFlowchart(body, header);
  }
  if (/^sequenceDiagram\s*$/i.test(header)) {
    return parseSequenceDiagram(body);
  }
  if (/^stateDiagram(?:-v2)?\s*$/i.test(header)) {
    return parseStateDiagram(body);
  }
  return null;
}
