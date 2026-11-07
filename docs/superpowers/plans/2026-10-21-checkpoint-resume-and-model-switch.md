# Checkpoint Resume and Mid-Session Model Switching Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resume (and a follow-up on a lost conversation) restores the session's last idle fx checkpoint, and a session's model, including its provider, can be switched while no turn runs.

**Architecture:** Both features use one path. `setupRun()` gets a recovery summary whenever it starts a fresh conversation for an existing session. It now also loads the session's last idle checkpoint and passes it to `engine.createConversation({ checkpoint })`. If the checkpoint is missing, from another engine or version, or rejected by fx, the run falls back to today's fresh run plus the recovery summary, with a visible note. Switching the model is a new worker command, `switch_model`, allowed only when the session is not active. It waits for the settled turn's checkpoint, releases the idle conversation, and sets `s.modelId`. The next follow-up or Resume then restores the checkpoint into a conversation on the new model.

**Tech Stack:** TypeScript, WXT MV3 service worker, libfx 0.0.13 (WASM), IndexedDB, React 19 sidebar, Vitest, Playwright.

**Spec:** `spec.md` §7.2, §7.6, §11.2 (also §2.1, §5.2, §6.3, §8.1, §17, §18 "Checkpoint compatibility").

## Findings that shape the design (verified 2026-10-21 against the real fx-core.wasm)

- **Model switching through a checkpoint is supported.** fx documents restoring a checkpoint into a new agent with a different model (`fx.sh/docs/lib/models.md`). The checkpoint holds history and usage only. Model, key, instructions and tools are resupplied (`node_modules/libfx/README.md`).
- **Images for a text-only model are handled by fx itself.** A checkpoint keeps tool images. Restored into a model whose catalog entry lacks `vision` + `file-input` (e.g. `zai/glm-5.3`), the request contains no image data. fx replaces it with `[Tool images were retained but not sent: this model does not accept inline images …]`. **No stripping code is needed.** The new run's instructions and tools already follow `this.model(s.modelId).image`.
- **Crossing providers works at the request level.** A Gateway checkpoint restored into an OpenRouter route sent its whole history, including the screenshot, to `openrouter.ai` only. Earlier reasoning text and another provider's reasoning metadata (`providerMetadata.anthropic.signature`) were not sent. Whether every live provider accepts a history written by another model is unverified; the user checks this by hand (Review Focus 5).
- **A bad checkpoint makes `createFxAgent` reject:** `Error: Invalid or non-fresh libfx checkpoint`. That rejection is the fallback signal.
- **Checkpoints are bounded at 4 MiB.** fx refuses to write a larger one, and `checkpoint()` then rejects.

## Global Constraints

- Nothing outside `lib/engine/` imports `libfx` (spec §6.3).
- Checkpoint bytes are restored only when the stored `engineId` and `engineVersion` both equal the running engine's `id` and `version`. "They are never fed to a different engine" (spec §6.3).
- One running task across the extension. Switching is refused while `isActive(s.status)` (`running`, `needs_attention`, `stopping`) (spec §2.1).
- Each provider's key goes only to that provider (spec §13). A switch runs the same `preflight(modelId)` as a start: valid ID, a supported OpenRouter or Qwen model, and the new provider's key set or unlocked.
- Commands are validated and fenced by `generation` (spec §8.3, §13). A command from a lagging sidebar view is refused.
- The sidebar renders and sends commands. The worker owns the switch (spec §6.1).
- No new dependencies. Extension pages run without `unsafe-eval`.
- The user verifies real-browser and live-provider behaviour by hand. Don't automate those checks.
- Verification commands: `pnpm compile`, `pnpm test`, `pnpm test:e2e`.
- User-facing copy, exactly:
  - Fallback note: `The earlier conversation isn’t available, so the agent continues from a summary of the earlier work.`
  - Switch note: `Switched the model to <label>.` (`<label>` is `this.model(modelId).label`)
  - Refused while active: `Wait for the task to finish, or stop it, before switching models.`
  - Refused with no task: `Start a task first.`
  - `start()` with a model other than the session's: `This session uses another model. Switch the model first, or start a new session.`
  - Sidebar button: `Switch to this model`
  - Composer hint while the picked model differs: `Switch to the selected model, or pick this session’s model, to send.`

## Review Focus

