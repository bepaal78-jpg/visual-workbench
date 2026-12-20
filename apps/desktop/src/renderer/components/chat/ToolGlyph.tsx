import { MessagesSquare, TerminalSquare } from 'lucide-react';

export function ToolGlyph({ id, size = 14 }: { id: string; size?: number }) {
  if (id === 't3') return <MessagesSquare size={size} className="shrink-0 text-muted" />;
  return <TerminalSquare size={size} className="shrink-0 text-muted" />;
}
