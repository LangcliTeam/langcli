import { describe, expect, spyOn, test } from 'bun:test';
import capitalize from 'lodash-es/capitalize.js';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import * as bootstrap from '../../src/bootstrap/state.js';
import type { LocalJSXCommandContext } from '../../src/commands.js';
import { Settings } from '../../src/components/Settings/Settings.js';
import * as status from '../../src/components/Settings/Status.js';
import { useSyncContextTokens } from '../../src/hooks/useSyncContextTokens.js';
import { createRoot, Text } from '../../src/ink.js';
import { DEFAULT_BINDINGS } from '../../src/keybindings/defaultBindings.js';
import { KeybindingProvider } from '../../src/keybindings/KeybindingContext.js';
import { parseBindings } from '../../src/keybindings/parser.js';
import { AppStoreContext, getDefaultAppState } from '../../src/state/AppState.js';
import { onChangeAppState } from '../../src/state/onChangeAppState.js';
import { createStore } from '../../src/state/store.js';
import type { Message } from '../../src/types/message.js';
import * as claudemd from '../../src/utils/claudemd.js';
import type { EffortLevel } from '../../src/utils/effort.js';
import { createAssistantMessage, createCompactBoundaryMessage, createUserMessage } from '../../src/utils/messages.js';
import * as extraUsage from '../../src/utils/extraUsage.js';
import * as modelCapabilities from '../../src/utils/model/modelCapabilities.js';
import * as modelOptions from '../../src/utils/model/modelOptions.js';
import { normalizeOrchestratorConfig } from '../../src/utils/orchestrator.js';
import * as settings from '../../src/utils/settings/settings.js';
import type { SettingsJson } from '../../src/utils/settings/types.js';

const auto = { model: 'langrouter/auto' };
const partial = {
  model: 'orchestrator',
  orchestrator: { planner: { model: 'claude-opus-5-5' } },
};
const complete = { model: 'orchestrator', orchestrator: normalizeOrchestratorConfig() };
const selected = {
  planner: { model: 'gpt-6.3-astra', effort: 'xhigh' },
  executor: { model: 'glm-5.3-flash', effort: 'high' },
} as const;

function Conversation({ messages }: { messages: Message[] }) {
  useSyncContextTokens(messages, false);
  return null;
}

