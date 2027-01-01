// Pure-React SVG Mermaid diagram renderer (DESIGN 5, 8, 9, 10, 14):
// renders flowchart/graph, sequenceDiagram, and stateDiagram layouts from `@quokka/client-core`
// using Quiet Ink CSS token variables only (zero raw colors, zero innerHTML, zero scripts), with a
// quiet `图表 | 源码` switch, copy button, and full-size preview dialog.
import { Dialog } from '@base-ui/react/dialog';
import {
  parseMermaidDiagram,
  type FlowchartDiagram,
  type FlowchartNodeLayout,
  type MermaidDiagram,
  type SequenceDiagram,
} from '@quokka/client-core';
import { t } from '@quokka/strings';
import { ArrowsOutSimple, X } from '@phosphor-icons/react';
import { memo, useId, useMemo, useState } from 'react';
import { backdropClass, CopyButton, dialogPopupMotionClass, SegmentedControl } from './ui.tsx';

function pointsToSvgPath(points: readonly { x: number; y: number }[]): string {
  if (points.length === 0) return '';
  return points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${Math.round(p.x)} ${Math.round(p.y)}`)
    .join(' ');
}

function FlowchartNodeSvg({ node }: { node: FlowchartNodeLayout }) {
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  const textStartY = cy - ((node.lines.length - 1) * 16) / 2;

  if (node.shape === 'terminal') {
    const isEnd = node.id.startsWith('__end_');
    return (
      <g>
        {isEnd ? (
          <>
            <circle
              cx={cx}
              cy={cy}
              r={10}
              fill="var(--qk-color-surface-card)"
              stroke="var(--qk-color-text-primary)"
              strokeWidth={1.5}
            />
            <circle cx={cx} cy={cy} r={6} fill="var(--qk-color-text-primary)" />
          </>
        ) : (
          <circle cx={cx} cy={cy} r={8} fill="var(--qk-color-text-primary)" />
        )}
      </g>
    );
  }

  let shapeEl;
  if (node.shape === 'diamond') {
    const d = `M ${cx} ${node.y} L ${node.x + node.width} ${cy} L ${cx} ${node.y + node.height} L ${node.x} ${cy} Z`;
    shapeEl = (
      <path
        d={d}
        fill="var(--qk-color-surface-card)"
        stroke="var(--qk-color-line)"
        strokeWidth={1.25}
      />
    );
  } else if (node.shape === 'circle') {
    shapeEl = (
      <circle
        cx={cx}
        cy={cy}
        r={node.width / 2}
        fill="var(--qk-color-surface-card)"
        stroke="var(--qk-color-line)"
        strokeWidth={1.25}
      />
    );
  } else {
    const rx =
      node.shape === 'stadium' ? Math.round(node.height / 2) : node.shape === 'rounded' ? 10 : 6;
    shapeEl = (
      <rect
        x={node.x}
        y={node.y}
        width={node.width}
        height={node.height}
        rx={rx}
        ry={rx}
        fill="var(--qk-color-surface-card)"
        stroke="var(--qk-color-line)"
        strokeWidth={1.25}
      />
    );
  }

  return (
    <g>
      {shapeEl}
      <text
        x={cx}
        y={textStartY}
        textAnchor="middle"
        dominantBaseline="central"
        fill="var(--qk-color-text-primary)"
        fontSize={13}
      >
        {node.lines.map((line, i) => (
          <tspan key={i} x={cx} dy={i === 0 ? 0 : 16}>
            {line}
          </tspan>
        ))}
      </text>
    </g>
  );
}

function FlowchartSvg({ diagram, markerId }: { diagram: FlowchartDiagram; markerId: string }) {
  return (
    <svg
      viewBox={`0 0 ${diagram.width} ${diagram.height}`}
      width={diagram.width}
      height={diagram.height}
      role="img"
      aria-label={t('markdown.mermaid.label')}
      className="block h-auto max-w-full"
    >
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 10 10"
          refX={8.5}
          refY={5}
          markerWidth={7}
          markerHeight={7}
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--qk-color-text-muted)" />
        </marker>
      </defs>

      {diagram.groups.map((g) => (
        <g key={g.id}>
          <rect
            x={g.x}
            y={g.y}
            width={g.width}
            height={g.height}
            rx={10}
            fill="var(--qk-color-surface-sunken)"
            stroke="var(--qk-color-line)"
            strokeWidth={1}
            strokeDasharray="4 3"
          />
          <text
            x={g.x + 12}
            y={g.y + 15}
            fill="var(--qk-color-text-muted)"
            fontSize={12}
            fontWeight={500}
          >
            {g.title}
          </text>
        </g>
      ))}

      {diagram.edges.map((e) => {
        const strokeWidth = e.style === 'thick' ? 2.25 : 1.25;
        const dash = e.style === 'dashed' ? '5 4' : undefined;
        const labelW = e.label ? Math.min(180, Math.max(28, e.label.length * 10 + 14)) : 0;
        return (
          <g key={e.id}>
            <path
              d={pointsToSvgPath(e.points)}
              fill="none"
              stroke="var(--qk-color-text-muted)"
              strokeWidth={strokeWidth}
              strokeDasharray={dash}
              markerEnd={e.arrowEnd ? `url(#${markerId})` : undefined}
              markerStart={e.arrowStart ? `url(#${markerId})` : undefined}
            />
            {e.label && e.labelPos && (
              <g>
                <rect
                  x={e.labelPos.x - labelW / 2}
                  y={e.labelPos.y - 10}
                  width={labelW}
                  height={20}
                  rx={6}
                  fill="var(--qk-color-surface-card)"
                  stroke="var(--qk-color-line)"
                  strokeWidth={0.75}
                />
                <text
                  x={e.labelPos.x}
                  y={e.labelPos.y}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="var(--qk-color-text-secondary)"
                  fontSize={12}
                >
                  {e.label}
                </text>
              </g>
            )}
          </g>
        );
      })}

      {diagram.nodes.map((node) => (
        <FlowchartNodeSvg key={node.id} node={node} />
      ))}
    </svg>
  );
}