1. **A switch arriving after a turn settles but before its checkpoint is saved.** The status is already `idle` while `run.idle` is still writing. The switch must wait for that write and restore that turn, not an older one (Task 3, test "a switch right after a turn settles waits for its checkpoint").
2. **A checkpoint that fails after a later turn.** Resume must not restore the older checkpoint, which lacks that turn. It falls back with the note (Task 2, test "a failed checkpoint is never replaced by an older one").
3. **A switch sent by a sidebar showing an older generation.** It is refused, and the model is unchanged (Task 3, fencing test).
4. **The picker shows another model while the composer sends a follow-up.** The worker would use the old model, and the sidebar would show the new one. The composer is blocked until the user switches (Task 4, J29 asserts the disabled Send and its hint).
5. **The new provider fails the first turn.** For example, a live provider rejects the restored history. The session must not lose its context: switching back and resuming restores the same checkpoint, because the failed run saved none (Task 3, test "after a failed run on the new model, switching back restores the same saved conversation").

---

### Task 1: Pin the libfx behaviour this design relies on

These tests characterise libfx 0.0.13 and pass on first run. If one fails, stop and report: a design assumption above is wrong.

**Files:**
- Test: `tests/unit/fx-engine.test.ts`: two tests in `describe('fxEngine with the libfx wasm core')`, one in `describe('fxEngine through a provider route')`

**Interfaces:**
- Consumes: `fxEngine.createConversation(config)` with `checkpoint`; the file's existing `gateway()`, `converse()`, `tool()`, `drain()`, `openRouter()`, `PNG_1PX`, `VISION_CATALOG` helpers.
- Produces: nothing new.

- [ ] **Step 1: Write the tests**

```ts
it('a conversation restored into a text-only model sends no image data, only fx’s omission notice', async () => {
  const catalog = [...VISION_CATALOG, { id: 'zai/glm-5.3', type: 'language', tags: ['tool-use'] }];
  const requests = gateway([callTool('c1', 'capture_page', {})], catalog);
  const capture = tool('capture_page', async () => ({ status: 'success', summary: 'Captured', images: [{ mimeType: 'image/png', data: PNG_1PX }] }));
  // first: claude-sonnet-5.5 runs the capture turn; checkpoint it
  // restored: converse([], { modelId: 'zai/glm-5.3', checkpoint: bytes }); run one turn
  const last = JSON.stringify(requests.at(-1));
  expect(last).not.toContain(PNG_1PX);
  expect(last).not.toContain('"type":"file"');
  expect(last).toContain('Tool images were retained but not sent');
});

it('fx rejects bytes that are not a checkpoint', async () => {
  gateway([]);
  await expect(converse([], { checkpoint: new Uint8Array([1, 2, 3]) })).rejects.toThrow(/checkpoint/i);
});

// in 'fxEngine through a provider route':
it('a Gateway conversation restored on OpenRouter sends its history there only, without another provider’s reasoning metadata', async () => {
  // Gateway turn: reasoning-start/delta 'THINK-MARKER'/reasoning-end with providerMetadata { anthropic: { signature: 'SIG-MARKER' } },
  // then the text 'HISTORY-MARKER'; checkpoint. Restore with the same route config as the test above it.
  expect(net.others).toEqual([]);
  const body = JSON.stringify(net.requests.at(-1)!.body);
  expect(body).toContain('HISTORY-MARKER');
  expect(body).not.toContain('SIG-MARKER');
});
```

- [ ] **Step 2: Run them**

Run: `pnpm exec vitest run tests/unit/fx-engine.test.ts`
Expected: PASS. (They can be skipped only where JSPI is missing; Node 25 has it.)

- [ ] **Step 3: Commit**

```bash
git add tests/unit/fx-engine.test.ts
git commit -m "Pin libfx checkpoint behaviour across models and providers"
```

---

### Task 2: Restore the last idle checkpoint on Resume and on follow-ups

**Files:**
- Modify: `lib/session/store.ts:176-187`: export `CheckpointRecord`, type `putCheckpoint` with it, add `getCheckpoint`
- Modify: `lib/session/controller.ts`:
  - `setupRun()` at about lines 974–1055
  - `checkpoint()` at about lines 1312–1325
  - a new constant next to `RESUME_INPUT`
- Test: `tests/unit/controller-attention.test.ts` (harness + new `describe('checkpoint restore (spec §7.6, §11.2)')`)
- Test: `tests/e2e/journeys.spec.ts`: new J30

