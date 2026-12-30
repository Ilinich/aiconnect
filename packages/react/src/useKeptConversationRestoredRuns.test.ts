// A page the browser gives back from its back/forward cache (useKeptConversation.ts) beside what ended or outlived its
// answer: the browser cancelled the answer's request as the page went, as Safari and Firefox do, or the next page left
// a call waiting, whose task the tab may hold. Read from the modules' chat on the stand-ins of React
// (chatHook.testing.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatMessage, ProviderSession, ToolSource } from '@tensorpass/aiconnect';
import { conversationKey } from './savedConversation.ts';
import type { ChatTurn, HeldCheck } from './useAiChat.ts';
import { bookSession, cells, connect, runCleanups, useChatKeptUnder as chatOnCells } from './chatHook.testing.ts';

const SYSTEM = 'You answer about books.';
const KEY = conversationKey({ variant: 'panel', system: SYSTEM });

// The tab of the page: what its sessionStorage holds, and the events the browser gives the page.
interface Tab {
  values: Map<string, string>;
  // The visitor follows a link: the browser freezes the page with its memory.
  leave: () => void;
  // Back: the browser gives the page back.
  comeBack: () => void;
}

function openTab(t: { after: (cleanup: () => void) => void }): Tab {
  const values = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const page = new EventTarget();
  Object.assign(globalThis, { window: Object.assign(page, { sessionStorage }) });
  t.after(() => {
    runCleanups();
    Reflect.deleteProperty(globalThis, 'window');
  });
  const tell = (type: string, fields: object) => void page.dispatchEvent(Object.assign(new Event(type), fields));
  return {
    values,
    leave: () => tell('pagehide', { persisted: true }),
    comeBack: () => tell('pageshow', { persisted: true }),
  };
}

// Lets what the chat started arrive.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// The tools of the module, and whether its tab holds the task of a call.
interface Module {
  tools?: ToolSource;
  holds?: HeldCheck;
}

// Renders the hook again and runs the effects of that render.
function renderedChat({ tools, holds }: Module) {
  runCleanups();
  cells.cursor = 0;
  cells.effects = [];
  const { chat } = chatOnCells({ system: SYSTEM, tools }, KEY, holds);
  for (const effect of cells.effects) {
    const cleanup = effect();
    if (typeof cleanup === 'function') {
      cells.cleanups.push(cleanup as () => void);
    }
  }
  return chat;
}

// Renders the hook and lets what its effects started arrive, until the chat draws what it holds.
async function settledChat(module: Module = {}) {
  renderedChat(module);
  await settle();
  return renderedChat(module);
}

interface Kept {
  turns: { question: string; stopped?: boolean }[];
  exchanges: ChatMessage[][];
}

const keptOf = (tab: Tab) => JSON.parse(tab.values.get(KEY)!) as Kept;
const questionsOf = (turns: Pick<ChatTurn, 'question'>[]) => turns.map(({ question }) => question);

// The next page went on with the conversation the tab keeps: it asked `question`.
function nextPageAsks(tab: Tab, question: string): void {
  const kept = tab.values.has(KEY) ? keptOf(tab) : { turns: [], exchanges: [] };
  const own = { role: 'assistant', content: `Answer to ${question}` };
  tab.values.set(KEY, JSON.stringify({ format: 2, account: null, open: false,
    turns: [...kept.turns, { question, answer: own.content, tools: [] }],
    exchanges: [...kept.exchanges, [{ role: 'user', content: question }, own]] }));
}

// A page that asked `q1`, whose answer ended, and was left.
async function leftPage(tab: Tab, session: ProviderSession, module: Module = {}) {
  connect(session);
  await (await settledChat(module)).send('q1');
  await settledChat(module);
  tab.leave();
}

// A session whose answer the browser cancels as the page goes, as Safari and Firefox do before `pagehide`.
const cancelledSession = (): ProviderSession => ({
  providerId: 'aiwallet',
  model: 'm',
  chat: async () => { throw new DOMException('The operation was aborted.', 'AbortError'); },
});

test('a page given back whose answer the browser cancelled takes the newer conversation once, and no failure stays',
  async (t) => {
    const tab = openTab(t);
    await leftPage(tab, cancelledSession());
    assert.deepEqual(keptOf(tab).turns.map(({ question, stopped }) => [question, stopped]), [['q1', true]]);
    nextPageAsks(tab, 'q2');
    tab.comeBack();
    const chat = await settledChat();
    assert.deepEqual(chat.turns.map(({ question, stopped, failed }) => [question, stopped, failed]),
      [['q1', true, undefined], ['q2', undefined, undefined]]);
    assert.equal(chat.error, null);
    tab.leave();
    assert.deepEqual(questionsOf(keptOf(tab).turns), ['q1', 'q2']);
  });

test('a page given back whose answer the browser cancelled keeps the question as it goes again', async (t) => {
  const tab = openTab(t);
  await leftPage(tab, cancelledSession());
  tab.comeBack();
  assert.deepEqual((await settledChat()).turns.map(({ question, failed }) => [question, failed]), [['q1', true]]);
  tab.leave();
  assert.deepEqual(keptOf(tab).turns.map(({ question, stopped }) => [question, stopped]), [['q1', true]]);
});

for (const held of [true, false]) {
  test(`a page given back ${held ? 'waits for' : 'asks no model about'} the call the next page left waiting when the `
    + `tab ${held ? 'holds its' : 'holds no'} task`, async (t) => {
    const tab = openTab(t);
    const resumed: string[] = [];
    const tools: ToolSource = {
      listTools: async () => [{ name: 'report', description: 'Build the report', inputSchema: {} }],
      callTool: async () => assert.fail('the tool does not run again'),
      resume: async (_name, callId) => `Report ${resumed.push(callId)}`,
    };
    const module: Module = { tools, holds: () => held };
    const { session, requests } = bookSession('Piranesi.', 'Your report is ready.');
    await leftPage(tab, session, module);
    nextPageAsks(tab, 'q2');
    tab.values.set(KEY, tab.values.get(KEY)!.replace('"content":"Answer to q2"',
      '"content":"","toolCalls":[{"id":"r1","name":"report","arguments":{}}]'));
    tab.comeBack();
    await settledChat(module);
    await settle();
    assert.deepEqual(resumed, held ? ['r1'] : []);
    assert.equal(requests.length, held ? 2 : 1);
    assert.deepEqual(questionsOf((await settledChat(module)).turns), ['q1', 'q2']);
  });
}
