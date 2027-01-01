// Native streaming Markdown renderer (DESIGN 6, 7, 10; Today redesign §5.4): splits blocks with
// marked.lexer, memoizes completed blocks while streaming, supports 17px conversation reading
// mode, horizontal scrolling for tables/code, >12-line code folding, and long-press paragraph
// quoting on phones.
import { parseMermaidDiagram, resolveMarkdownImageUrl } from '@quokka/client-core';
import { t } from '@quokka/strings';
import * as WebBrowser from 'expo-web-browser';
import {
  ArrowsClockwise,
  CaretDown,
  CaretUp,
  Check,
  CheckSquare,
  Copy,
  ImageBroken,
  Square,
} from 'phosphor-react-native';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ImageLoadEvent,
  type LayoutChangeEvent,
  type TextStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { copyToClipboard } from '../lib/clipboard.ts';
import { remoteAttachmentSource, type MobileImageSource } from '../lib/images.ts';
import {
  computeOrderedMarkerWidth,
  computeScrollTrackMetrics,
  computeTableColumnWidths,
  inlineText,
  isLongInlineCode,
  isSameMarkdownBlockRender,
  lexMarkdown,
  safeHref,
  splitParagraphSegments,
  type Token,
  type Tokens,
} from '../lib/markdown-ast.ts';
import { useMobileNavOptional } from '../state/mobile-nav.tsx';
import { useQuokka } from '../state/quokka.tsx';
import {
  inlineMonoStyle,
  monoStyle,
  proseStyle,
  resolveFontWeight,
  textStyle,
  useTheme,
  type MobileTheme,
} from '../theme/index.tsx';
import { useMobileMarkdownMedia } from './markdown-context.tsx';
import { MobileMermaidBlock } from './mermaid.tsx';
import { StreamingCaret, usePrefersReducedMotion } from './ui.tsx';

const CODE_FOLD_LINES = 12;

function openExternal(url: string): void {
  void WebBrowser.openBrowserAsync(url);
}

function readingProseStyle(
  theme: MobileTheme,
  reading: boolean,
  weight: 'regular' | 'medium' | 'semibold' = 'regular',
  compact = false,
): TextStyle {
  if (compact) return textStyle(theme, 'secondary', weight);
  return reading ? textStyle(theme, 'reading', weight) : proseStyle(theme, weight);
}

function renderInline(
  tokens: Token[] | undefined,
  theme: MobileTheme,
  keyPrefix: string,
  surface: 'default' | 'sunken' = 'default',
): ReactNode {
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'text': {
        const txt = token as Tokens.Text;
        return txt.tokens ? (
          <Text key={key}>{renderInline(txt.tokens, theme, key, surface)}</Text>
        ) : (
          <Text key={key}>{txt.text}</Text>
        );
      }
      case 'strong': {
        const s = token as Tokens.Strong;
        return (
          <Text key={key} style={{ fontWeight: resolveFontWeight(theme, 'semibold') }}>
            {renderInline(s.tokens, theme, key, surface)}
          </Text>
        );
      }
      case 'em': {
        // DESIGN 6: no italics for Chinese text; render with medium emphasis instead.
        const e = token as Tokens.Em;
        return (
          <Text key={key} style={{ fontWeight: resolveFontWeight(theme, 'medium') }}>
            {renderInline(e.tokens, theme, key, surface)}
          </Text>
        );
      }
      case 'del': {
        const d = token as Tokens.Del;
        return (
          <Text key={key} style={{ textDecorationLine: 'line-through' }}>
            {renderInline(d.tokens, theme, key, surface)}
          </Text>
        );
      }
      case 'codespan': {
        const c = token as Tokens.Codespan;
        const longSpan = isLongInlineCode(c.text);
        return (
          <Text
            key={key}
            style={[
              inlineMonoStyle(theme, 'secondary'),
              longSpan
                ? { color: theme.color['text.secondary'] }
                : {
                    backgroundColor:
                      surface === 'sunken'
                        ? theme.color['surface.card']
                        : theme.color['surface.sunken'],
                    color: theme.color['text.primary'],
                  },
            ]}
          >
            {longSpan ? c.text : `\u2009${c.text}\u2009`}
          </Text>
        );
      }
      case 'link': {
        const l = token as Tokens.Link;
        const target = safeHref(l.href);
        if (!target) {
          return <Text key={key}>{renderInline(l.tokens, theme, key, surface) ?? l.text}</Text>;
        }
        return (
          <Text
            key={key}
            accessibilityRole="link"
            onPress={() => openExternal(target)}
            style={{ color: theme.color.accent, textDecorationLine: 'underline' }}
          >
            {renderInline(l.tokens, theme, key, surface) ?? l.text}
          </Text>
        );
      }
      case 'image': {
        const img = token as Tokens.Image;
        return img.text ? <Text key={key}>{img.text}</Text> : null;
      }
      case 'br':
        return <Text key={key}>{'\n'}</Text>;
      case 'escape':
        return <Text key={key}>{(token as Tokens.Escape).text}</Text>;
      case 'html':
        return null;
      default:
        return 'raw' in token && typeof token.raw === 'string' ? (
          <Text key={key}>{token.raw}</Text>
        ) : null;
    }
  });
}