**Interfaces:**
- Produces in `lib/session/store.ts`:
  - `export interface CheckpointRecord { id: string; sessionId: string; engineId: string; engineVersion: string; bytes: Uint8Array; createdAt: number }`
  - `store.getCheckpoint(id: string): Promise<CheckpointRecord | undefined>`
- Produces in `lib/session/controller.ts`:
  - `const CONVERSATION_FALLBACK = 'The earlier conversation isn’t available, so the agent continues from a summary of the earlier work.'`
  - `private async savedConversation(s: SessionRecord): Promise<Uint8Array | undefined>`: returns the bytes only when all of these hold:
    - `engine.capabilities.checkpoint`
    - `s.lastCheckpointId` is set
    - the record exists
    - `record.sessionId === s.sessionId`
    - `record.engineId === engine.id`
    - `record.engineVersion === engine.version`

    Otherwise it returns `undefined` and calls `diag('checkpoint.unusable', { reason })`, where `reason` is `'none' | 'missing' | 'engine'`.
- Test-harness additions to `h` (Task 3 uses them too):
  - `checkpointCount: number`
  - `checkpointFails: boolean`
  - `checkpointGate: Promise<void> | null`
  - `rejectCheckpoint: boolean`
  - `refuseModel: string | null`
  - `restored: (string | null)[]`

- [ ] **Step 1: Extend the harness's fake engine**

In the `vi.mock('../../lib/engine/fx')` factory:
- `createConversation` first throws `new Error('provider refused')` when `o.modelId === h.refuseModel`.
- It then pushes `o.checkpoint ? new TextDecoder().decode(o.checkpoint) : null` to `h.restored`.
- It throws `new Error('Invalid or non-fresh libfx checkpoint')` when `o.checkpoint && h.rejectCheckpoint`.
- The returned conversation gets `checkpoint: async () => { await h.checkpointGate; if (h.checkpointFails) throw new Error('libfx checkpoint is too large'); return new TextEncoder().encode(`cp${++h.checkpointCount}`); }`.
- Reset all six fields in `beforeEach`.
- The new describe imports `fxEngine` from the mocked module. Its `beforeEach` sets `fxEngine.capabilities.checkpoint = true`, and its `afterEach` sets it back to `false`, so the other suites keep today's behaviour.

- [ ] **Step 2: Write the failing tests**

```ts
describe('checkpoint restore (spec §7.6, §11.2)', () => {
  test('Resume after Stop restores the last idle checkpoint, with the recovery summary and a fresh observation', async () => {
    // start → h.end({ stopReason: 'end_turn' }) (settles idle: cp1) → message follow-up → stop → resume
    expect(h.restored.at(-1)).toBe('cp1');
    expect(h.instructions.at(-1)).toContain('# Resumed task');
    expect(h.inputs.at(-1)).toContain('<page_observation>');
    expect(p.activity().map((e) => e.text)).not.toContain(FALLBACK);
  });
  test('a follow-up after completion continues the restored conversation', async () => {
    // start → finish tool → end → completed (cp1) → start follow-up
    expect(h.restored.at(-1)).toBe('cp1');
    expect(h.instructions.at(-1)).toContain('# Earlier work in this session');
  });
  test('when fx rejects the checkpoint, Resume continues from the summary and says so', async () => {
    h.rejectCheckpoint = true; // before the resume
    expect(h.restored.slice(-2)).toEqual(['cp1', null]);
    expect(p.activity().map((e) => e.text)).toContain(FALLBACK);
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));
  });
  test('a checkpoint from another engine version is never restored', async () => {
    // after cp1: store.putCheckpoint({ ...(await store.getCheckpoint(id))!, engineVersion: 'other' })
    expect(h.restored.at(-1)).toBeNull();
    expect(p.activity().map((e) => e.text)).toContain(FALLBACK);
  });
  test('a failed checkpoint is never replaced by an older one', async () => {
    // turn 1 settles (cp1); h.checkpointFails = true; follow-up turn settles; follow-up; stop; resume
    expect(p.state()!.session!.lastCheckpointId).toBeNull();
    expect(h.restored.at(-1)).toBeNull();
  });
});
```

`FALLBACK` is the fallback note's exact text from Global Constraints.

- [ ] **Step 3: Run them to see them fail**

Run: `pnpm exec vitest run tests/unit/controller-attention.test.ts -t "checkpoint restore"`
Expected: FAIL. `h.restored` holds `null` where `'cp1'` is expected, and `lastCheckpointId` is still set after the failed checkpoint.

