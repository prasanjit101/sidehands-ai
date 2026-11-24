import { createRoot } from 'react-dom/client';
import { App } from './App';
import { PanelClient } from './client';
import './styles.css';

// The panel is bound to the tab it was opened on (sidepanel.html?tabId=…), never the active tab (spec §6.4).
const params = new URLSearchParams(location.search);
const raw = params.get('tabId');
const tabId = Number(raw);
// Shown on one of the task's helper tabs (`&on=`, spec §3.7), not on the task tab itself.
const shownOn = Number(params.get('on')) || null;
const root = createRoot(document.getElementById('root')!);

// A file dropped where nothing takes it would navigate the panel away to that file; only the message box takes drops.
for (const type of ['dragover', 'drop'] as const) {
  addEventListener(type, (e) => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  });
}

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
  root.render(<App client={client} tabId={tabId} shownOn={shownOn} />);
}
