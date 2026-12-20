import { ChatHost } from './chat/ChatHost';
import { KeepAliveSlot } from './KeepAlive';

const renderChat = () => <ChatHost />;

/**
 * Left half of the window: the chosen chat tool (embedded T3 UI or a terminal agent CLI) inside a
 * keep-alive host, so switching layouts never reloads it.
 */
export function ChatPanel(_props: { onCollapse?: () => void }) {
  return <KeepAliveSlot name="t3" fallback={renderChat} />;
}
