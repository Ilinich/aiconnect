// Whose conversation a page the browser gives back from its back/forward cache shows and forgets
// (useKeptConversation.ts), read from `useAiChat` on the stand-ins of React (chatHook.testing.ts). The pages after it
// may have changed the sign in or the visitor of the site, which the page hears of late, so the end of the one it knew
// takes nothing from the next one.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AiConnect, ConnectionState } from '@tensorpass/aiconnect';
import { conversationKey } from './savedConversation.ts';
import type { SavedConversation } from './savedConversation.ts';
import type { SiteVisitor } from './siteVisitor.ts';
import { bookSession, cells, connect, runCleanups, useAiChat as chatOnCells } from './chatHook.testing.ts';

const SYSTEM = 'You answer about books.';
const KEY = conversationKey({ variant: 'hook', system: SYSTEM });

// The tab of the page: the conversation it keeps, and the page left by a link and given back by Back.
function openTab(t: { after: (cleanup: () => void) => void }) {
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
  const tell = (type: string) => void page.dispatchEvent(Object.assign(new Event(type), { persisted: true }));
  return {
    kept: () => (values.has(KEY) ? JSON.parse(values.get(KEY)!) as SavedConversation : null),
    // A later page keeps the one question `question`, for `owner`.
    keeps: (question: string, owner: Partial<SavedConversation>) => void values.set(KEY, JSON.stringify({
      format: 2, account: null, open: false, conversationId: 'next', turns: [{ question, answer: 'Yes.', tools: [] }],
      exchanges: [[{ role: 'user', content: question }, { role: 'assistant', content: 'Yes.' }]], ...owner })),
    leave: () => tell('pagehide'),
    comeBack: () => tell('pageshow'),
  };
}

// The connected state, and what tells the page a next one, to each listener in the order it subscribed.
function connection() {
  const { client } = cells.context as { client: { state: ConnectionState } };
  const listeners = new Set<(state: ConnectionState) => void>();
  Object.assign(client, { settledState: async () => client.state, subscribe: ((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }) as AiConnect['subscribe'] });
  return { connected: client.state, tell: (state: ConnectionState) => {
    client.state = state;
    [...listeners].forEach((listener) => listener(state));
  } };
}

function renderedChat(visitor?: SiteVisitor) {
  runCleanups();
  cells.cursor = 0;
  cells.effects = [];
  const chat = chatOnCells({ system: SYSTEM, visitor });
  for (const effect of cells.effects) {
    const cleanup = effect();
    if (typeof cleanup === 'function') {
      cells.cleanups.push(cleanup as () => void);
    }
  }
  return chat;
}

// Renders the chat and lets what its effects started arrive.
async function settledChat(visitor?: SiteVisitor) {
  renderedChat(visitor);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return renderedChat(visitor);
}

const questionsOf = ({ turns }: { turns: { question: string }[] }) => turns.map(({ question }) => question);

for (const heard of ['before', 'after']) {
  test(`a page given back that hears of the next sign in ${heard} it looks at the record takes that conversation`,
    async (t) => {
      const tab = openTab(t);
      const { session, requests } = bookSession('Piranesi.', 'Circe.');
      connect(session, { account: 'openrouter', signInId: 'first' });
      const { connected, tell } = connection();
      const next = { ...connected, signInId: 'next' } as ConnectionState;
      await (await settledChat()).send('A question of the first visitor');
      await settledChat();
      tab.leave();
      tab.keeps('A question of the next visitor', { account: 'openrouter', signInId: 'next' });
      if (heard === 'before') {
        tell(next);
        tab.comeBack();
      } else {
        tab.comeBack();
        assert.deepEqual(questionsOf(await settledChat()), [], 'the first sign in reads nothing of the next one');
        tell(next);
      }
      const chat = await settledChat();
      assert.deepEqual(questionsOf(chat), ['A question of the next visitor']);
      await chat.send('And another?');
      assert.deepEqual(requests.at(-1)!.messages.filter(({ role }) => role === 'user').map(({ content }) => content),
        ['A question of the next visitor', 'And another?']);
      tab.leave();
      const { signInId, conversationId } = tab.kept()!;
      assert.deepEqual([signInId, conversationId], ['next', 'next'], 'it goes on under its own id');
    });
}

test('a page given back whose sign in ended with the record as it left it forgets the conversation', async (t) => {
  const tab = openTab(t);
  connect(bookSession('Piranesi.').session, { account: 'openrouter', signInId: 'first' });
  const { connected, tell } = connection();
  await (await settledChat()).send('A question of the first visitor');
  await settledChat();
  tab.leave();
  tab.comeBack();
  tell({ ...connected, signInId: 'next' } as ConnectionState);
  assert.deepEqual(questionsOf(await settledChat()), []);
  assert.equal(tab.kept(), null);
});

