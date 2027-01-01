// Native SVG Mermaid diagram renderer using react-native-svg and Quiet Ink tokens (DESIGN 5, 8, 9, 10):
// zero raw colors, zero webviews, zero scripts; falls back to source toggle via SegmentedControl.
import {
  parseMermaidDiagram,
  type FlowchartDiagram,
  type FlowchartNodeLayout,
  type MermaidDiagram,
  type SequenceDiagram,
} from '@quokka/client-core';
import { t } from '@quokka/strings';
import { Check, Copy } from 'phosphor-react-native';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Svg, {
  Circle,
  Defs,
  G,
  Line,
  Marker,
  Path,
  Rect,
  Text as SvgText,
  TSpan,
} from 'react-native-svg';
import { copyToClipboard } from '../lib/clipboard.ts';
import { monoStyle, textStyle, useTheme, type MobileTheme } from '../theme/index.tsx';
import { SegmentedControl } from './ui.tsx';

function pointsToPath(points: readonly { x: number; y: number }[]): string {
  if (points.length === 0) return '';
  return points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${Math.round(p.x)} ${Math.round(p.y)}`)
    .join(' ');
}

function FlowchartNodeNative({ node, theme }: { node: FlowchartNodeLayout; theme: MobileTheme }) {
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  const startY = cy - ((node.lines.length - 1) * 16) / 2;

  if (node.shape === 'terminal') {
    const isEnd = node.id.startsWith('__end_');
    return (
      <G>
        {isEnd ? (
          <>
            <Circle
              cx={cx}
              cy={cy}
              r={10}
              fill={theme.color['surface.card']}
              stroke={theme.color['text.primary']}
              strokeWidth={1.5}
            />
            <Circle cx={cx} cy={cy} r={6} fill={theme.color['text.primary']} />
          </>
        ) : (
          <Circle cx={cx} cy={cy} r={8} fill={theme.color['text.primary']} />
        )}
      </G>
    );
  }

  let shapeEl;
  if (node.shape === 'diamond') {
    const d = `M ${cx} ${node.y} L ${node.x + node.width} ${cy} L ${cx} ${node.y + node.height} L ${node.x} ${cy} Z`;
    shapeEl = (
      <Path d={d} fill={theme.color['surface.card']} stroke={theme.color.line} strokeWidth={1.25} />
    );
  } else if (node.shape === 'circle') {
    shapeEl = (
      <Circle
        cx={cx}
        cy={cy}
        r={node.width / 2}
        fill={theme.color['surface.card']}
        stroke={theme.color.line}
        strokeWidth={1.25}
      />
    );
  } else {
    const rx =
      node.shape === 'stadium' ? Math.round(node.height / 2) : node.shape === 'rounded' ? 10 : 6;
    shapeEl = (
      <Rect
        x={node.x}
        y={node.y}
        width={node.width}
        height={node.height}
        rx={rx}
        ry={rx}
        fill={theme.color['surface.card']}
        stroke={theme.color.line}
        strokeWidth={1.25}
      />
    );
  }

  return (
    <G>
      {shapeEl}
      <SvgText
        x={cx}
        y={startY}
        textAnchor="middle"
        alignmentBaseline="central"
        fill={theme.color['text.primary']}
        fontSize={13}
      >
        {node.lines.map((line, i) => (
          <TSpan key={i} x={cx} dy={i === 0 ? 0 : 16}>
            {line}
          </TSpan>
        ))}
      </SvgText>
    </G>
  );
}

function FlowchartNative({ diagram, theme }: { diagram: FlowchartDiagram; theme: MobileTheme }) {
  return (
    <Svg
      width={diagram.width}
      height={diagram.height}
      viewBox={`0 0 ${diagram.width} ${diagram.height}`}
    >
      <Defs>
        <Marker
          id="qkArrow"
          viewBox="0 0 10 10"
          refX={8.5}
          refY={5}
          markerWidth={7}
          markerHeight={7}
          orient="auto-start-reverse"
        >
          <Path d="M 1 1.5 L 9 5 L 1 8.5 z" fill={theme.color['text.muted']} />
        </Marker>
      </Defs>

      {diagram.groups.map((g) => (
        <G key={g.id}>
          <Rect
            x={g.x}
            y={g.y}
            width={g.width}
            height={g.height}
            rx={10}
            fill={theme.color['surface.sunken']}
            stroke={theme.color.line}
            strokeWidth={1}
            strokeDasharray="4,3"
          />
          <SvgText
            x={g.x + 12}
            y={g.y + 15}
            fill={theme.color['text.muted']}
            fontSize={12}
            fontWeight="500"
          >
            {g.title}
          </SvgText>
        </G>
      ))}

      {diagram.edges.map((e) => {
        const strokeWidth = e.style === 'thick' ? 2.25 : 1.25;
        const dash = e.style === 'dashed' ? '5,4' : undefined;
        const labelW = e.label ? Math.min(180, Math.max(28, e.label.length * 10 + 14)) : 0;
        return (
          <G key={e.id}>
            <Path
              d={pointsToPath(e.points)}
              fill="none"
              stroke={theme.color['text.muted']}
              strokeWidth={strokeWidth}
              {...(dash ? { strokeDasharray: dash } : {})}
              {...(e.arrowEnd ? { markerEnd: 'url(#qkArrow)' } : {})}
              {...(e.arrowStart ? { markerStart: 'url(#qkArrow)' } : {})}
            />
            {e.label && e.labelPos && (
              <G>
                <Rect
                  x={e.labelPos.x - labelW / 2}
                  y={e.labelPos.y - 10}
                  width={labelW}
                  height={20}
                  rx={6}
                  fill={theme.color['surface.card']}
                  stroke={theme.color.line}
                  strokeWidth={0.75}
                />
                <SvgText
                  x={e.labelPos.x}
                  y={e.labelPos.y + 4}
                  textAnchor="middle"
                  fill={theme.color['text.secondary']}
                  fontSize={12}
                >
                  {e.label}
                </SvgText>
              </G>
            )}
          </G>
        );
      })}

      {diagram.nodes.map((node) => (
        <FlowchartNodeNative key={node.id} node={node} theme={theme} />
      ))}
    </Svg>
  );
}

function SequenceNative({ diagram, theme }: { diagram: SequenceDiagram; theme: MobileTheme }) {
  return (
    <Svg
      width={diagram.width}
      height={diagram.height}
      viewBox={`0 0 ${diagram.width} ${diagram.height}`}
    >
      <Defs>
        <Marker
          id="qkArrowSeq"
          viewBox="0 0 10 10"
          refX={8.5}
          refY={5}
          markerWidth={7}
          markerHeight={7}
          orient="auto"
        >
          <Path d="M 1 1.5 L 9 5 L 1 8.5 z" fill={theme.color['text.muted']} />
        </Marker>
      </Defs>

      {diagram.blocks.map((blk) => (
        <G key={blk.id}>
          <Rect
            x={blk.x}
            y={blk.y}
            width={blk.width}
            height={blk.height}
            rx={8}
            fill={theme.color['surface.sunken']}
            stroke={theme.color.line}
            strokeWidth={1}
          />
          <SvgText
            x={blk.x + 10}
            y={blk.y + 15}
            fill={theme.color['text.muted']}
            fontSize={12}
            fontWeight="600"
          >
            {blk.label ? `${blk.kind}: ${blk.label}` : blk.kind}
          </SvgText>
          {blk.dividers.map((div, di) => (
            <G key={di}>
              <Line
                x1={blk.x}
                y1={div.y}
                x2={blk.x + blk.width}
                y2={div.y}
                stroke={theme.color.line}
                strokeDasharray="4,3"
              />
              {div.label && (
                <SvgText
                  x={blk.x + 10}
                  y={div.y + 14}
                  fill={theme.color['text.muted']}
                  fontSize={12}
                >
                  {div.label}
                </SvgText>
              )}
            </G>
          ))}
        </G>
      ))}

      {diagram.participants.map((p) => (
        <G key={p.id}>
          <Line
            x1={p.lifelineX}
            y1={p.lifelineTop}
            x2={p.lifelineX}
            y2={p.lifelineBottom}
            stroke={theme.color.line}
            strokeDasharray="4,4"
            strokeWidth={1.25}
          />
          <Rect
            x={p.x}
            y={p.headerY}
            width={p.width}
            height={p.headerHeight}
            rx={p.isActor ? 19 : 8}
            fill={theme.color['surface.card']}
            stroke={theme.color.line}
            strokeWidth={1.25}
          />
          <SvgText
            x={p.lifelineX}
            y={p.headerY + p.headerHeight / 2 + 4}
            textAnchor="middle"
            fill={theme.color['text.primary']}
            fontSize={13}
            fontWeight="500"
          >
            {p.label}
          </SvgText>
        </G>
      ))}

      {diagram.messages.map((m) => {
        if (m.self) {
          const path = `M ${m.fromX} ${m.y - 6} L ${m.fromX + 38} ${m.y - 6} L ${m.fromX + 38} ${m.y + 10} L ${m.fromX + 2} ${m.y + 10}`;
          return (
            <G key={m.id}>
              <Path
                d={path}
                fill="none"
                stroke={theme.color['text.muted']}
                strokeWidth={1.25}
                {...(m.dashed ? { strokeDasharray: '5,4' } : {})}
                markerEnd="url(#qkArrowSeq)"
              />
              {m.label && (
                <SvgText
                  x={m.fromX + 44}
                  y={m.y + 6}
                  fill={theme.color['text.secondary']}
                  fontSize={12}
                >
                  {m.label}
                </SvgText>
              )}
            </G>
          );
        }
        const dir = m.toX >= m.fromX ? 1 : -1;
        const midX = (m.fromX + m.toX) / 2;
        return (
          <G key={m.id}>
            <Line
              x1={m.fromX}
              y1={m.y}
              x2={m.toX - dir * 3}
              y2={m.y}
              stroke={theme.color['text.muted']}
              strokeWidth={1.25}
              {...(m.dashed ? { strokeDasharray: '5,4' } : {})}
              markerEnd="url(#qkArrowSeq)"
            />
            {m.label && (
              <SvgText
                x={midX}
                y={m.y - 8}
                textAnchor="middle"
                fill={theme.color['text.secondary']}
                fontSize={12}
              >
                {m.label}
              </SvgText>
            )}
          </G>
        );
      })}

      {diagram.notes.map((n) => (
        <G key={n.id}>
          <Rect
            x={n.x}
            y={n.y}
            width={n.width}
            height={n.height}
            rx={6}
            fill={theme.color['accent.soft']}
            stroke={theme.color.line}
            strokeWidth={1}
          />
          <SvgText
            x={n.x + n.width / 2}
            y={n.y + n.height / 2 - ((n.lines.length - 1) * 15) / 2 + 4}
            textAnchor="middle"
            fill={theme.color['text.primary']}
            fontSize={12}
          >
            {n.lines.map((line, i) => (
              <TSpan key={i} x={n.x + n.width / 2} dy={i === 0 ? 0 : 15}>
                {line}
              </TSpan>
            ))}
          </SvgText>
        </G>
      ))}
    </Svg>
  );
}

function MermaidNativeGraphic({ diagram, theme }: { diagram: MermaidDiagram; theme: MobileTheme }) {
  return diagram.kind === 'flowchart' ? (
    <FlowchartNative diagram={diagram} theme={theme} />
  ) : (
    <SequenceNative diagram={diagram} theme={theme} />
  );
}

export const MobileMermaidBlock = memo(function MobileMermaidBlock({
  source,
  surface = 'default',
}: {
  source: string;
  surface?: 'default' | 'sunken';
}) {
  const theme = useTheme();
  const diagram = useMemo(() => parseMermaidDiagram(source), [source]);
  const [view, setView] = useState<'diagram' | 'source'>('diagram');
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleCopy = useCallback(() => {
    void copyToClipboard(source).then(() => {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    });
  }, [source]);

  const options = useMemo(
    () => [
      { value: 'diagram' as const, label: t('markdown.mermaid.diagram') },
      { value: 'source' as const, label: t('markdown.mermaid.source') },
    ],
    [],
  );

  if (!diagram) return null;

  return (
    <View
      style={{
        width: '100%',
        minWidth: 0,
        borderRadius: theme.radius.card,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.color.line,
        backgroundColor:
          surface === 'sunken' ? theme.color['surface.card'] : theme.color['surface.sunken'],
        overflow: 'hidden',
      }}
    >
      <View
        style={[
          styles.header,
          {
            paddingHorizontal: theme.space['3'],
            paddingVertical: theme.space['1'],
            gap: theme.space['2'],
          },
        ]}
      >
        <View style={[styles.row, { gap: theme.space['2'] }]}>
          <Text style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}>
            mermaid
          </Text>
          <SegmentedControl
            accessibilityLabel={t('markdown.mermaid.label')}
            options={options}
            value={view}
            onChange={setView}
          />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copied ? t('assistant.copied') : t('assistant.copy')}
          hitSlop={8}
          onPress={handleCopy}
          style={[
            styles.row,
            {
              gap: theme.space['1'],
              minHeight: theme.size.touch,
              paddingHorizontal: theme.space['2'],
            },
          ]}
        >
          {copied ? (
            <Check size={16} color={theme.color['status.done']} />
          ) : (
            <Copy size={16} color={theme.color['text.secondary']} />
          )}
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: copied ? theme.color['status.done'] : theme.color['text.secondary'] },
            ]}
          >
            {copied ? t('assistant.copied') : t('assistant.copy')}
          </Text>
        </Pressable>
      </View>

      {view === 'diagram' ? (
        <ScrollView
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator
          bounces={false}
          style={{ backgroundColor: theme.color['surface.card'] }}
          contentContainerStyle={{ padding: theme.space['3'] }}
        >
          <MermaidNativeGraphic diagram={diagram} theme={theme} />
        </ScrollView>
      ) : (
        <ScrollView
          horizontal
          nestedScrollEnabled
          bounces={false}
          contentContainerStyle={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['1'],
            paddingBottom: theme.space['4'],
          }}
        >
          <Text
            selectable
            style={[monoStyle(theme, 'secondary'), { color: theme.color['text.primary'] }]}
          >
            {source}
          </Text>
        </ScrollView>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
});
