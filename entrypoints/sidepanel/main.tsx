import { createRoot } from 'react-dom/client';

// The panel is bound to the tab it was opened on; never the currently active tab (spec §6.4).
const tabId = Number(new URLSearchParams(location.search).get('tabId'));

function App() {
  return (
    <main>
      <h1>Agent</h1>
      <p>Assigned tab: {tabId}</p>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