function SequenceSvg({ diagram, markerId }: { diagram: SequenceDiagram; markerId: string }) {
  return (
    <svg
      viewBox={`0 0 ${diagram.width} ${diagram.height}`}
      width={diagram.width}
      height={diagram.height}
      role="img"
      aria-label={t('markdown.mermaid.label')}
      className="block h-auto max-w-full"
    >
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 10 10"
          refX={8.5}
          refY={5}
          markerWidth={7}
          markerHeight={7}
          orient="auto"
        >
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--qk-color-text-muted)" />
        </marker>
      </defs>

      {diagram.blocks.map((blk) => (
        <g key={blk.id}>
          <rect
            x={blk.x}
            y={blk.y}
            width={blk.width}
            height={blk.height}
            rx={8}
            fill="var(--qk-color-surface-sunken)"
            stroke="var(--qk-color-line)"
            strokeWidth={1}
          />
          <text
            x={blk.x + 10}
            y={blk.y + 15}
            fill="var(--qk-color-text-muted)"
            fontSize={12}
            fontWeight={600}
          >
            {blk.label ? `${blk.kind}: ${blk.label}` : blk.kind}
          </text>
          {blk.dividers.map((div, di) => (
            <g key={di}>
              <line
                x1={blk.x}
                y1={div.y}
                x2={blk.x + blk.width}
                y2={div.y}
                stroke="var(--qk-color-line)"
                strokeDasharray="4 3"
              />
              {div.label && (
                <text x={blk.x + 10} y={div.y + 14} fill="var(--qk-color-text-muted)" fontSize={12}>
                  {div.label}
                </text>
              )}
            </g>
          ))}
        </g>
      ))}

      {diagram.participants.map((p) => (
        <g key={p.id}>
          <line
            x1={p.lifelineX}
            y1={p.lifelineTop}
            x2={p.lifelineX}
            y2={p.lifelineBottom}
            stroke="var(--qk-color-line)"
            strokeDasharray="4 4"
            strokeWidth={1.25}
          />
          <rect
            x={p.x}
            y={p.headerY}
            width={p.width}
            height={p.headerHeight}
            rx={p.isActor ? 19 : 8}
            fill="var(--qk-color-surface-card)"
            stroke="var(--qk-color-line)"
            strokeWidth={1.25}
          />
          <text
            x={p.lifelineX}
            y={p.headerY + p.headerHeight / 2}
            textAnchor="middle"
            dominantBaseline="central"
            fill="var(--qk-color-text-primary)"
            fontSize={13}
            fontWeight={500}
          >
            {p.label}
          </text>
        </g>
      ))}

      {diagram.messages.map((m) => {
        if (m.self) {
          const path = `M ${m.fromX} ${m.y - 6} L ${m.fromX + 38} ${m.y - 6} L ${m.fromX + 38} ${m.y + 10} L ${m.fromX + 2} ${m.y + 10}`;
          return (
            <g key={m.id}>
              <path
                d={path}
                fill="none"
                stroke="var(--qk-color-text-muted)"
                strokeWidth={1.25}
                strokeDasharray={m.dashed ? '5 4' : undefined}
                markerEnd={`url(#${markerId})`}
              />
              {m.label && (
                <text
                  x={m.fromX + 44}
                  y={m.y + 2}
                  dominantBaseline="central"
                  fill="var(--qk-color-text-secondary)"
                  fontSize={12}
                >
                  {m.label}
                </text>
              )}
            </g>
          );
        }
        const dir = m.toX >= m.fromX ? 1 : -1;
        const midX = (m.fromX + m.toX) / 2;
        return (
          <g key={m.id}>
            <line
              x1={m.fromX}
              y1={m.y}
              x2={m.toX - dir * 3}
              y2={m.y}
              stroke="var(--qk-color-text-muted)"
              strokeWidth={1.25}
              strokeDasharray={m.dashed ? '5 4' : undefined}
              markerEnd={`url(#${markerId})`}
            />
            {m.label && (
              <text
                x={midX}
                y={m.y - 8}
                textAnchor="middle"
                fill="var(--qk-color-text-secondary)"
                fontSize={12}
              >
                {m.label}
              </text>
            )}
          </g>
        );
      })}

      {diagram.notes.map((n) => (
        <g key={n.id}>
          <rect
            x={n.x}
            y={n.y}
            width={n.width}
            height={n.height}
            rx={6}
            fill="var(--qk-color-accent-soft)"
            stroke="var(--qk-color-line)"
            strokeWidth={1}
          />
          <text
            x={n.x + n.width / 2}
            y={n.y + n.height / 2 - ((n.lines.length - 1) * 15) / 2}
            textAnchor="middle"
            dominantBaseline="central"
            fill="var(--qk-color-text-primary)"
            fontSize={12}
          >
            {n.lines.map((line, i) => (
              <tspan key={i} x={n.x + n.width / 2} dy={i === 0 ? 0 : 15}>
                {line}
              </tspan>
            ))}
          </text>
        </g>
      ))}
    </svg>
  );
}

