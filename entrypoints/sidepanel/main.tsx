import { createRoot } from 'react-dom/client';
import { App } from './App';
import { PanelClient } from './client';
import './styles.css';

// The panel is bound to the tab it was opened on (sidepanel.html?tabId=…), never the active tab (spec §6.4).
const raw = new URLSearchParams(location.search).get('tabId');
const tabId = Number(raw);
const root = createRoot(document.getElementById('root')!);

if (!raw || !Number.isSafeInteger(tabId) || tabId <= 0) {
  root.render(
    <div className="app">
      <p className="banner error">
        This sidebar isn’t linked to a tab. Open it with the extension’s toolbar button on the tab you want the agent to
        work in.
      </p>
    </div>,
  );
} else {
  const client = new PanelClient(tabId, (name) => {
    const port = browser.runtime.connect({ name });
    // Read lastError so a failed connect isn't logged as unchecked; the client reconnects with backoff.
    port.onDisconnect.addListener(() => void browser.runtime.lastError);
    return port;
  });
  client.start();
  root.render(<App client={client} tabId={tabId} />);
}
