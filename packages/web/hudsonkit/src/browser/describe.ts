// A grab as text for a chat: where the element is, what it says, and where
// its code lives, so an agent can find it without the screenshot.
import type { HudsonGrabKind, HudsonGrabPayload } from '../platform/bridgeProtocol';

export interface DescribeGrabOptions {
  /** Add the element's HTML (capped). Default true. */
  html?: boolean;
  /** Most characters of HTML to include. Default 1200. */
  htmlLimit?: number;
}

const fence = (text: string) => {
  const ticks = text.includes('```') ? '````' : '```';
  return `${ticks}html\n${text}\n${ticks}`;
};

export function describeGrab(kind: HudsonGrabKind, payload: HudsonGrabPayload, options: DescribeGrabOptions = {}): string {
  const { page, target } = payload;
  const lines: string[] = [];
  const where = page.title ? `${page.title} (${page.url})` : page.url;
  if (kind === 'page') {
    lines.push(`Page: ${where}`, `Viewport: ${page.viewport.width}×${page.viewport.height}`);
    return lines.join('\n');
  }
  const r = target.rect;
  lines.push(kind === 'region' ? `Area on ${where}` : `Element on ${where}`);
  lines.push(`- Selector: \`${target.selector}\``);
  if (target.path && target.path !== target.selector) lines.push(`- Path: \`${target.path}\``);
  const label = [target.role, target.accessibleName ? `"${target.accessibleName}"` : null].filter(Boolean).join(' ');
  if (label) lines.push(`- Role: ${label}`);
  if (target.textSnippet && target.textSnippet !== target.accessibleName) lines.push(`- Text: "${target.textSnippet}"`);
  if (target.components.length) lines.push(`- Component: ${target.components.join(' < ')}`);
  if (target.sourceFile) lines.push(`- Source: \`${target.sourceFile}\``);
  lines.push(`- Box: ${Math.round(r.width)}×${Math.round(r.height)} at ${Math.round(r.x)},${Math.round(r.y)} in a ${page.viewport.width}×${page.viewport.height} viewport`);
  if (payload.nearbyText.length) lines.push(`- Nearby: ${payload.nearbyText.slice(0, 3).map((t) => `"${t.slice(0, 80)}"`).join(', ')}`);
  if (options.html !== false && target.htmlSnippet) {
    const limit = options.htmlLimit ?? 1200;
    const html = target.htmlSnippet.length > limit ? `${target.htmlSnippet.slice(0, limit)}…` : target.htmlSnippet;
    lines.push('', fence(html));
  }
  return lines.join('\n');
}

export interface BrowserConsoleEntry {
  level: 'error' | 'warning' | 'info' | 'log';
  message: string;
  source?: string;
  line?: number;
  at: number;
}

/** Console entries formatted for an agent chat message. */
export function describeConsoleEntries(
  page: { url: string; title?: string },
  entries: readonly BrowserConsoleEntry[],
  limit = 20,
): string {
  const where = page.title ? `${page.title} (${page.url})` : page.url;
  const shown = entries.slice(-limit);
  const lines = [`Console output on ${where}`];
  for (const entry of shown) {
    const loc = entry.source ? ` (${entry.source}${entry.line ? `:${entry.line}` : ''})` : '';
    lines.push(`- [${entry.level}] ${entry.message.trim().slice(0, 400)}${loc}`);
  }
  return lines.join('\n');
}