// Send actual keystrokes through Ink and the parent Settings dialog. Calling
// Config's cancel handler directly would miss competing keybindings.
async function editModel(
  initial: SettingsJson,
  action:
    | 'cancel'
    | 'save'
    | 'visitStatus'
    | 'restrictBeforeSave'
    | 'largeContext'
    | 'singleCancel'
    | 'singleCancelTab'
    | 'singleSave'
    | 'singlePolicy'
    | { arrows: string; effortLevel: EffortLevel; cancel?: boolean; cancelOuter?: boolean },
) {
  const single = typeof action === 'string' && action.startsWith('single');
  let userSettings: SettingsJson = initial;
  const update = spyOn(settings, 'updateSettingsForSource').mockImplementation((source, values) => {
    if (source === 'userSettings') userSettings = { ...userSettings, ...values };
    return { error: null };
  });
  const spies = [
    update,
    spyOn(bootstrap, 'setMainLoopModelOverride').mockImplementation(() => {}),
    spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
      source === 'userSettings' ? userSettings : {},
    ),
    spyOn(settings, 'getSettingsWithSources').mockImplementation(() => ({
      effective: userSettings,
      sources: [{ source: 'userSettings', settings: userSettings }],
    })),
    spyOn(settings, 'getSettings_DEPRECATED').mockImplementation(() => userSettings),
    spyOn(settings, 'getInitialSettings').mockImplementation(() => userSettings),
    spyOn(status, 'buildDiagnostics').mockResolvedValue([]),
    spyOn(status, 'Status').mockImplementation(() => <Text>Test status</Text>),
    spyOn(claudemd, 'getMemoryFiles').mockReturnValue(Promise.resolve([])),
    spyOn(extraUsage, 'isBilledAsExtraUsage').mockReturnValue(false),
    spyOn(modelCapabilities, 'getModelCapability').mockReturnValue(undefined),
    spyOn(modelOptions, 'getModelOptions').mockReturnValue([
      modelOptions.getDefaultOptionForUser(),
      ...(single ? [{ value: selected.planner.model, label: 'GPT 6.3 Astra', description: 'GPT' }] : []),
    ]),
  ];
  const store = createStore(
    {
      ...getDefaultAppState(),
      mainLoopModel: initial.model,
      effortValue: initial.effortLevel,
      orchestratorConfig: normalizeOrchestratorConfig(initial.orchestrator),
    },
    onChangeAppState,
  );
  const before = store.getState();
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {},
    ref() {},
    unref() {},
  });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 38 });
  let frame = '';
  stdout.on('data', chunk => {
    frame += stripVTControlCharacters(chunk.toString()).replace(/\s/g, '');
  });
  const context = { options: { mcpClients: [] }, messages: [] } as unknown as LocalJSXCommandContext;
  let closed = false;
  const settingsDialog = (
    <KeybindingProvider
      bindings={parseBindings(DEFAULT_BINDINGS)}
      pendingChordRef={{ current: null }}
      pendingChord={null}
      setPendingChord={() => {}}
      activeContexts={new Set()}
      registerActiveContext={() => {}}
      unregisterActiveContext={() => {}}
      handlerRegistryRef={{ current: new Map() }}
    >
      <Settings
        defaultTab="Config"
        context={context}
        onClose={() => {
          closed = true;
        }}
      />
    </KeybindingProvider>
  );
  const dialog = (messages: Message[]) => (
    <AppStoreContext.Provider value={store}>
      <Conversation messages={messages} />
      {settingsDialog}
    </AppStoreContext.Provider>
  );
  const instance = await createRoot({
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    patchConsole: false,
  });
  instance.render(dialog([]));
  async function updateConversation(messages: Message[]) {
    const previous = store.getState().currentContextTokens;
    instance.render(dialog(messages));
    const deadline = Date.now() + 2000;
    while (store.getState().currentContextTokens === previous && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    return store.getState().currentContextTokens;
  }
  async function press(key: string, expected?: string) {
    if (key) {
      frame = '';
      stdin.write(key);
    }
    const deadline = Date.now() + 2000;
    while (!(expected ? frame.includes(expected) : closed) && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    if (expected) expect(frame).toContain(expected);
    else expect(closed).toBe(true);
    // Let React finish mounting the input handlers for the new frame.
    await Bun.sleep(20);
  }
  try {
    await press('', 'Typetofilter');
    await press('model', 'model');
    await press('\r', 'Entertosave');
    await press(' ', 'Selectmodel');
    if (single) {
      await press('\x1b[B', 'High');
      await press('\r', 'Model');
      expect(update).not.toHaveBeenCalled();
      expect(store.getState().mainLoopModel).toBe('orchestrator');
      expect(userSettings).toEqual(initial);
      if (action === 'singleCancelTab') {
        await press('\x1b[A', 'Typetofilter');
        await press('\x1b[A', 'switch');
        await press('\x1b[D', 'Teststatus');
      } else {
        await press(' ', 'Selectmodel');
        expect(frame).toContain('GPT');
        await press('\x1b', 'Model');
      }
      if (action === 'singlePolicy') {
        userSettings = { ...initial, availableModels: [] };
        store.setState(prev => ({ ...prev, settings: userSettings }));
        await press('\r', 'availableModels');
        expect(closed).toBe(false);
      }
      const save = action === 'singleSave';
      await press(save ? '\r' : '\x1b');
      if (save) {
        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith('userSettings', { model: selected.planner.model });
      } else {
        expect(update).not.toHaveBeenCalled();
      }
      expect(store.getState().mainLoopModel).toBe(save ? selected.planner.model : initial.model);
      expect(userSettings.model).toBe(store.getState().mainLoopModel);
      expect(userSettings.orchestrator).toEqual(initial.orchestrator);
      return;
    }
    if (typeof action === 'object') {
      expect(frame).toContain('Higheffort');
      const { arrows, effortLevel, cancel, cancelOuter } = action;
      if (arrows) await press(arrows, capitalize(effortLevel));
      expect(update).not.toHaveBeenCalled();
      await press(cancel ? '\x1b' : '\r', 'Model');
      expect(update).not.toHaveBeenCalled();
      expect(store.getState().effortValue).toBe(initial.effortLevel);
      if (cancelOuter) {
        await press(' ', capitalize(effortLevel) + 'effort');
        await press('\r', 'Model');
      }
      await press(cancelOuter ? '\x1b' : '\r');
      if (cancel || cancelOuter || !arrows) {
        expect(update).not.toHaveBeenCalled();
        expect(store.getState().effortValue).toBe(initial.effortLevel);
      } else {
        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith('userSettings', { effortLevel });
        expect(store.getState().effortValue).toBe(effortLevel);
      }
      return;
    }

    if (initial.model !== 'orchestrator') await press('\x1b[B', 'Tabtoconfigure');
    await press('\t', 'NextField');
    await press('\x1b[C', 'GPT6.3Astra');
    await press('\x1b[B', 'Executor');
    await press('\x1b[C', 'GLM5.3flash');
    await press('\r', 'Model');
    expect(closed).toBe(false);
    expect(update).not.toHaveBeenCalled();
    expect(store.getState().mainLoopModel).toBe(before.mainLoopModel);
    expect(store.getState().orchestratorConfig).toEqual(before.orchestratorConfig);

    if (action === 'visitStatus') {
      await press('\x1b[A', 'Typetofilter');
      await press('\x1b[A', 'switch');
      await press('\x1b[D', 'Teststatus');
      await press('\x1b[C', 'switch');
      await press('\x1b[B', 'Typetofilter');
      await press('model', 'model');
      await press('\r', 'Entertosave');
    }
    await press(' ', 'GPT6.3Astra');
    expect(frame).toContain('GLM5.3flash');
    await press('\x1b', 'Model');
    if (action === 'restrictBeforeSave') {
      userSettings = { ...initial, availableModels: [] };
      store.setState(prev => ({ ...prev, settings: userSettings }));
      await press('\r', 'availableModels');
      expect(closed).toBe(false);
      expect(update).not.toHaveBeenCalled();
    }
    if (action === 'largeContext') {
      const reply = createAssistantMessage({ content: 'Done' });
      reply.message.model = 'claude-opus-5-5';
      reply.message.usage.input_tokens = 190_000;
      expect(await updateConversation([reply])).toBe(190_000);
      await press('\r', '/compact');
      expect(closed).toBe(false);
      expect(update).not.toHaveBeenCalled();
      const compacted = await updateConversation([
        reply,
        createCompactBoundaryMessage('manual', 190_000),
        createUserMessage({ content: 'Short summary' }),
      ]);
      expect(compacted).toBeLessThan(1_000);
      expect(await updateConversation([])).toBeNull();
    }
    const save = action === 'save' || action === 'visitStatus' || action === 'largeContext';
    await press(save ? '\r' : '\x1b');
    if (save) {
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith('userSettings', {
        model: 'orchestrator',
        orchestrator: {
          planner: { model: selected.planner.model },
          executor: { model: selected.executor.model },
        },
      });
      expect(store.getState().mainLoopModel).toBe('orchestrator');
      expect(store.getState().orchestratorConfig).toEqual(selected);
    } else {
      expect(update).not.toHaveBeenCalled();
      expect(store.getState().mainLoopModel).toBe(before.mainLoopModel);
      expect(store.getState().orchestratorConfig).toEqual(before.orchestratorConfig);
    }
  } finally {
    stdout.isTTY = false;
    instance.unmount();
    stdin.destroy();
    stdout.destroy();
    for (const spy of spies) spy.mockRestore();
  }
}

test('/config Escape leaves an absent pair and the original model alone', () => editModel(auto, 'cancel'));
test('/config Escape does not fill missing keys in a partial pair', () => editModel(partial, 'cancel'));
test('/config Escape preserves a previously configured pair', () => editModel(complete, 'cancel'));
test('/config Escape discards a switch back to a single model', () => editModel(complete, 'singleCancel'));
test('/config Escape from another tab discards the single-model draft', () => editModel(partial, 'singleCancelTab'));
test('/config Enter saves a single model once at the outer confirmation', () => editModel(complete, 'singleSave'));
test('/config rechecks a single model against the latest policy on save', () => editModel(complete, 'singlePolicy'));
test('/config Enter commits both roles and the model together', () => editModel(auto, 'save'));
test('/config keeps the draft when visiting the Status tab before saving', () => editModel(auto, 'visitStatus'));
test('/config revalidates the draft on save after a policy change', () => editModel(auto, 'restrictBeforeSave'));
test('/config checks live usage and preserves the draft through compaction and clear', () =>
  editModel(auto, 'largeContext'));

describe('/config single model with a legacy effort', () => {
  const deepseek = { model: 'deepseek-flash', effortLevel: 'medium' } as const;
  const kimi = { model: 'kimi-k3.1-pro', effortLevel: 'xhigh' } as const;
  const left = '\x1b[D';
  const right = '\x1b[C';

  test('left from high selects low', () => editModel(deepseek, { arrows: left, effortLevel: 'low' }));
  test('right from high selects max', () => editModel(deepseek, { arrows: right, effortLevel: 'max' }));
  test('right skips unsupported xhigh on Kimi', () => editModel(kimi, { arrows: right, effortLevel: 'max' }));
  test('two rapid right arrows wrap to low', () => editModel(deepseek, { arrows: right + right, effortLevel: 'low' }));
  test('confirming without arrows preserves the saved effort', () =>
    editModel(deepseek, { arrows: '', effortLevel: 'high' }));
  test('Escape after an adjustment preserves the saved effort', () =>
    editModel(deepseek, { arrows: left, effortLevel: 'low', cancel: true }));
  test('reopening then cancelling at the outer dialog discards the pending effort', () =>
    editModel(deepseek, { arrows: left, effortLevel: 'low', cancelOuter: true }));
});
