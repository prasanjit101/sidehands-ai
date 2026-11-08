// Assistant and result text is markdown, parsed to React elements and never to HTML (spec §13). Raw HTML
// in model output has no plugin to turn it into DOM here, so it stays text; links keep react-markdown's
// default URL sanitization and open in a new tab.

import { useMemo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { reveal } from './reveal';

// Module-level so the element identity inside useMemo is the only thing that changes with the text.
// An image is markdown, not raw HTML: left alone it would fetch any remote URL from the sidebar, outside
// the Gateway-only destination rule (spec §13). Its alt text is shown instead; nothing is fetched.
const COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
  img: ({ alt }) => (alt ? <span className="muted">[{alt}]</span> : null),
};

export function Markdown({ text }: { text: string }) {
  // Streamed text changes on every token: parse only when it does.
  const body = useMemo(
    () => (
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
        {reveal(text)}
      </ReactMarkdown>
    ),
    [text],
  );
  // ponytail: the whole message is re-parsed on each activity flush (≤4/s). Fine for normal replies; a 100k-char
  // assistant message would need the tail window rendered while streaming and the full text once the turn ends.
  return <div className="md">{body}</div>;
}