function MarkdownCodeBlock({
  code,
  theme,
  streaming = false,
  surface = 'default',
}: {
  code: Tokens.Code;
  theme: MobileTheme;
  streaming?: boolean;
  surface?: 'default' | 'sunken';
}) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  const [scrolledRight, setScrolledRight] = useState(false);
  const nav = useMobileNavOptional();
  const deskPanRef = nav?.deskPanRef;
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleLayout = useCallback((ev: LayoutChangeEvent) => {
    const next = ev.nativeEvent.layout.width;
    if (Number.isFinite(next) && next > 0) {
      setContainerWidth((prev) => (Math.abs(prev - next) >= 1 ? next : prev));
    }
  }, []);

  const handleContentSizeChange = useCallback((w: number) => {
    if (Number.isFinite(w) && w > 0) {
      setContentWidth((prev) => (Math.abs(prev - w) >= 1 ? w : prev));
    }
  }, []);

  const handleCopy = useCallback(() => {
    void copyToClipboard(code.text).then((direct) => {
      if (!direct) return;
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    });
  }, [code.text]);

  const lang = code.lang?.trim() ?? '';
  const hasMermaidDiagram = useMemo(
    () => !streaming && lang.toLowerCase() === 'mermaid' && parseMermaidDiagram(code.text) !== null,
    [streaming, lang, code.text],
  );
  const trimmed = code.text.endsWith('\n') ? code.text.slice(0, -1) : code.text;
  const lines = trimmed ? trimmed.split('\n') : [];
  const lineCount = lines.length;
  const foldable = !streaming && lineCount > CODE_FOLD_LINES;
  const folded = foldable && !expanded;
  const displayedCode = folded ? lines.slice(0, CODE_FOLD_LINES).join('\n') : code.text;
  const overflows = containerWidth > 0 && contentWidth > containerWidth + 1;
  const nativeScrollGesture = useMemo(() => {
    const g = Gesture.Native().enabled(overflows).disallowInterruption(true);
    if (overflows && scrolledRight && deskPanRef) g.blocksExternalGesture(deskPanRef);
    return g;
  }, [overflows, scrolledRight, deskPanRef]);

  if (hasMermaidDiagram) {
    return <MobileMermaidBlock source={code.text} surface={surface} />;
  }

  return (
    <View
      style={{
        width: '100%',
        minWidth: 0,
        backgroundColor:
          surface === 'sunken' ? theme.color['surface.card'] : theme.color['surface.sunken'],
        borderWidth: surface === 'sunken' ? StyleSheet.hairlineWidth : 0,
        borderColor: surface === 'sunken' ? theme.color.line : 'transparent',
        borderRadius: theme.radius.card,
        overflow: 'hidden',
      }}
    >
      <View
        style={[
          styles.codeHeader,
          {
            paddingLeft: theme.space['4'],
            paddingRight: theme.space['2'],
            minHeight: theme.size.touch,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            monoStyle(theme, 'secondary'),
            { flexShrink: 1, color: theme.color['text.muted'] },
          ]}
        >
          {lang}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copied ? t('assistant.copied') : t('assistant.copy')}
          hitSlop={8}
          onPress={handleCopy}
          style={[
            styles.copyBtn,
            {
              gap: theme.space['2'],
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
      <GestureDetector gesture={nativeScrollGesture}>
        <ScrollView
          horizontal
          nestedScrollEnabled
          scrollEnabled={overflows}
          showsHorizontalScrollIndicator={overflows}
          bounces={false}
          scrollEventThrottle={16}
          onScroll={(ev) => {
            const next = ev.nativeEvent.contentOffset.x > 2;
            setScrolledRight((prev) => (prev === next ? prev : next));
          }}
          onLayout={handleLayout}
          onContentSizeChange={handleContentSizeChange}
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
            {displayedCode}
          </Text>
        </ScrollView>
      </GestureDetector>
      {foldable && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((v) => !v)}
          style={[
            styles.foldBtn,
            {
              minHeight: 48,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.color.line,
              gap: theme.space['2'],
            },
          ]}
        >
          <Text
            style={[textStyle(theme, 'body', 'medium'), { color: theme.color['text.primary'] }]}
          >
            {expanded ? t('chat.code.collapse') : t('chat.code.expandAll', { count: lineCount })}
          </Text>
          {expanded ? (
            <CaretUp size={16} color={theme.color['text.primary']} />
          ) : (
            <CaretDown size={16} color={theme.color['text.primary']} />
          )}
        </Pressable>
      )}
    </View>
  );
}

