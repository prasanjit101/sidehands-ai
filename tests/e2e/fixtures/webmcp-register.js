// Registers fixture tools on whichever WebMCP producer API this Chrome exposes: document.modelContext
// (Chrome 15x, current draft) or navigator.modelContext (earlier drafts). Writes the outcome to
// <output id="webmcp-status"> so tests can tell "API absent" from "registration failed".
window.fixtureWebMcp = (() => {
  const mc = document.modelContext ?? navigator.modelContext;
  const status = document.getElementById('webmcp-status');
  const handles = new Map();
  async function register(tool) {
    const ctl = new AbortController();
    // Current draft: unregister by aborting the signal. Older builds returned {unregister()} or had unregisterTool(name).
    const ret = await mc.registerTool(tool, { signal: ctl.signal });
    handles.set(tool.name, () => {
      ctl.abort();
      try { ret?.unregister?.(); } catch {}
      try { mc.unregisterTool?.(tool.name); } catch {}
    });
  }
  function unregister(name) {
    handles.get(name)?.();
    handles.delete(name);
  }
  async function registerAll(tools) {
    if (typeof mc?.registerTool !== 'function') {
      status.textContent = 'unavailable';
      return;
    }
    try {
      for (const t of tools) await register(t);
      status.textContent = 'registered:' + tools.length;
    } catch (e) {
      status.textContent = 'error:' + e.message;
    }
  }
  return { register, unregister, registerAll };
})();
