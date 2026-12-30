// What `useAiChat` does with the conversation every chat keeps for the rest of the tab's visit
// (savedConversation.ts): the key, read once as the chat starts; taking back what an earlier page kept once an AI
// answers the page; keeping the conversation each time an answer ends, at once each time a running answer writes into
// it (runRecord.ts), and as the page goes; and forgetting it when the page loses the AI it had. An answer that runs as
// the page goes, or as the chat leaves it, is kept as stopped with the calls and results it saved, so the next page's
// model reads what the tools did.
//
// A page forgets the conversation only once it was connected during this visit and then lost the connection, as when
// the visitor signs out of a web account or disconnects the site in the wallet. A page that has not connected yet keeps
// it, whatever it answers until then: a locked wallet answers `disconnected` until the visitor unlocks it, and an
// Android phone answers `noWallet` until the TensorPass app answers the page. New chat forgets it too.
//
// A web account's conversation is kept with its sign in, and a page another sign in answers forgets it in place of
// taking it back, whatever account it is (savedConversation.ts). A chat that still shows the turns of a sign in that
// ended keeps them for no one, since written with the next sign in they would reach that sign in's next page. Such a
// chat starts again as it sees the end of the sign in (`useSignInEnd`, useAiChat.ts), and this rule holds until then.
// The wallet that starts answering beside the account goes on with the conversation without the chat starting again,
// so the chat keeps it for the wallet at once: once the visitor signs out of the account, the wallet answers alone and
// the tab keeps the conversation for it.
//
// TensorPass's free answers, which `answeringState` names as the TensorPass account, keep their own conversation,
// marked `free`. A page they answer takes back only theirs and leaves another account's for that account to take back
// once it connects, as on the Android phone above. Once a wallet or an account connected the page during this visit,
// they keep nothing until New chat, since the turns on the page are that account's. Their end forgets nothing, so a
// sign in on that page goes on with the conversation.
//
// A conversation kept for a visitor signed in to the site's own accounts goes back to that visitor alone
// (siteVisitor.ts). While the site does not tell who is signed in, the page leaves the record as it is, shows none of
// it and keeps nothing over it, and takes it back or forgets it once the site tells. The chat starts again as its
// visitor leaves (`useConversationEnd`, useAiChat.ts), which forgets the record.
//
// A page the browser gives back from its back/forward cache, as Back and Forward do, comes back with the memory it was
// left with, while the pages after it may have gone on with the conversation or forgotten it. The tab's record is the
// one that counts: once it changed since the page read or wrote it last, the chat starts again from the record, as a
// page that loads does, and writes nothing of its own over it. It looks as the page comes back, at a `storage` event,
// since Chrome gives the page back before the page it replaces keeps its running answer, and before each write. A
// question the visitor asked since the page came back stays after what the record holds, and its answer goes on.
//
// A chat whose tool source can resume a call (`ToolSource.resume`) takes the calls of the last answer back waiting for
// their result, for the chat to ask the source for them (chatRun.ts); any other chat gives them the interrupted result.
// The source finds the task of a call under the id of the conversation (`conversationId`), which the chat draws as the
// conversation starts, keeps with it and takes back with it. New chat draws another one, and forgetting the
// conversation drops the tasks the tab kept under its id.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { answeringState, createChatGuard, forgetConversationTasks } from '@tensorpass/aiconnect';
import type {
  AiConnect, ChatGuard, ChatMessage, ConnectionState, ForeignAddresses, GuardPolicy,
} from '@tensorpass/aiconnect';
import {
  belongsTo, claimConversation, conversationKey, conversationMark, forgetSaved, goesOnFrom, keptConversation,
  newConversationId, readConversation, webSignInOf, writeConversation,
} from './savedConversation.ts';
import type { Answerer, ChatVariant, SavedConversation } from './savedConversation.ts';
import { PAGE_LEFT } from './chatRun.ts';
import type { RunningAnswer } from './chatRun.ts';
import { visitorClaim } from './siteVisitor.ts';
import type { SiteVisitor } from './siteVisitor.ts';
import type { ChatTurn } from './useAiChat.ts';

