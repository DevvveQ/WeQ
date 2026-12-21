import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Code2, Send } from 'lucide-react';
import { DebugPacketSender } from '../../src/renderer/src/components/settings/DebugPacketSender';
import {
  ReverseTool,
  type ReverseToolExternalInput,
} from '../../src/renderer/src/components/ReverseTool';
import { Card } from '../../src/renderer/src/components/settings/controls';
import '../../src/renderer/src/styles/index.css';
import '../../src/renderer/src/styles/settings-controls.css';

function Harness() {
  const [reverseSeed, setReverseSeed] = useState<ReverseToolExternalInput | null>(null);
  return (
    <div
      className="weq-settings-dialog"
      style={{ height: 'auto', minHeight: '100vh', overflow: 'visible' }}
    >
      <aside className="weq-settings-nav" aria-hidden style={{ padding: 16 }}>
        <div className="weq-settings-nav-title">设置</div>
        <div className="weq-settings-nav-item is-active" style={{ marginTop: 12 }}>
          <span className="weq-settings-nav-label">高级工具</span>
        </div>
      </aside>
      <div className="weq-settings-pages" style={{ padding: 24, overflow: 'visible' }}>
        <div className="weq-set" style={{ maxWidth: 820 }}>
          <Card
            title="协议发包调试（开发版）"
            icon={<Send size={15} strokeWidth={1.8} />}
            settingId="debug-packet"
          >
            <DebugPacketSender
              onSendToReverse={(hex) =>
                setReverseSeed({ id: Date.now() + Math.random(), text: hex, encoding: 'hex' })
              }
            />
          </Card>
          <Card
            title="Protobuf / JCE 逆向"
            icon={<Code2 size={15} strokeWidth={1.8} />}
            settingId="reverse-tool"
          >
            <ReverseTool externalInput={reverseSeed} />
          </Card>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Harness />);