test('a page given back leaves the conversation of the next visitor of the site until the site tells who it is',
  async (t) => {
    const tab = openTab(t);
    connect(bookSession('Piranesi.').session);
    connection();
    await (await settledChat('first')).send('A question of the first visitor');
    await settledChat('first');
    tab.leave();
    tab.keeps('A question of the next visitor', { visitor: 'next' });
    tab.comeBack();
    assert.deepEqual(questionsOf(await settledChat('first')), []);
    assert.equal(tab.kept()?.visitor, 'next');
    assert.deepEqual(questionsOf(await settledChat('next')), ['A question of the next visitor']);
    assert.equal(tab.kept()?.visitor, 'next');
  });

test('a page given back forgets what the next page kept for the same visitor once that visitor signs out',
  async (t) => {
    const tab = openTab(t);
    connect(bookSession('Piranesi.').session);
    connection();
    await (await settledChat('first')).send('q1');
    await settledChat('first');
    tab.leave();
    tab.keeps('q2', { visitor: 'first' });
    tab.comeBack();
    assert.deepEqual(questionsOf(await settledChat('first')), ['q2']);
    assert.deepEqual(questionsOf(await settledChat(null)), []);
    assert.equal(tab.kept(), null);
  });

test('a question asked on a page given back while the site does not tell its visitor writes over no one\'s record',
  async (t) => {
    const tab = openTab(t);
    connect(bookSession('Piranesi.', 'Circe.').session);
    connection();
    await (await settledChat()).send('q1');
    await settledChat();
    tab.leave();
    tab.keeps('A question of the next visitor', { visitor: 'next' });
    tab.comeBack();
    await (await settledChat()).send('q2');
    await settledChat();
    tab.leave();
    assert.deepEqual(tab.kept()!.turns.map(({ question }) => question), ['A question of the next visitor']);
  });

// A page TensorPass's free answers answer, with no wallet and no account.
function freePage() {
  const { session, requests } = bookSession('Piranesi.', 'Circe.');
  connect(session);
  const { connected, tell } = connection();
  tell({ status: 'noWallet', free: { session, left: 2 } });
  return { connected, tell, requests };
}

test('a page given back takes what the free answers answered on the next page', async (t) => {
  const tab = openTab(t);
  freePage();
  await (await settledChat()).send('q1');
  await settledChat();
  tab.leave();
  tab.keeps('q2', { account: 'tensorpass', free: true });
  tab.comeBack();
  assert.deepEqual(questionsOf(await settledChat()), ['q2']);
  tab.leave();
  assert.deepEqual([tab.kept()!.free, questionsOf(tab.kept()!)], [true, ['q2']]);
});

test('a page the free answers answer as it is given back leaves the conversation of the account the next page signed '
  + 'in to, whatever the visitor asks there', async (t) => {
  const tab = openTab(t);
  const { connected, tell } = freePage();
  await (await settledChat()).send('q1');
  await settledChat();
  tab.leave();
  tab.keeps('q2', { account: 'openrouter', signInId: 'next' });
  const kept = tab.kept();
  tab.comeBack();
  const chat = await settledChat();
  assert.deepEqual(questionsOf(chat), []);
  await chat.send('q3');
  await settledChat();
  tab.leave();
  assert.deepEqual(tab.kept(), kept);
  tell({ ...connected, account: 'openrouter', signInId: 'next' } as ConnectionState);
  assert.deepEqual(questionsOf(await settledChat()), ['q2', 'q3']);
});

const ENDED: ConnectionState = { status: 'noWallet', free: { left: 0, ended: 'free_used' } };

for (const heard of ['before', 'after']) {
  test(`a page given back that hears ${heard} it looks at the record that the free answers ended shows the last one`,
    async (t) => {
      const tab = openTab(t);
      const { connected, tell } = freePage();
      await (await settledChat()).send('q1');
      await settledChat();
      tab.leave();
      tab.keeps('q2', { account: 'tensorpass', free: true });
      if (heard === 'before') {
        tell(ENDED);
        tab.comeBack();
      } else {
        tab.comeBack();
        tell(ENDED);
      }
      assert.deepEqual(questionsOf(await settledChat()), ['q2']);
      tab.leave();
      assert.deepEqual([tab.kept()!.free, questionsOf(tab.kept()!)], [true, ['q2']]);
      tab.comeBack();
      tell({ ...connected, account: 'tensorpass', signInId: 'next' } as ConnectionState);
      assert.deepEqual(questionsOf(await settledChat()), ['q2'], 'a sign in goes on with it');
    });
}

test('a page given back once the free answers ended leaves the conversation of the account the next page signed in to',
  async (t) => {
    const tab = openTab(t);
    const { connected, tell } = freePage();
    await (await settledChat()).send('q1');
    await settledChat();
    tell(ENDED);
    tab.leave();
    tab.keeps('q2', { account: 'openrouter', signInId: 'next' });
    const kept = tab.kept();
    tab.comeBack();
    assert.deepEqual(questionsOf(await settledChat()), []);
    tab.leave();
    assert.deepEqual(tab.kept(), kept);
    tab.comeBack();
    tell({ ...connected, account: 'openrouter', signInId: 'next' } as ConnectionState);
    assert.deepEqual(questionsOf(await settledChat()), ['q2']);
  });