// The states of a page that lost the AI it had: no wallet and no web account, or a wallet that does not connect the
// site. They forget the conversation only after the page was connected.
const LOST = new Set<ConnectionState['status']>(['noWallet', 'disconnected']);

// TensorPass's free answers, as they answer a page or once they ended on it.
const FREE_ANSWERS: Answerer = { account: 'tensorpass', signInId: null, free: true };

// Who the page's conversation belongs to, or null when nothing answers the page. Free answers that ended still hold
// theirs: the last one ends them with its first bytes, before the page can keep it, and a page loaded after it shows
// the conversation above the invitation to sign in.
function answererOf(state: ConnectionState): Answerer | null {
  if (state.status === 'noWallet' && state.free?.ended) {
    return FREE_ANSWERS;
  }
  const answering = answeringState(state);
  return answering && {
    account: answering.account ?? null, signInId: answering.signInId ?? null, free: state.status !== 'connected',
  };
}

// What keeping a conversation reads from the hook and writes back into it.
export interface KeptChat {
  // The key the conversation is kept under, or null for a chat that keeps none, as the search bar.
  key: string | null;
  client: AiConnect;
  system: string;
  guards?: GuardPolicy;
  foreignAddresses?: ForeignAddresses;
  // The visitor signed in to the site's own accounts.
  visitor: SiteVisitor;
  transcript: RefObject<ChatMessage[]>;
  // Where the messages of each turn begin in the transcript, turn by turn.
  turnStarts: RefObject<number[]>;
  // Whether the chat's tool source can resume a call that started without a result.
  resumes: boolean;
  activeGuard: RefObject<ChatGuard | null>;
  setGuard: Dispatch<SetStateAction<ChatGuard | null>>;
  setTurns: Dispatch<SetStateAction<ChatTurn[]>>;
  running: KeptRun;
  // Empties the chat and stops the answer it runs, as `reset` does, and leaves the record.
  restart: (reason: Error) => void;
}

// What the chat shows and runs: its turns as rendered and as written last, whether an answer runs, and the answer
// itself, with whether the last one failed with an error a browser's cancellation as the page goes gives
// (chatRun.ts).
interface KeptRun {
  turns: ChatTurn[];
  busy: boolean;
  latestTurns: RefObject<ChatTurn[]>;
  answer: RefObject<RunningAnswer | null>;
  cancelledFailure: RefObject<boolean>;
}

// What answered the page during this visit, once it took back what it may: `free` for the free answers alone,
// `linked` once a wallet or an account connected it, which New chat turns to `free` on a page none connects any more.
type Answered = 'none' | 'free' | 'linked';

// What a page the visitor left once knows of the record: its mark as the page read or wrote it last
// (`conversationMark`), how many of the chat's turns it held then, how many the chat had as the page came back, and the
// visitor the site gave as the page went.
interface LeftPage {
  mark: string | null;
  held: number;
  given: number;
  visitor: SiteVisitor;
}

// What the page knows of its conversation: what answered it, whether this chat holds the conversation's key on the
// page, the conversation's id, null until the chat draws or takes back one, the sign in it was kept for last, undefined
// before the chat kept any, and the record, from the first time the visitor left the page on.
interface KeptProgress {
  answeredRef: RefObject<Answered>;
  ownsRef: RefObject<boolean>;
  conversationRef: RefObject<string | null>;
  keptForRef: RefObject<string | null | undefined>;
  leftRef: RefObject<LeftPage | null>;
}

// The key the chat keeps its conversation under, read once as the chat starts, as its instructions are: a chat whose
// key changed would write one conversation under another's key. A null variant keeps none.
export function useConversationKey(variant: ChatVariant | null, system: string): string | null {
  const [key] = useState(() => (variant ? conversationKey({ variant, system }) : null));
  return key;
}

// Where each of `exchanges` begins in a transcript that holds them after its instructions.
function startsOf(exchanges: ChatMessage[][]): number[] {
  let start = 1;
  return exchanges.map((exchange) => {
    const begins = start;
    start += exchange.length;
    return begins;
  });
}