- [ ] **Step 4: Implement**

- `store.ts`:
  - Add `CheckpointRecord` and `getCheckpoint: (id) => get<CheckpointRecord>('checkpoints', id)`.
  - Type `putCheckpoint(c: CheckpointRecord)`.
- `setupRun()`:
  - When `recovery` is given, call `const saved = await this.savedConversation(s)` before the existing stale check that follows `getKey()`.
  - Build the `createConversation` config once.
  - Try `engine.createConversation({ ...config, checkpoint: saved })`.
  - If it throws and `saved` was set: call `diag('checkpoint.restore_failed', { error: errName(e) })`, return early if `this.stale(s, run)` (releasing the run first), then create the conversation again without `checkpoint`.
  - When `recovery && engine.capabilities.checkpoint` and nothing was restored, add a status note with `CONVERSATION_FALLBACK`.
  - The instructions keep the recovery summary either way (decided).
- `checkpoint()`: in the `catch`, set `s.lastCheckpointId = null` and `void this.save(s)`, keeping the `diag`.
- Update the file header comment (lines 5–8): Resume and a follow-up on a lost conversation restore the last idle checkpoint, falling back to a summary.

- [ ] **Step 5: Run the unit tests**

Run: `pnpm exec vitest run tests/unit/controller-attention.test.ts tests/unit/store.test.ts`
Expected: PASS, including every existing test.

- [ ] **Step 6: Add e2e J30 (real fx in the worker, real IndexedDB round trip)**

```ts
test('J30 Resume after Stop restores the earlier conversation and adds the recovery summary (A53)', async ({ ext }) => {
  // form.html; script: done('I noted HISTORY-MARKER.') → the turn settles (idle, checkpoint saved)
  // follow-up "Now fill the form"; script holds the next request open with gate(); Stop; then Resume
  // the resumed request (captured in a script step):
  expect(resumed.raw).toContain('HISTORY-MARKER');                       // restored history
  expect(JSON.stringify(resumed.body.prompt.filter((m) => m.role === 'system'))).toContain('<recovery_summary>');
  expect(userTexts(resumed).at(-1)).toMatch(/^Resume the task\./);
  await expect(activityLog(sb)).not.toContainText('earlier conversation isn’t available');
});
```

J11 is unchanged. Its first turn never settles, so no checkpoint exists and its "no replayed history" assertions still hold.

- [ ] **Step 7: Run e2e**

Run: `pnpm test:e2e -g "J30|J11"`
Expected: PASS.

- [ ] **Step 8: Verify and commit**

Run `pnpm compile && pnpm test`, then:

```bash
git add lib/session/store.ts lib/session/controller.ts tests/unit/controller-attention.test.ts tests/e2e/journeys.spec.ts
git commit -m "Restore the last idle checkpoint on Resume and follow-ups"
```

---

### Task 3: `switch_model` worker command

**Files:**
- Modify: `lib/shared/protocol.ts`: add the command to `PanelCommandBody`
- Modify: `lib/session/controller.ts`:
  - `buildCommand()` at about lines 104–180
  - `execute()` at about lines 541–660
  - `start()`'s fixed-model message at about line 695
  - a new `switchModel()`
- Test: `tests/unit/controller-attention.test.ts`: new `describe('switching models (spec §7.2)')`, with `fxEngine.capabilities.checkpoint = true` as in Task 2

**Interfaces:**
- Consumes: Task 2's restore path (a follow-up or Resume after the switch restores `s.lastCheckpointId`) and the harness fields.
- Produces:
  - `{ type: 'switch_model'; sessionId: string; generation: number; modelId: string }` in `PanelCommandBody`
  - `private async switchModel(s: SessionRecord, modelId: string): Promise<void>`

- [ ] **Step 1: Write the failing tests**

