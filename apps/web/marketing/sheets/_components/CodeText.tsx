/** Just enough highlighting for short, hand-written snippets. */
const TOKEN = /('[^'\n]*')|(\/\/[^\n]*)|\b(import|export|default|function|return|const|from|type)\b|(\b[A-Z]\w+)/g;

export function CodeText({ code }: { code: string }) {
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const m of code.matchAll(TOKEN)) {
    const at = m.index;
    if (at > last) out.push(code.slice(last, at));
    const kind = m[1] ? 's' : m[2] ? 'c' : m[3] ? 'k' : 't';
    out.push(<span key={at} data-t={kind}>{m[0]}</span>);
    last = at + m[0].length;
  }
  out.push(code.slice(last));
  return <>{out}</>;
}