// Puts a kept conversation back, before any question this page already sent, under this page's instructions, each
// turn with its exchange, and goes on under its id. Its guard reads what the visitor wrote and what the tools
// returned, so the answers taken back draw their links.
function putBack(saved: SavedConversation, kept: KeptChat, conversationRef: RefObject<string | null>): void {
  conversationRef.current = saved.conversationId ?? conversationRef.current;
  const messages = saved.exchanges.flat();
  kept.transcript.current = [
    { role: 'system', content: kept.system }, ...messages, ...kept.transcript.current.slice(1),
  ];
  kept.turnStarts.current = [
    ...startsOf(saved.exchanges), ...kept.turnStarts.current.map((start) => start + messages.length),
  ];
  const guard = kept.activeGuard.current ?? createChatGuard(kept.guards, { foreignAddresses: kept.foreignAddresses });
  guard.remember(kept.transcript.current);
  kept.activeGuard.current = guard;
  kept.setGuard(guard);
  kept.setTurns((current) => [...saved.turns, ...current]);
}

// Keeps the conversation with the account that answers it and that account's sign in, from the turns as written last.
// A running answer's turn is kept as a stop would leave it. A page no AI answers keeps nothing, so a conversation
// forgotten as the visitor disconnected is not written back as the page goes. Neither do the free answers once an
// account connected the page: the turns it shows are that account's. Returns who it kept the conversation for, or null
// when it kept nothing.
interface SaveCall {
  answered: Answered;
  conversationId: string;
  // Whether the page is going: the answer it was streaming, and the one whose request the browser cancelled as it
  // unloaded, are kept as stopped, so the page that shows the chat next keeps the question. A failure the page leaving
  // does not explain is not one of them (`cancelledFailure`), and its turn stays out as on a page that stays.
  left?: boolean;
}

function save(key: string, kept: KeptChat, { answered, conversationId, left = false }: SaveCall): Answerer | null {
  const answering = answererOf(kept.client.state);
  if (!answering || (answering.free && answered === 'linked')) {
    return null;
  }
  const open = readConversation(key)?.open ?? false;
  const turns = kept.running.latestTurns.current;
  const asKept = kept.running.answer.current?.asKept;
  const shown = asKept && turns.length > 0 ? turns.with(-1, asKept(turns.at(-1)!)) : turns;
  const conversation = keptConversation({ turns: shown, busy: asKept !== undefined, transcript: kept.transcript.current,
    starts: kept.turnStarts.current }, { left, cancelled: kept.running.cancelledFailure.current });
  const { account, signInId, free } = answering;
  writeConversation(key,
    { ...conversation, open, account, ...(signInId && { signInId }), ...(free && { free }), conversationId,
      ...(kept.visitor && { visitor: kept.visitor }) });
  return answering;
}

// Whether the conversation on the page, last kept for the web sign in `keptFor`, belongs to a sign in the page lost:
// `state` shows no web account signed in, or another sign in. A state that does not tell the sign in, as while the
// wallet answers beside the account, leaves the conversation to the source that answers.
function signInLeft(keptFor: string | null | undefined, state: ConnectionState): boolean {
  const current = webSignInOf(state);
  return typeof keptFor === 'string' && current !== undefined && current !== keptFor;
}

// Whether the chat shows turns kept for a sign in the page lost, which it keeps no more.
function leftBehind(kept: KeptChat, keptFor: string | null | undefined): boolean {
  return kept.running.latestTurns.current.length > 0 && signInLeft(keptFor, kept.client.state);
}

// Takes back what an earlier page kept under `key`, when the account that answers this page may go on with it. A
// conversation of another account, or of another sign in, is forgotten, since its questions and its tools' results
// belong to that sign in, and so is one of another visitor of the site. The free answers leave another account's
// instead, for its account to take back once it connects, and get null, as does a page whose site does not tell yet
// who is signed in. The calls of its last answer wait for the tool source only on a page that asked nothing yet. A
// question the page already sent comes after them, and resuming them would stop its answer and write into its turn, so
// they get the interrupted result within their own exchange.
function takeBack(key: string, answering: Answerer, kept: KeptChat, conversationRef: RefObject<string | null>):
  boolean | null {
  const asked = kept.turnStarts.current.length > 0;
  // Once the free answers ended, no model reads the result of a waiting call, so the call reads as interrupted.
  const resumes = kept.resumes && !asked && answeringState(kept.client.state) !== null;
  const saved = readConversation(key, undefined, resumes);
  if (!saved) {
    return false;
  }
  const claim = visitorClaim(saved.visitor, kept.visitor);
  const answered = belongsTo(saved, answering);
  if (claim === 'wait' || (claim === 'take' && !answered && answering.free)) {
    return null;
  }
  if (claim === 'forget' || !answered) {
    forgetSaved(key);
    return false;
  }
  putBack(saved, kept, conversationRef);
  return true;
}