function MarkdownTable({
  table,
  theme,
  bleedHorizontal = 0,
}: {
  table: Tokens.Table;
  theme: MobileTheme;
  bleedHorizontal?: number;
}) {
  const { fontScale } = useWindowDimensions();
  const nav = useMobileNavOptional();
  const deskPanRef = nav?.deskPanRef;
  const [containerWidth, setContainerWidth] = useState(0);
  const [scrollX, setScrollX] = useState(0);

  const handleLayout = useCallback((ev: LayoutChangeEvent) => {
    const next = ev.nativeEvent.layout.width;
    if (Number.isFinite(next) && next > 0) {
      setContainerWidth((prev) => (Math.abs(prev - next) >= 1 ? next : prev));
    }
  }, []);

  const clampedScale = Math.max(1, Math.min(1.6, Number.isFinite(fontScale) ? fontScale : 1));
  const innerWidth = containerWidth > 2 ? containerWidth - 2 : 0;
  const colWidths = useMemo(
    () =>
      computeTableColumnWidths(table, {
        containerWidth: innerWidth,
        fontSize: theme.text.secondary.size * clampedScale,
        cellHorizontalPadding: theme.space['3'],
        flushOuterEdges: true,
      }),
    [table, innerWidth, theme.text.secondary.size, clampedScale, theme.space],
  );

  const colCount = colWidths.length;
  const totalWidth = colWidths.reduce((sum, w) => sum + w, 0);
  const overflows = innerWidth > 0 && totalWidth > innerWidth + 1;
  const bleed = overflows ? bleedHorizontal : 0;
  const viewportWidth = innerWidth + bleed * 2;
  const contentWidth = totalWidth + bleed * 2;
  const scrolledRight = scrollX > 2;
  const track = useMemo(
    () => computeScrollTrackMetrics(scrollX, contentWidth, viewportWidth),
    [scrollX, contentWidth, viewportWidth],
  );

  const nativeScrollGesture = useMemo(() => {
    const g = Gesture.Native().enabled(overflows).disallowInterruption(true);
    if (overflows && scrolledRight && deskPanRef) g.blocksExternalGesture(deskPanRef);
    return g;
  }, [overflows, scrolledRight, deskPanRef]);

  if (colCount === 0) return null;

  return (
    <View
      onLayout={handleLayout}
      style={
        bleed > 0
          ? { width: '100%', minWidth: 0 }
          : { width: '100%', minWidth: 0, overflow: 'hidden' }
      }
    >
      <View
        style={
          bleed > 0
            ? { marginHorizontal: -bleed, overflow: 'hidden' }
            : { width: '100%', minWidth: 0 }
        }
      >
        <GestureDetector gesture={nativeScrollGesture}>
          <ScrollView
            horizontal
            nestedScrollEnabled
            scrollEnabled={overflows}
            showsHorizontalScrollIndicator={false}
            bounces={false}
            scrollEventThrottle={16}
            onScroll={(ev) => {
              const x = Math.max(0, ev.nativeEvent.contentOffset.x);
              setScrollX((prev) => (Math.abs(prev - x) >= 1 ? x : prev));
            }}
            contentContainerStyle={bleed > 0 ? { paddingHorizontal: bleed } : undefined}
          >
            <View>
              <View
                style={[
                  styles.tableRow,
                  {
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: theme.color.line,
                  },
                ]}
              >
                {Array.from({ length: colCount }, (_, ci) => {
                  const cell = table.header[ci];
                  const align = table.align[ci] ?? 'left';
                  return (
                    <View
                      key={ci}
                      style={{
                        width: colWidths[ci],
                        paddingLeft: ci === 0 ? 0 : theme.space['3'],
                        paddingVertical: theme.space['2'],
                      }}
                    >
                      <Text
                        selectable
                        style={[
                          textStyle(theme, 'secondary', 'semibold'),
                          { color: theme.color['text.primary'], textAlign: align },
                        ]}
                      >
                        {cell ? renderInline(cell.tokens, theme, `th-${ci}`) : null}
                      </Text>
                    </View>
                  );
                })}
              </View>
              {table.rows.map((row, ri) => (
                <View
                  key={ri}
                  style={[
                    styles.tableRow,
                    {
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: theme.color.line,
                    },
                  ]}
                >
                  {Array.from({ length: colCount }, (_, ci) => {
                    const cell = row[ci];
                    const align = table.align[ci] ?? 'left';
                    return (
                      <View
                        key={ci}
                        style={{
                          width: colWidths[ci],
                          paddingLeft: ci === 0 ? 0 : theme.space['3'],
                          paddingVertical: theme.space['2'],
                        }}
                      >
                        <Text
                          selectable
                          style={[
                            textStyle(theme, 'secondary', 'regular'),
                            { color: theme.color['text.primary'], textAlign: align },
                          ]}
                        >
                          {cell ? renderInline(cell.tokens, theme, `td-${ri}-${ci}`) : null}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ))}
            </View>
          </ScrollView>
        </GestureDetector>
      </View>

      {/* Quiet horizontal scroll track below overflowing tables so header rules stay complete (DESIGN 5, 8). */}
      {overflows && (
        <View
          pointerEvents="none"
          style={{
            marginTop: theme.space['2'],
            height: 3,
            borderRadius: theme.radius.full,
            backgroundColor: theme.color['surface.sunken'],
            overflow: 'hidden',
          }}
        >
          <View
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: `${track.offsetRatio * 100}%`,
              width: `${track.thumbRatio * 100}%`,
              borderRadius: theme.radius.full,
              backgroundColor: theme.color['text.muted'],
              opacity: 0.45,
            }}
          />
        </View>
      )}
    </View>
  );
}

function MarkdownList({
  list,
  theme,
  reading,
  compact = false,
  surface = 'default',
  onLongPressBlock,
  taskId,
  base,
  authToken,
  onPreviewImage,
  depth = 0,
}: {
  list: Tokens.List;
  theme: MobileTheme;
  reading: boolean;
  compact?: boolean;
  surface?: 'default' | 'sunken';
  onLongPressBlock?: (text: string) => void;
  taskId?: string | undefined;
  base: string;
  authToken?: string | undefined;
  onPreviewImage?: ((source: MobileImageSource) => void) | undefined;
  depth?: number;
}) {
  const start = typeof list.start === 'number' ? list.start : 1;
  const maxNumber = start + Math.max(0, list.items.length - 1);
  const proseSpec = compact ? theme.text.secondary : reading ? theme.text.reading : theme.text.body;
  const markerMinWidth = computeOrderedMarkerWidth(proseSpec.size, maxNumber);
  const proseLineHeight = Math.round(proseSpec.size * proseSpec.leading);
  return (
    <View
      style={{
        gap: compact ? theme.space['1'] : theme.space['2'],
        paddingLeft: depth === 0 ? 0 : theme.space['3'],
      }}
    >
      {list.items.map((item, idx) => {
        const visibleChildren = item.tokens.filter(
          (child) => child.type !== 'space' && child.type !== 'html' && child.type !== 'checkbox',
        );
        return (
          <View
            key={idx}
            style={[styles.listItem, { gap: list.ordered ? theme.space['1'] : theme.space['2'] }]}
          >
            {item.task ? (
              <View
                accessible
                accessibilityRole="checkbox"
                accessibilityState={{ checked: Boolean(item.checked), disabled: true }}
                style={[styles.bulletWrap, { width: proseSpec.size, height: proseLineHeight }]}
              >
                {item.checked ? (
                  <CheckSquare size={proseSpec.size} color={theme.color['text.secondary']} />
                ) : (
                  <Square size={proseSpec.size} color={theme.color['text.muted']} />
                )}
              </View>
            ) : list.ordered ? (
              <Text
                style={[
                  readingProseStyle(theme, reading, 'medium', compact),
                  styles.orderedMarker,
                  { minWidth: markerMinWidth, color: theme.color['text.muted'] },
                ]}
              >
                {`${start + idx}.`}
              </Text>
            ) : (
              <View style={[styles.bulletWrap, { height: proseLineHeight }]}>
                <View
                  style={
                    depth === 0
                      ? [
                          styles.bulletSolid,
                          {
                            borderRadius: theme.radius.full,
                            backgroundColor: theme.color['text.muted'],
                          },
                        ]
                      : [
                          styles.bulletRing,
                          {
                            borderRadius: theme.radius.full,
                            borderColor: theme.color['text.muted'],
                          },
                        ]
                  }
                />
              </View>
            )}
            <View style={[styles.flex1, { minWidth: 0, gap: theme.space['2'] }]}>
              {visibleChildren.map((child, ci) => {
                const childKey = `li-${depth}-${idx}-${ci}`;
                if (child.type === 'text') {
                  const txt = child as Tokens.Text;
                  const segments = txt.tokens ? splitParagraphSegments(txt.tokens) : [];
                  if (segments.some((seg) => seg.kind === 'image')) {
                    return (
                      <View key={childKey} style={{ width: '100%', gap: theme.space['2'] }}>
                        {segments.map((seg, si) => {
                          if (seg.kind === 'image') {
                            return (
                              <MarkdownInlineImage
                                key={`${childKey}-img-${si}`}
                                token={seg.token}
                                theme={theme}
                                taskId={taskId}
                                base={base}
                                authToken={authToken}
                                onPreviewImage={onPreviewImage}
                              />
                            );
                          }
                          const plain = inlineText(seg.tokens).trim();
                          return (
                            <Text
                              key={`${childKey}-txt-${si}`}
                              selectable
                              onLongPress={
                                onLongPressBlock && plain
                                  ? () => onLongPressBlock(plain)
                                  : undefined
                              }
                              style={[
                                readingProseStyle(theme, reading, 'regular', compact),
                                { color: theme.color['text.primary'] },
                              ]}
                            >
                              {renderInline(seg.tokens, theme, `${childKey}-${si}`, surface)}
                            </Text>
                          );
                        })}
                      </View>
                    );
                  }
                  const plain = txt.tokens ? inlineText(txt.tokens) : txt.text;
                  return (
                    <Text
                      key={childKey}
                      selectable
                      onLongPress={
                        onLongPressBlock ? () => onLongPressBlock(plain.trim()) : undefined
                      }
                      style={[
                        readingProseStyle(theme, reading, 'regular', compact),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {txt.tokens ? renderInline(txt.tokens, theme, childKey, surface) : txt.text}
                    </Text>
                  );
                }
                if (child.type === 'paragraph') {
                  const p = child as Tokens.Paragraph;
                  const segments = splitParagraphSegments(p.tokens);
                  if (segments.some((seg) => seg.kind === 'image')) {
                    return (
                      <View key={childKey} style={{ width: '100%', gap: theme.space['2'] }}>
                        {segments.map((seg, si) => {
                          if (seg.kind === 'image') {
                            return (
                              <MarkdownInlineImage
                                key={`${childKey}-img-${si}`}
                                token={seg.token}
                                theme={theme}
                                taskId={taskId}
                                base={base}
                                authToken={authToken}
                                onPreviewImage={onPreviewImage}
                              />
                            );
                          }
                          const plain = inlineText(seg.tokens).trim();
                          return (
                            <Text
                              key={`${childKey}-txt-${si}`}
                              selectable
                              onLongPress={
                                onLongPressBlock && plain
                                  ? () => onLongPressBlock(plain)
                                  : undefined
                              }
                              style={[
                                readingProseStyle(theme, reading, 'regular', compact),
                                { color: theme.color['text.primary'] },
                              ]}
                            >
                              {renderInline(seg.tokens, theme, `${childKey}-${si}`, surface)}
                            </Text>
                          );
                        })}
                      </View>
                    );
                  }
                  const plain = inlineText(p.tokens).trim();
                  return (
                    <Text
                      key={childKey}
                      selectable
                      onLongPress={onLongPressBlock ? () => onLongPressBlock(plain) : undefined}
                      style={[
                        readingProseStyle(theme, reading, 'regular', compact),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {renderInline(p.tokens, theme, childKey, surface)}
                    </Text>
                  );
                }
                if (child.type === 'list') {
                  return (
                    <MarkdownList
                      key={childKey}
                      list={child as Tokens.List}
                      theme={theme}
                      reading={reading}
                      compact={compact}
                      surface={surface}
                      taskId={taskId}
                      base={base}
                      authToken={authToken}
                      onPreviewImage={onPreviewImage}
                      {...(onLongPressBlock ? { onLongPressBlock } : {})}
                      depth={depth + 1}
                    />
                  );
                }
                return (
                  <MarkdownBlock
                    key={childKey}
                    token={child}
                    theme={theme}
                    reading={reading}
                    compact={compact}
                    surface={surface}
                    streaming={false}
                    isFirst={ci === 0}
                    hasNext={ci < visibleChildren.length - 1}
                    taskId={taskId}
                    base={base}
                    authToken={authToken}
                    onPreviewImage={onPreviewImage}
                    {...(onLongPressBlock ? { onLongPressBlock } : {})}
                  />
                );
              })}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** Subtle UI-thread opacity fade-in for newly mounted streaming blocks (DESIGN 11). */
function StreamingBlockFade({ animate, children }: { animate: boolean; children: ReactNode }) {
  const reducedMotion = usePrefersReducedMotion();
  const shouldFade = animate && !reducedMotion;
  const opacity = useSharedValue(shouldFade ? 0 : 1);

  useEffect(() => {
    if (!shouldFade) {
      opacity.value = 1;
      return;
    }
    opacity.value = withTiming(1, {
      duration: 140,
      easing: Easing.out(Easing.cubic),
    });
  }, [shouldFade, opacity]);

  const animStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  if (!shouldFade) return <>{children}</>;
  return <Animated.View style={animStyle}>{children}</Animated.View>;
}

/** Inline pulsing streaming caret rendered inside the trailing Text block (DESIGN 4, 11). */
function InlineStreamingCaret({ color }: { color: string }) {
  const reducedMotion = usePrefersReducedMotion();
  const opacity = useSharedValue(1);

  useEffect(() => {
    if (reducedMotion) {
      cancelAnimation(opacity);
      opacity.value = 1;
      return;
    }
    opacity.value = 1;
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.25, { duration: 550, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: 550, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(opacity);
  }, [reducedMotion, opacity]);

  const animStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.Text style={[{ color }, animStyle]} accessibilityElementsHidden>
      {' \u258F'}
    </Animated.Text>
  );
}

function MarkdownInlineImage({
  token,
  theme,
  taskId,
  base,
  authToken,
  onPreviewImage,
}: {
  token: Tokens.Image;
  theme: MobileTheme;
  taskId?: string | undefined;
  base: string;
  authToken?: string | undefined;
  onPreviewImage?: ((source: MobileImageSource) => void) | undefined;
}) {
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [aspectRatio, setAspectRatio] = useState(16 / 10);
  const resolved = useMemo(
    () =>
      resolveMarkdownImageUrl(token.href, {
        ...(taskId ? { taskId } : {}),
        base,
      }),
    [token.href, taskId, base],
  );
  useEffect(() => {
    setFailed(false);
    setRetrySeq(0);
  }, [resolved?.url]);

  if (!resolved) {
    const trimmedAlt = token.text?.trim();
    return (
      <View
        style={[
          styles.imageFallback,
          {
            gap: theme.space['2'],
            paddingHorizontal: theme.space['3'],
            paddingVertical: theme.space['2'],
            borderRadius: theme.radius.mark,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.color.line,
            backgroundColor: theme.color['surface.sunken'],
          },
        ]}
      >
        <ImageBroken size={16} color={theme.color['text.muted']} />
        <Text
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {trimmedAlt
            ? t('assistant.imageUnavailableWithAlt', { alt: trimmedAlt })
            : t('assistant.imageUnavailable')}
        </Text>
      </View>
    );
  }

  const displayUrl =
    retrySeq > 0
      ? `${resolved.url}${resolved.url.includes('?') ? '&' : '?'}qk_retry=${retrySeq}`
      : resolved.url;

  // SECURITY: never attach Quokka's Bearer credential to external https:// hosts.
  const source: MobileImageSource = resolved.external
    ? { uri: displayUrl }
    : remoteAttachmentSource(displayUrl, authToken);

  if (failed) {
    return (
      <View
        style={[
          styles.imageFallback,
          {
            gap: theme.space['2'],
            paddingHorizontal: theme.space['3'],
            paddingVertical: theme.space['2'],
            borderRadius: theme.radius.mark,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.color.line,
            backgroundColor: theme.color['surface.sunken'],
          },
        ]}
      >
        <ImageBroken size={16} color={theme.color['text.muted']} />
        <Text
          style={[
            textStyle(theme, 'caption', 'regular'),
            { flexShrink: 1, color: theme.color['text.muted'] },
          ]}
        >
          {token.text?.trim() || t('assistant.imageLoadFailed')}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('assistant.imageRetry')}
          onPress={() => {
            setFailed(false);
            setRetrySeq((n) => n + 1);
          }}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: theme.space['1'],
            paddingHorizontal: theme.space['2'],
            paddingVertical: theme.space['1'],
          }}
        >
          <ArrowsClockwise size={14} color={theme.color['text.secondary']} />
          <Text
            style={[
              textStyle(theme, 'caption', 'medium'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('assistant.imageRetry')}
          </Text>
        </Pressable>
      </View>
    );
  }

  const handleLoad = (ev: ImageLoadEvent) => {
    const w = ev.nativeEvent.source?.width;
    const h = ev.nativeEvent.source?.height;
    if (w && h && w > 0 && h > 0) {
      setAspectRatio(Math.min(2.5, Math.max(0.5, w / h)));
    }
  };

  const imageEl = (
    <Image
      source={source}
      accessibilityLabel={token.text?.trim() || t('assistant.imageAlt')}
      onLoad={handleLoad}
      onError={() => setFailed(true)}
      resizeMode="contain"
      style={{
        width: '100%',
        aspectRatio,
        maxHeight: 280,
      }}
    />
  );

  const frameStyle = {
    width: '100%' as const,
    overflow: 'hidden' as const,
    borderRadius: theme.radius.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.color.line,
    backgroundColor: theme.color['surface.sunken'],
  };

  if (onPreviewImage) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('assistant.imagePreview')}
        onPress={() => onPreviewImage(source)}
        style={frameStyle}
      >
        {imageEl}
      </Pressable>
    );
  }
  return <View style={frameStyle}>{imageEl}</View>;
}

const MarkdownBlock = memo(
  function MarkdownBlock({
    token,
    theme,
    reading,
    compact = false,
    surface = 'default',
    streaming,
    showInlineCaret = false,
    isFirst,
    hasNext,
    tone = 'primary',
    onLongPressBlock,
    bleedHorizontal = 0,
    taskId,
    base,
    authToken,
    onPreviewImage,
  }: {
    token: Token;
    theme: MobileTheme;
    reading: boolean;
    compact?: boolean;
    surface?: 'default' | 'sunken';
    streaming: boolean;
    showInlineCaret?: boolean;
    isFirst: boolean;
    hasNext: boolean;
    tone?: 'primary' | 'secondary';
    onLongPressBlock?: (text: string) => void;
    bleedHorizontal?: number;
    taskId?: string | undefined;
    base: string;
    authToken?: string | undefined;
    onPreviewImage?: ((source: MobileImageSource) => void) | undefined;
  }) {
    const textColor =
      tone === 'secondary' ? theme.color['text.secondary'] : theme.color['text.primary'];

    switch (token.type) {
      case 'space':
      case 'html':
        return null;
      case 'paragraph': {
        const p = token as Tokens.Paragraph;
        const segments = splitParagraphSegments(p.tokens);
        const hasImages = segments.some((seg) => seg.kind === 'image');
        if (!hasImages) {
          const plain = inlineText(p.tokens).trim();
          return (
            <Text
              selectable
              onLongPress={onLongPressBlock && plain ? () => onLongPressBlock(plain) : undefined}
              style={[readingProseStyle(theme, reading, 'regular', compact), { color: textColor }]}
            >
              {renderInline(p.tokens, theme, 'p', surface)}
              {showInlineCaret ? <InlineStreamingCaret color={theme.color.accent} /> : null}
            </Text>
          );
        }
        const lastInlineIdx = segments.reduce(
          (acc, seg, idx) => (seg.kind === 'inline' ? idx : acc),
          -1,
        );
        return (
          <View style={{ width: '100%', gap: theme.space['2'] }}>
            {segments.map((seg, segIdx) => {
              if (seg.kind === 'image') {
                return (
                  <MarkdownInlineImage
                    key={`img-${segIdx}`}
                    token={seg.token}
                    theme={theme}
                    taskId={taskId}
                    base={base}
                    authToken={authToken}
                    onPreviewImage={onPreviewImage}
                  />
                );
              }
              const plain = inlineText(seg.tokens).trim();
              return (
                <Text
                  key={`txt-${segIdx}`}
                  selectable
                  onLongPress={
                    onLongPressBlock && plain ? () => onLongPressBlock(plain) : undefined
                  }
                  style={[
                    readingProseStyle(theme, reading, 'regular', compact),
                    { color: textColor },
                  ]}
                >
                  {renderInline(seg.tokens, theme, `p-${segIdx}`, surface)}
                  {showInlineCaret && segIdx === lastInlineIdx ? (
                    <InlineStreamingCaret color={theme.color.accent} />
                  ) : null}
                </Text>
              );
            })}
          </View>
        );
      }
      case 'heading': {
        const h = token as Tokens.Heading;
        const level = compact
          ? 'secondary'
          : h.depth === 1
            ? 'title'
            : h.depth === 2 && reading
              ? 'title'
              : h.depth <= 3
                ? 'heading'
                : 'body';
        const headingColor =
          h.depth >= 4 ? theme.color['text.secondary'] : theme.color['text.primary'];
        const topMargin = isFirst
          ? 0
          : compact
            ? theme.space['2']
            : h.depth <= 2
              ? theme.space['4']
              : theme.space['2'];
        return (
          <Text
            selectable
            style={[
              textStyle(theme, level, 'semibold'),
              {
                color: headingColor,
                marginTop: topMargin,
                marginBottom: hasNext ? -theme.space['1'] : 0,
              },
            ]}
          >
            {renderInline(h.tokens, theme, 'h', surface)}
            {showInlineCaret ? <InlineStreamingCaret color={theme.color.accent} /> : null}
          </Text>
        );
      }
      case 'blockquote': {
        const q = token as Tokens.Blockquote;
        const children = q.tokens.filter((c) => c.type !== 'space' && c.type !== 'html');
        return (
          <View
            style={
              reading
                ? {
                    backgroundColor: theme.color['surface.sunken'],
                    borderRadius: theme.radius.sheet,
                    paddingHorizontal: theme.space['4'],
                    paddingVertical: theme.space['3'],
                    gap: theme.space['2'],
                  }
                : {
                    borderLeftWidth: 2,
                    borderLeftColor: theme.color.line,
                    paddingLeft: theme.space['3'],
                    gap: theme.space['2'],
                  }
            }
          >
            {children.map((child, i) => (
              <MarkdownBlock
                key={i}
                token={child}
                theme={theme}
                reading={reading}
                compact={compact}
                surface={surface}
                streaming={streaming}
                isFirst={i === 0}
                hasNext={i < children.length - 1}
                tone="secondary"
                taskId={taskId}
                base={base}
                authToken={authToken}
                onPreviewImage={onPreviewImage}
                {...(onLongPressBlock ? { onLongPressBlock } : {})}
              />
            ))}
          </View>
        );
      }
      case 'list':
        return (
          <MarkdownList
            list={token as Tokens.List}
            theme={theme}
            reading={reading}
            compact={compact}
            surface={surface}
            taskId={taskId}
            base={base}
            authToken={authToken}
            onPreviewImage={onPreviewImage}
            {...(onLongPressBlock ? { onLongPressBlock } : {})}
            depth={0}
          />
        );
      case 'code':
        return (
          <MarkdownCodeBlock
            code={token as Tokens.Code}
            theme={theme}
            streaming={streaming}
            surface={surface}
          />
        );
      case 'table':
        return (
          <MarkdownTable
            table={token as Tokens.Table}
            theme={theme}
            bleedHorizontal={bleedHorizontal}
          />
        );
      case 'hr':
        return (
          <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: theme.color.line }} />
        );
      default:
        return 'text' in token && typeof token.text === 'string' ? (
          <Text
            selectable
            style={[readingProseStyle(theme, reading, 'regular', compact), { color: textColor }]}
          >
            {token.text}
          </Text>
        ) : null;
    }
  },
  (prev, next) =>
    prev.reading === next.reading &&
    prev.compact === next.compact &&
    prev.surface === next.surface &&
    prev.streaming === next.streaming &&
    prev.showInlineCaret === next.showInlineCaret &&
    prev.bleedHorizontal === next.bleedHorizontal &&
    prev.onLongPressBlock === next.onLongPressBlock &&
    prev.taskId === next.taskId &&
    prev.base === next.base &&
    prev.authToken === next.authToken &&
    prev.onPreviewImage === next.onPreviewImage &&
    isSameMarkdownBlockRender(
      {
        raw: prev.token.raw,
        mode: prev.theme.mode,
        fontSize: prev.theme.fontSize,
        isFirst: prev.isFirst,
        hasNext: prev.hasNext,
        tone: prev.tone ?? 'primary',
      },
      {
        raw: next.token.raw,
        mode: next.theme.mode,
        fontSize: next.theme.fontSize,
        isFirst: next.isFirst,
        hasNext: next.hasNext,
        tone: next.tone ?? 'primary',
      },
    ),
);

export function Markdown({
  children,
  streaming = false,
  showCaret = false,
  reading = false,
  compact = false,
  surface = 'default',
  onLongPressBlock,
  taskId: taskIdProp,
  onPreviewImage: onPreviewProp,
}: {
  children: string;
  streaming?: boolean;
  /** Render the pulsing streaming caret inline at the end of the active text block. */
  showCaret?: boolean;
  /** Conversation reading mode: 17px / 1.75 prose, 20px section headings, quiet blocks. */
  reading?: boolean;
  /** Secondary-size prose for compact disclosures (expanded goal / handoff card). */
  compact?: boolean;
  /** Use `'sunken'` inside a `surface.sunken` box so inline code uses `surface.card`. */
  surface?: 'default' | 'sunken';
  /** Long-press callback for quoting a paragraph in the conversation. */
  onLongPressBlock?: (text: string) => void;
  /** Optional task id to resolve workspace-relative raster image paths in Markdown. */
  taskId?: string | undefined;
  /** Optional full-size image preview callback when a Markdown image is tapped. */
  onPreviewImage?: ((source: MobileImageSource) => void) | undefined;
}) {
  const theme = useTheme();
  const { client, session } = useQuokka();
  const mediaCtx = useMobileMarkdownMedia();
  const taskId = taskIdProp ?? mediaCtx.taskId;
  const onPreviewImage = onPreviewProp ?? mediaCtx.onPreviewImage;
  const base = client?.base ?? '/api';
  const authToken = session?.token;
  const blocks = useMemo(
    () => lexMarkdown(children).filter((tok) => tok.type !== 'space' && tok.type !== 'html'),
    [children],
  );
  const lastBlock = blocks.at(-1);
  const lastSupportsInlineCaret =
    lastBlock !== undefined && (lastBlock.type === 'paragraph' || lastBlock.type === 'heading');
  return (
    <View
      style={{
        width: '100%',
        minWidth: 0,
        gap: compact ? theme.space['2'] : reading ? theme.space['4'] : theme.space['3'],
      }}
    >
      {blocks.map((token, idx) => {
        const isLast = idx === blocks.length - 1;
        return (
          <StreamingBlockFade key={`${idx}-${token.type}`} animate={streaming}>
            <MarkdownBlock
              token={token}
              theme={theme}
              reading={reading}
              compact={compact}
              surface={surface}
              streaming={streaming}
              showInlineCaret={streaming && showCaret && isLast && lastSupportsInlineCaret}
              isFirst={idx === 0}
              hasNext={!isLast}
              bleedHorizontal={reading && !compact ? theme.space['4'] : 0}
              taskId={taskId}
              base={base}
              authToken={authToken}
              onPreviewImage={onPreviewImage}
              {...(onLongPressBlock ? { onLongPressBlock } : {})}
            />
          </StreamingBlockFade>
        );
      })}
      {streaming && showCaret && !lastSupportsInlineCaret && <StreamingCaret />}
    </View>
  );
}

const styles = StyleSheet.create({
  listItem: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  orderedMarker: {
    fontVariant: ['tabular-nums'],
  },
  bulletWrap: {
    width: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bulletSolid: {
    width: 5,
    height: 5,
  },
  bulletRing: {
    width: 5,
    height: 5,
    borderWidth: 1.25,
  },
  codeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  copyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  foldBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  flex1: {
    flex: 1,
  },
  tableRow: {
    flexDirection: 'row',
  },
  imageFallback: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
  },
});