```ts
describe('switching models (spec §7.2)', () => {
  const sw = (p, modelId, generation = p.state()!.session!.generation) =>
    p.send({ type: 'switch_model', sessionId: p.state()!.session!.sessionId, generation, modelId });

  test("switching an idle session to another provider's model continues the conversation there", async () => {
    // start (MODEL) → h.end settle (cp1) → sw('qwen:qwen3.8-max') ok
    expect(p.state()!.session!.modelId).toBe('qwen:qwen3.8-max');
    expect(h.closed).toBe(1);                                    // the idle conversation was released
    expect(p.activity().map((e) => e.text)).toContain('Switched the model to Qwen3.8 Max.');
    // message follow-up:
    expect(h.configs.at(-1)).toEqual({ modelId: 'qwen:qwen3.8-max', providerLabel: 'Qwen Cloud Token Plan' });
    expect(h.restored.at(-1)).toBe('cp1');
  });
  test('switching to a text-only model tells the new run it cannot see images', async () => {
    // start (MODEL, image) → settle → sw('zai/glm-5.3') → follow-up
    expect(h.instructions[0]).toContain('capture_page: a screenshot');
    expect(h.instructions.at(-1)).toContain('Visual interpretation is unavailable');
  });
  test('a switch is refused while a turn runs or waits on the user; the live conversation is untouched', async () => {
    expect(await sw(p, 'anthropic/claude-haiku-5.5')).toMatchObject({ ok: false, error: 'Wait for the task to finish, or stop it, before switching models.' });
    expect(h.configs).toHaveLength(1);
    expect(p.state()!.session!.modelId).toBe(MODEL);
  });
  test('a switch is refused like a start for an unsupported model, and from a sidebar showing an older generation', async () => {
    expect(await sw(p, 'qwen:qwen3.7-max')).toMatchObject({ ok: false, error: 'Choose one of the listed Qwen models.' });
    expect(await sw(p, 'anthropic/claude-haiku-5.5', 0)).toMatchObject({ ok: false, error: 'The task changed; check its status.' });
    expect(await p.send({ type: 'switch_model', sessionId: 'x', generation: 1 })).toMatchObject({ ok: false, error: 'Invalid command.' });
    expect(p.state()!.session!.modelId).toBe(MODEL);
  });
  test('a switch right after a turn settles waits for its checkpoint', async () => {
    let release!: () => void;
    h.checkpointGate = new Promise((r) => (release = r));
    // h.end settle; await status idle; const pending = sw(p, 'anthropic/claude-haiku-5.5'); release();
    // await pending; follow-up
    expect(h.restored.at(-1)).toBe('cp1');
  });
  test('after a failed run on the new model, switching back restores the same saved conversation', async () => {
    // settle (cp1) → h.refuseModel = 'anthropic/claude-haiku-5.5' → sw(haiku) → follow-up → status 'failed'
    // → h.refuseModel = null → sw(MODEL) → resume
    expect(h.restored.at(-1)).toBe('cp1');
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm exec vitest run tests/unit/controller-attention.test.ts -t "switching models"`
Expected: FAIL with `Invalid command.` on every `switch_model`.

- [ ] **Step 3: Implement**