// Notes the record as the page just read or wrote it, with the first `held` turns of the chat, once the visitor left
// the page a first time.
function noteRecord(key: string, leftRef: KeptProgress['leftRef'], held: number, given = leftRef.current?.given): void {
  if (leftRef.current) {
    const { visitor } = leftRef.current;
    leftRef.current = { mark: conversationMark(key), held, given: Math.min(given ?? 0, held), visitor };
  }
}

// Takes the turns another page's record replaces out of the chat: every turn the page that wrote it knew of, so only
// a question asked here that it did not read stays, with its answer running. With none, the chat starts again.
function makeWay(key: string, { mark, held, given }: LeftPage, kept: KeptChat): void {
  const { turnStarts, transcript, setTurns, running } = kept;
  const replaced = goesOnFrom(mark, key) ? held : given;
  if (running.latestTurns.current.length <= replaced) {
    kept.restart(PAGE_LEFT);
    return;
  }
  const start = turnStarts.current[replaced];
  transcript.current = [transcript.current[0], ...transcript.current.slice(start)];
  turnStarts.current = turnStarts.current.slice(replaced).map((begins) => begins - start + 1);
  setTurns((current) => current.slice(replaced));
}

// Whether a page given back leaves the record for whoever a later page kept it for: it may not have heard yet of the
// account that page signed in to, nor its site have told it of another visitor.
function leavesRecord(key: string, answering: Answerer, left: LeftPage | null, visitor: SiteVisitor): boolean {
  const saved = left && readConversation(key);
  return Boolean(saved) && (!belongsTo(saved!, answering)
    || (visitor === left!.visitor && visitorClaim(saved!.visitor, visitor) === 'forget'));
}

// Whether the visitor asked a question on a page given back beside no conversation, or beside one it may not go on
// with: the account that answers the page keeps its own from then on. A conversation of that account is still to be
// taken back. The free answers write over no account's conversation, and nothing does while the site does not tell who
// is signed in.
function wentOn(key: string, { client: { state }, running, visitor }: KeptChat): boolean {
  const answering = answererOf(state);
  if (!answering || answering.free || running.latestTurns.current.length === 0) {
    return false;
  }
  const saved = readConversation(key);
  const claim = visitorClaim(saved?.visitor, visitor);
  return claim !== 'wait' && (!saved?.turns.length || claim === 'forget' || !belongsTo(saved, answering));
}

// Takes back what an earlier page kept the first time the page connects, and forgets it when a page that was connected
// loses its AI (`LOST`). A wallet that is locked or failed, a page that has not connected yet, and the end of the free
// answers keep it. Returns `follow`, which does so for each state, `takenBack`, the number of times the page took a
// conversation back, and `takeNewer`, which takes a record another page changed since this one was left. A page given
// back leaves the record of someone else (`leavesRecord`), for its next state or a question asked on it to settle.
function useFollowedState(key: string | null, latest: RefObject<KeptChat>, progress: KeptProgress) {
  const { answeredRef, ownsRef, conversationRef, keptForRef, leftRef } = progress;
  const [restored, setRestored] = useState(false);
  const [takenBack, setTakenBack] = useState(0);
  const follow = useCallback((state: ConnectionState) => {
    if (!key || !ownsRef.current) {
      return;
    }
    const answering = answererOf(state);
    const { latestTurns } = latest.current.running;
    if (answering && answeredRef.current === 'none') {
      const own = latestTurns.current.length;
      const taken = leavesRecord(key, answering, leftRef.current, latest.current.visitor) ? null
        : takeBack(key, answering, latest.current, conversationRef);
      if (taken === null) {
        return;
      }
      answeredRef.current = answering.free ? 'free' : 'linked';
      setRestored(taken);
      setTakenBack((count) => count + (taken ? 1 : 0));
      const read = latestTurns.current.length - own;
      noteRecord(key, leftRef, read, read);
    } else if (state.status === 'connected') {
      answeredRef.current = 'linked';
    } else if (answeredRef.current === 'linked' && LOST.has(state.status)) {
      forgetSaved(key);
      noteRecord(key, leftRef, latestTurns.current.length);
    }
  }, [key, latest, answeredRef, ownsRef, conversationRef, leftRef]);
  const takeNewer = useCallback(() => {
    if (!key || !ownsRef.current || !leftRef.current || leftRef.current.mark === conversationMark(key)) {
      return;
    }
    makeWay(key, leftRef.current, latest.current);
    noteRecord(key, leftRef, 0);
    answeredRef.current = 'none';
    keptForRef.current = undefined;
    if (latest.current.running.latestTurns.current.length === 0) {
      conversationRef.current = null;
    }
    follow(latest.current.client.state);
  }, [key, latest, follow, answeredRef, ownsRef, conversationRef, keptForRef, leftRef]);
  return { restored, takenBack, follow, takeNewer };
}