function MermaidGraphic({ diagram, markerId }: { diagram: MermaidDiagram; markerId: string }) {
  return diagram.kind === 'flowchart' ? (
    <FlowchartSvg diagram={diagram} markerId={markerId} />
  ) : (
    <SequenceSvg diagram={diagram} markerId={markerId} />
  );
}

export const MermaidBlock = memo(function MermaidBlock({
  source,
  surface = 'default',
}: {
  source: string;
  surface?: 'default' | 'sunken';
}) {
  const diagram = useMemo(() => parseMermaidDiagram(source), [source]);
  const [view, setView] = useState<'diagram' | 'source'>('diagram');
  const [expanded, setExpanded] = useState(false);
  const rawId = useId();
  const inlineMarkerId = `qk-mmd-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const modalMarkerId = `${inlineMarkerId}-lg`;

  const viewOptions = useMemo(
    () => [
      { value: 'diagram' as const, label: t('markdown.mermaid.diagram') },
      { value: 'source' as const, label: t('markdown.mermaid.source') },
    ],
    [],
  );

  if (!diagram) return null;

  return (
    <div
      data-mermaid=""
      className={
        'w-full min-w-0 max-w-full overflow-hidden rounded-card border border-line ' +
        (surface === 'sunken' ? 'bg-surface-card' : 'bg-surface-sunken')
      }
    >
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 px-3 py-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-caption text-text-muted">mermaid</span>
          <SegmentedControl
            aria-label={t('markdown.mermaid.label')}
            options={viewOptions}
            value={view}
            onChange={setView}
          />
        </div>
        <div className="flex items-center gap-1">
          {view === 'diagram' && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              aria-label={t('markdown.mermaid.expand')}
              title={t('markdown.mermaid.expand')}
              className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-card hover:text-text-primary"
            >
              <ArrowsOutSimple aria-hidden size={16} />
            </button>
          )}
          <CopyButton
            text={source}
            label={t('assistant.copy')}
            copiedLabel={t('assistant.copied')}
            className="min-h-11 px-3 text-secondary text-text-secondary"
          />
        </div>
      </div>

      {view === 'diagram' ? (
        <div className="pa-no-scrollbar overflow-x-auto bg-surface-card p-4">
          <MermaidGraphic diagram={diagram} markerId={inlineMarkerId} />
        </div>
      ) : (
        <pre
          tabIndex={0}
          role="region"
          aria-label={t('chat.code.scrollRegion', { lang: 'mermaid' })}
          className="pa-no-scrollbar overflow-x-auto overscroll-x-contain px-4 pt-1 pb-4 font-mono text-secondary whitespace-pre"
        >
          <code>{source}</code>
        </pre>
      )}

      <Dialog.Root open={expanded} onOpenChange={setExpanded}>
        <Dialog.Portal>
          <Dialog.Backdrop className={backdropClass} />
          <Dialog.Popup
            className={`fixed top-1/2 left-1/2 z-50 flex max-h-[90vh] w-[min(calc(100vw-32px),960px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-2 overscroll-contain rounded-sheet border border-line bg-surface-card p-3 text-text-primary shadow-overlay ${dialogPopupMotionClass}`}
          >
            <div className="flex items-center justify-between gap-2">
              <Dialog.Title className="pl-2 text-secondary font-medium text-text-secondary">
                {t('markdown.mermaid.label')}
              </Dialog.Title>
              <Dialog.Close
                aria-label={t('assistant.imageClose')}
                title={t('assistant.imageClose')}
                className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
              >
                <X aria-hidden size={20} />
              </Dialog.Close>
            </div>
            <div className="overflow-auto rounded-card bg-surface-page p-4">
              <MermaidGraphic diagram={diagram} markerId={modalMarkerId} />
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
});