- `protocol.ts`: add the command, with the doc comment "Switch an idle session's model, and with it the provider (spec §7.2)".
- `buildCommand()`: `case 'switch_model'` requires `sessionId && isInt(m.generation) && isStr(m.modelId, ID_MAX)`.
- `execute()`: `case 'switch_model': return this.switchModel(this.fenced(this.own(tabId, cmd.sessionId), cmd.generation), cmd.modelId);`
- `switchModel(s, modelId)`, in this order:
  1. If `s.task === null`, throw `Start a task first.`.
  2. If `isActive(s.status)`, throw the "refused while active" text.
  3. If `modelId === s.modelId`, return.
  4. `await this.preflight(modelId)`.
  5. If a run exists, `await run.idle` (the settled turn's checkpoint, Review Focus 1).
  6. Check `isActive` again: a follow-up may have started during the awaits.
  7. Call `this.dropRun(s)`.
  8. Set `s.modelId = modelId`, then `prefs.set({ lastModelId: modelId }).catch(() => {})`.
  9. Add the note `Switched the model to ${this.model(modelId).label}.` with runId `s.currentRunId`.
  10. Call `this.changed(s)`.
- `start()`: replace the fixed-model error text with the Global Constraints copy.

- [ ] **Step 4: Run the tests**

Run: `pnpm exec vitest run tests/unit/controller-attention.test.ts tests/unit/controller-boundary.test.ts`
Expected: PASS.

- [ ] **Step 5: Verify and commit**

Run `pnpm compile && pnpm test`, then:

```bash
git add lib/shared/protocol.ts lib/session/controller.ts tests/unit/controller-attention.test.ts
git commit -m "Add switch_model: change an idle session's model and provider"
```

---

### Task 4: Sidebar: switch the model from the picker

**Files:**
- Modify: `entrypoints/sidepanel/App.tsx`:
  - `Sidebar` provider/model derivation at about lines 136–147
  - `ProviderPicker` at about lines 453–468
  - `ModelPicker` notice at about lines 536–553
  - `Composer` `blocked` at about lines 578–590
- Modify: `tests/e2e/gateway-stub.ts`: record the requested model
- Test: `tests/unit/sidepanel-ui.test.ts`
- Test: `tests/e2e/journeys.spec.ts`: new J29

**Interfaces:**
- Consumes: Task 3's `switch_model` command.
- Produces: `ModelRequest.model: string | null`, read from the request header `ai-language-model-id` in `gateway-stub.ts` (the Gateway header fx sends; verified in `fx-core.wasm`). It is `null` for OpenAI-shaped requests.

- [ ] **Step 1: Update the existing UI test for the intended change, and add one**

Rename and change `"a session's provider is its model's: the picker shows it, locked, …"` to `"a session's provider is its model's: the picker shows it, changeable while no task runs, …"`. Change `expect(html).toMatch(/<select id="provider" disabled="">/)` to `expect(html).toMatch(/<select id="provider">/)`. This is the approved behaviour change from spec §7.2, not a test being bent to pass. Add:

```ts
it('hides the provider picker while a task runs (no switch mid-turn)', () => {
  const html = renderApp(panelState({ session: session({ status: 'running' }) }));
  expect(html).not.toContain('id="provider"');
});
```

- [ ] **Step 2: Run to see the changed test fail**

Run: `pnpm exec vitest run tests/unit/sidepanel-ui.test.ts`
Expected: FAIL on `<select id="provider">`. The select is still `disabled`.

- [ ] **Step 3: Implement**

- `Sidebar`: `const provider = providerChoice ?? providerOf(preferred);`. The session's model is already in `preferred`. Drop the `sessionModel ?` branch. Pass no `locked` to `ProviderPicker`.
- `ProviderPicker`: remove the `locked` prop, its `disabled`, and its "Start a new session…" line.
- `ModelPicker` notice (when `locked !== null && value !== locked`):
  - Keep the "This session uses <locked>." line.
  - Add a `Switch to this model` button before `New session`. It sends `{ type: 'switch_model', sessionId, generation: session.generation, modelId: value }`. It is disabled while `busy || isActive(session.status) || !isValidModelId(value)`.
  - Drop the sentence "The model is fixed for a session; start a new one to use another model."
- `Composer` (it already has `state.session` as `s`): add a `blocked` case before the others for `!fresh && mode !== 'steer' && modelId !== s!.modelId`. Its hint is the Global Constraints composer text.

- [ ] **Step 4: Run the UI tests**

Run: `pnpm exec vitest run tests/unit/sidepanel-ui.test.ts`
Expected: PASS.

- [ ] **Step 5: Add e2e J29**

In `gateway-stub.ts`, record `model: headers.get('ai-language-model-id')` next to `bearer`, and add it to `ModelRequest`. Then:

```ts
test('J29 switching the model in the sidebar keeps the conversation: the follow-up goes to the new model with the earlier history (A52)', async ({ ext }) => {
  // form.html; startTask(…) with stub script done('I noted HISTORY-MARKER.') → status Idle/Waiting
  await sb.locator('#model').selectOption('anthropic/claude-haiku-5.5');
  await expect(sb.getByRole('button', { name: /^Send$/ })).toBeDisabled();     // Review Focus 4
  await expect(sb.getByText('Switch to the selected model, or pick this session’s model, to send.')).toBeVisible();
  await sb.getByRole('button', { name: 'Switch to this model' }).click();
  await expect(activityLog(sb)).toContainText('Switched the model to Claude Haiku 5.5.');
  // follow-up "What did you note?"; capture the request:
  expect(next.model).toBe('anthropic/claude-haiku-5.5');
  expect(next.raw).toContain('HISTORY-MARKER');
  expect((await sessionOf(ext, a.tabId)).modelId).toBe('anthropic/claude-haiku-5.5');
});
```

If fx needs a catalog entry for the second model, add `{ id: 'anthropic/claude-haiku-5.5', type: 'language', tags: ['tool-use', 'vision', 'file-input'] }` to the stub's catalog for this test.

- [ ] **Step 6: Run e2e**

Run: `pnpm test:e2e -g "J29|J27|J28"`
Expected: PASS. J27 and J28 cover the provider picker, which this task changed.

- [ ] **Step 7: Verify and commit**

Run `pnpm compile && pnpm test`, then:

```bash
git add entrypoints/sidepanel/App.tsx tests/unit/sidepanel-ui.test.ts tests/e2e/gateway-stub.ts tests/e2e/journeys.spec.ts
git commit -m "Sidebar: switch an idle session's model from the picker"
```

---

### Task 5: Spec and docs

**Files:**
- Modify: `spec.md`
  - §2 table, "Model choice" row: the model, and with it the provider, can be switched while no turn runs (§7.2).
  - §2.1: replace "Fix the model for the life of a session. Mid-session model switching is Phase 2." Replace the Resume bullet's "Restoring an fx checkpoint into a resumed run is Phase 2." with "Resume restores the last idle checkpoint when it can (§7.6)."
  - §5.1: add "Mid-session model switching while no turn runs, across providers."
  - §5.2: delete "Mid-session model switching." and "Restoring an fx checkpoint into a resumed run."
  - §7.2 (the paragraph at about line 398): this is now specified behaviour.
    - Switching is allowed only while the session is not active.
    - The settled turn's checkpoint is restored into a conversation on the new model.
    - The provider's key rules apply.
    - fx withholds images from text-only models with its own notice.
    - Missing, foreign-engine or rejected checkpoints fall back to a fresh conversation, a summary, and a visible note.
  - §7.6: replace "v1 does not depend on checkpoints … Phase 2 restoration" with the restore and fallback rule and the exact-match `engineId`/`engineVersion` rule. Add: a failed checkpoint clears `lastCheckpointId`, so a stale one is never restored.
  - §8.1 `lastCheckpointId`: drop "(restoration is Phase 2)".
  - §11.2 step 7: restore the last idle checkpoint if usable, with the summary and new observation; otherwise a fresh conversation.
  - §16: add the A52 and A53 rows below.
  - §17 Phase 2: mark "Mid-session model switching and checkpoint-based resume" done.
  - §18 "Checkpoint compatibility": resolved. Cite the findings section of this plan's date and libfx 0.0.13; live cross-provider acceptance is a manual check.
- Modify: `docs/implementation/acceptance-matrix.md`:
  - Rows A52 and A53 with their test evidence, status met.
  - Totals.
  - A manual check: "switch across providers mid-session against the live APIs, and Resume after a real interruption". The user runs it by hand.
- Modify:
  - `docs/implementation/controller-and-background.md`: the §7.6 row, recovery, and the `switch_model` command and its fencing
  - `docs/implementation/engine.md`: checkpoint findings (images, reasoning metadata, the rejection message)
  - `docs/implementation/persistence-and-credentials.md` and `docs/implementation/00-architecture.md`: `getCheckpoint`, `CheckpointRecord`
  - `docs/implementation/sidepanel-ui.md`: the picker's Switch and the composer block
- Modify: `README.md` lines 110 and 251, and `docs/usage.md` lines 75, 146 and 253. The model can be switched while no task runs; Resume restores the earlier conversation when it was saved.

A52 | Switch the model of an idle session, also to another provider | The next turn runs on the new model with the earlier conversation; a text-only model gets no images; nothing switches while a turn runs.
A53 | Resume after Stop, failure, or interruption with a saved conversation | The last idle checkpoint is restored with the recovery summary and a fresh observation; an unusable one falls back to the summary with a visible note.

- [ ] **Step 1: Make the edits above**
- [ ] **Step 2: Check that nothing still calls these Phase 2 or says the model is fixed**

Run: `grep -rn -i "restoring an fx checkpoint into a resumed run is phase 2\|model is fixed\|mid-session model switching is phase 2\|no checkpoint-based resume" spec.md README.md docs/`
Expected: no matches.

- [ ] **Step 3: Commit**

```bash
git add spec.md README.md docs/
git commit -m "Spec and docs: checkpoint resume and mid-session model switching"
```

## Known ceilings (document in Task 5; don't build)

- An extension update that changes the pinned libfx makes earlier checkpoints unusable (exact version match). Those sessions fall back to the summary. The upgrade path is to accept older versions, since fx restores them.
- Whether a live provider accepts a history written by another model is unverified. Review Focus 5 keeps switching back as the escape route.
- An interrupted turn's own messages are not in the restored history: only idle checkpoints exist (spec §7.6). The recovery summary covers that turn.