// Claims the key for this chat of the page and follows the page's connection, the visitor the site tells later and the
// page's return from the browser's cache.
function useTakeBack({ key, client, visitor }: KeptChat, latest: RefObject<KeptChat>, progress: KeptProgress) {
  const { ownsRef } = progress;
  const { restored, takenBack, follow, takeNewer } = useFollowedState(key, latest, progress);
  useEffect(() => {
    const release = key ? claimConversation(key) : null;
    ownsRef.current = release !== null;
    if (!key || !release) {
      return undefined;
    }
    let live = true;
    void client.settledState().then((state) => live && follow(state));
    const unsubscribe = client.subscribe(follow);
    return () => {
      live = false;
      unsubscribe();
      release();
    };
  }, [client, key, visitor, follow, ownsRef]);
  useEffect(() => {
    if (!key || typeof window === 'undefined') {
      return undefined;
    }
    const written = (event: StorageEvent) => {
      if (event.key === key) {
        takeNewer();
      }
    };
    window.addEventListener('pageshow', takeNewer);
    window.addEventListener('storage', written);
    return () => {
      window.removeEventListener('pageshow', takeNewer);
      window.removeEventListener('storage', written);
    };
  }, [key, takeNewer]);
  return { restored, takenBack, takeNewer };
}

// Keeps the conversation each time an answer ends and as the page goes, once the page took back what an earlier page
// kept: the empty conversation a page opens with replaces nothing. Turns kept for a sign in the page lost are kept no
// more (`signInLeft`). A visitor who signs in to the site has the conversation kept as theirs at once. Returns
// `keep`, which a running answer calls each time it writes into the conversation, so that write is kept at once,
// whether the page closes or the chat leaves it right after. A record another page changed is taken back first
// (`takeNewer`), and written with this page's question after it when it has one.
function useSaving({ key, visitor, running: { turns, busy } }: KeptChat, latest: RefObject<KeptChat>,
  progress: KeptProgress, takeNewer: () => void): (left?: boolean) => void {
  const { answeredRef, ownsRef, conversationRef, keptForRef, leftRef } = progress;
  const keep = useCallback((left = false) => {
    takeNewer();
    if (key && leftRef.current && wentOn(key, latest.current)) {
      answeredRef.current = 'linked';
    }
    if (!key || answeredRef.current === 'none' || !ownsRef.current || leftBehind(latest.current, keptForRef.current)) {
      return;
    }
    const answering = save(key, latest.current, { answered: answeredRef.current, left,
      conversationId: conversationRef.current ??= newConversationId() });
    if (answering) {
      keptForRef.current = answering.signInId;
    }
    noteRecord(key, leftRef, latest.current.running.latestTurns.current.length);
  }, [key, latest, takeNewer, answeredRef, ownsRef, conversationRef, keptForRef, leftRef]);
  useEffect(() => {
    if (!busy) {
      keep();
    }
  }, [keep, turns, busy, visitor]);
  useEffect(() => {
    if (!key || typeof window === 'undefined') {
      return undefined;
    }
    // The page is going: the answer it was streaming, and the one whose request the browser cancelled as it unloaded,
    // are kept as stopped, so the page that shows the chat next keeps the question.
    const leave = () => {
      keep(true);
      const { running, visitor: told } = latest.current;
      const { length } = running.latestTurns.current;
      leftRef.current = { mark: conversationMark(key), held: length, given: length, visitor: told };
    };
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, [key, latest, keep, leftRef]);
  return keep;
}

// Keeps the conversation at once (`keep`) for the source that goes on with it as the wallet starts answering beside
// the account, or as the visitor picks the account back. `keptForRef` holds the sign in it was kept for last. A
// conversation still kept for the sign in that answered before would be kept no more once the visitor signs out of
// that account beside the wallet (`signInLeft`).
function useKeptForSource(key: string | null, client: AiConnect, keep: () => void,
  keptForRef: RefObject<string | null | undefined>): void {
  useEffect(() => {
    if (!key) {
      return undefined;
    }
    return client.subscribe((state) => {
      if (state.status === 'connected' && state.otherSource && (state.signInId ?? null) !== keptForRef.current) {
        keep();
      }
    });
  }, [key, client, keep, keptForRef]);
}

// What drops the conversation the page holds: `forget`, which New chat calls, and `forgetEnded`, for the end of the
// sign in or of the visitor it belongs to. A page given back learns of that end late, so `forgetEnded` leaves a record
// a later page changed, which may be the next person's, for the page's next state to take back.
function useForgetting(key: string | null, latest: RefObject<KeptChat>, progress: KeptProgress) {
  const { answeredRef, ownsRef, conversationRef, keptForRef, leftRef } = progress;
  const forget = useCallback(() => {
    // The new conversation is the free answers' own, unless an account answers the page now.
    if (answeredRef.current === 'linked' && latest.current.client.state.status !== 'connected') {
      answeredRef.current = 'free';
    }
    // It belongs to whoever answers it from now on, under an id of its own.
    keptForRef.current = undefined;
    if (key && ownsRef.current) {
      forgetSaved(key);
      noteRecord(key, leftRef, 0);
      if (conversationRef.current) {
        forgetConversationTasks(conversationRef.current);
      }
    }
    conversationRef.current = null;
  }, [key, latest, answeredRef, ownsRef, conversationRef, keptForRef, leftRef]);
  const forgetEnded = useCallback(() => {
    const left = leftRef.current;
    if (!key || !left || (answeredRef.current !== 'none' && left.mark === conversationMark(key))) {
      forget();
      return;
    }
    answeredRef.current = 'none';
    keptForRef.current = undefined;
    conversationRef.current = null;
    noteRecord(key, leftRef, 0);
  }, [key, forget, answeredRef, conversationRef, keptForRef, leftRef]);
  return { forget, forgetEnded };
}

// Keeps the conversation under the chat's key. Returns whether the page took a kept conversation back, for a module
// to open again where the visitor left it, `takenBack`, the number of times it did, `forget` and `forgetEnded`
// (`useForgetting`), `keep`, which keeps it at once, and `conversationId`, which gives the id the chat's runs pass to
// the tool source, or undefined for a chat that keeps no conversation, whose calls the source records no task for.
export function useKeptConversation(kept: KeptChat) {
  const { key } = kept;
  const answeredRef = useRef<Answered>('none');
  const ownsRef = useRef(false);
  const latest = useRef(kept);
  const conversationRef = useRef<string | null>(null);
  const keptForRef = useRef<string | null | undefined>(undefined);
  const leftRef = useRef<LeftPage | null>(null);
  useEffect(() => {
    latest.current = kept;
  });
  const progress = { answeredRef, ownsRef, conversationRef, keptForRef, leftRef };
  const { restored, takenBack, takeNewer } = useTakeBack(kept, latest, progress);
  const keep = useSaving(kept, latest, progress, takeNewer);
  useKeptForSource(key, kept.client, keep, keptForRef);
  const conversationId = useCallback(
    () => (key && ownsRef.current ? conversationRef.current ??= newConversationId() : undefined), [key]);
  return { restored, takenBack, ...useForgetting(key, latest, progress), keep, conversationId };
}
