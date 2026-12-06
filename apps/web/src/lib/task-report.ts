// Splits a worker's long Markdown report into its opening summary and its top-level sections, so
// the task page shows the conclusion in full and folds the rest by section (DESIGN 4: result
// clear, record folded). Headings inside fenced code blocks are ignored.

export interface ReportSection {
  title: string;
  /** The section's Markdown without its heading line. */
  body: string;
}

export interface SplitReport {
  /** Markdown before the first top-level heading, trimmed. */
  intro: string;
  sections: ReportSection[];
}

const HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;
/** A thematic break left at either end of a part once the report is split. */
const EDGE_RULE =
  /^(?:[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*(?:\n\s*|$))+|(?:\n\s*(?:-{3,}|\*{3,}|_{3,})[ \t]*)+$/g;

function tidy(part: string): string {
  return part.trim().replace(EDGE_RULE, '').trim();
}

/** Plain text of a heading: inline code, emphasis and links reduced to their words. */
function plainHeading(text: string): string {
  return text
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Finds the shallowest heading level used (# to ###) and splits at it. Returns no sections when
 * fewer than two headings sit at that level: one heading is not worth folding.
 */
export function splitReport(source: string): SplitReport {
  const lines = source.split('\n');
  const headings: { line: number; level: number; title: string }[] = [];
  let fence: string | undefined;
  lines.forEach((raw, idx) => {
    const line = raw.trimEnd();
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fence) fence = marker[0]!.repeat(marker.length);
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      return;
    }
    if (fence) return;
    const match = HEADING.exec(line);
    if (match) {
      const title = plainHeading(match[2]!);
      if (title) headings.push({ line: idx, level: match[1]!.length, title });
    }
  });

  if (headings.length === 0) return { intro: source.trim(), sections: [] };
  const top = Math.min(...headings.map((h) => h.level));
  const splits = headings.filter((h) => h.level === top);
  if (splits.length < 2) return { intro: source.trim(), sections: [] };

  const intro = tidy(lines.slice(0, splits[0]!.line).join('\n'));
  const sections = splits.map((h, i) => {
    const end = i + 1 < splits.length ? splits[i + 1]!.line : lines.length;
    return { title: h.title, body: tidy(lines.slice(h.line + 1, end).join('\n')) };
  });
  return { intro, sections };
}
