import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMermaidDiagram } from '../src/mermaid.ts';

test('parseMermaidDiagram parses flowchart TD with shapes, subgraphs, CJK labels, and cycles', () => {
  const src = `
flowchart TD
  subgraph 后端["后端服务"]
    A[用户输入] --> B{校验通过?}
    B -->|是| C([生成图表])
    B -->|否| D((返回错误))
  end
  C -.-> A
`;
  const diagram = parseMermaidDiagram(src);
  assert.ok(diagram);
  assert.equal(diagram.kind, 'flowchart');
  assert.equal(diagram.direction, 'TD');
  assert.equal(diagram.groups.length, 1);
  assert.equal(diagram.groups[0]!.title, '后端服务');
  assert.equal(diagram.nodes.length, 4);
  assert.equal(diagram.edges.length, 4);
  assert.equal(diagram.nodes.find((n) => n.id === 'B')?.shape, 'diamond');
  assert.equal(diagram.nodes.find((n) => n.id === 'C')?.shape, 'stadium');
  assert.equal(diagram.nodes.find((n) => n.id === 'D')?.shape, 'circle');
  assert.equal(diagram.edges.find((e) => e.from === 'C' && e.to === 'A')?.style, 'dashed');
  assert.ok(diagram.width > 180 && diagram.height > 150);
});

test('parseMermaidDiagram parses horizontal graph LR and chained edges', () => {
  const diagram = parseMermaidDiagram('graph LR\n  A[Start] --> B[Build] ==> C[Deploy]');
  assert.ok(diagram);
  assert.equal(diagram.kind, 'flowchart');
  assert.equal(diagram.direction, 'LR');
  assert.equal(diagram.nodes.length, 3);
  assert.equal(diagram.edges.length, 2);
  assert.equal(diagram.edges[1]!.style, 'thick');
  const a = diagram.nodes.find((n) => n.id === 'A')!;
  const c = diagram.nodes.find((n) => n.id === 'C')!;
  assert.ok(c.x > a.x, 'expected LR layout to advance along x axis');
});

test('parseMermaidDiagram parses sequenceDiagram with participants, notes, self messages, and blocks', () => {
  const src = `
sequenceDiagram
  actor U as 用户
  participant A as 助手
  participant W as 执行器
  U->>A: 生成报表图
  A->>W: start_task
  alt 成功
    W-->>A: plots/rev.png
    Note over A,W: 验证为安全光栅图
  else 失败
    W-->>A: 返回原因
  end
  A->>A: 汇总结果
`;
  const diagram = parseMermaidDiagram(src);
  assert.ok(diagram);
  assert.equal(diagram.kind, 'sequence');
  assert.equal(diagram.participants.length, 3);
  assert.equal(diagram.participants[0]!.isActor, true);
  assert.equal(diagram.participants[0]!.label, '用户');
  assert.equal(diagram.messages.length, 5);
  assert.equal(diagram.messages.at(-1)!.self, true);
  assert.equal(diagram.notes.length, 1);
  assert.equal(diagram.blocks.length, 1);
  assert.equal(diagram.blocks[0]!.dividers.length, 1);
});

test('parseMermaidDiagram parses stateDiagram-v2 with terminal start/end states', () => {
  const src = `
stateDiagram-v2
  [*] --> Idle
  Idle --> Running : start
  Running --> [*] : done
`;
  const diagram = parseMermaidDiagram(src);
  assert.ok(diagram);
  assert.equal(diagram.kind, 'flowchart');
  assert.equal(diagram.nodes.filter((n) => n.shape === 'terminal').length, 2);
  assert.equal(diagram.edges.length, 3);
  assert.equal(diagram.edges[1]!.label, 'start');
});

test('parseMermaidDiagram parses bidirectional, undirected, and inline-labeled connectors', () => {
  const src = `
flowchart LR
  A <--> B
  B --- C
  C -- send request --> D
  D -. async job .-> E
  E == fast path ==> F
  F -.- G
  G === H
`;
  const diagram = parseMermaidDiagram(src);
  assert.ok(diagram);
  assert.equal(diagram.kind, 'flowchart');
  assert.equal(diagram.edges.length, 7);
  assert.deepEqual(
    diagram.edges.map((e) => ({
      from: e.from,
      to: e.to,
      style: e.style,
      arrowStart: e.arrowStart,
      arrowEnd: e.arrowEnd,
      label: e.label,
    })),
    [
      { from: 'A', to: 'B', style: 'solid', arrowStart: true, arrowEnd: true, label: undefined },
      { from: 'B', to: 'C', style: 'solid', arrowStart: false, arrowEnd: false, label: undefined },
      {
        from: 'C',
        to: 'D',
        style: 'solid',
        arrowStart: false,
        arrowEnd: true,
        label: 'send request',
      },
      {
        from: 'D',
        to: 'E',
        style: 'dashed',
        arrowStart: false,
        arrowEnd: true,
        label: 'async job',
      },
      {
        from: 'E',
        to: 'F',
        style: 'thick',
        arrowStart: false,
        arrowEnd: true,
        label: 'fast path',
      },
      { from: 'F', to: 'G', style: 'dashed', arrowStart: false, arrowEnd: false, label: undefined },
      { from: 'G', to: 'H', style: 'thick', arrowStart: false, arrowEnd: false, label: undefined },
    ],
  );
});

test('parseMermaidDiagram returns null for unsupported or oversized diagrams', () => {
  assert.equal(parseMermaidDiagram(''), null);
  assert.equal(parseMermaidDiagram('gantt\n  title Schedule'), null);
  assert.equal(parseMermaidDiagram('erDiagram\n  A ||--o{ B : has'), null);
  assert.equal(parseMermaidDiagram(`flowchart TD\n${'A --> B\n'.repeat(3000)}`), null);
});
