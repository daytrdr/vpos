// A workpiece's files, as committed or as one chat's draft has them, and how to change the draft.
//
// The API has no "read this file in this chat" call: a client derives the draft itself, from the
// commit the chat pinned, the `changes` messages of its current epoch, and the changes no message
// has recorded yet (see ChatCodeBase in workshop-shared/src/api.ts). The composition itself is
// workshop-shared's code-change module.

import { randomUUID } from "node:crypto";
import { RpcStub, RpcTarget } from "capnweb";
import type {
  AiChatMessage, AiChatSubscriber, Overseer, TreeNode, WorkpieceSummary, WorkpiecesSubscriber,
} from "@gadgets/workshop-shared/api";
import {
  applyCodeChange, composeEpochChanges, type CodeChange, type FileChange,
} from "@gadgets/workshop-shared/code-change";

/** One workpiece's files at a moment: a commit's tree, with a chat's changes to it on top. */
export interface Files {
  workpieceId: number;
  /** The commit the changes apply to. Absent for a gadget its chat created and nobody accepted yet. */
  base?: string;
  changes: [path: string, change: FileChange][];
  /** Where the chat's change stream stood, for submitting the next change. Absent outside a chat. */
  position?: { chatId: number; generation: number; revision: number; pinned: boolean };
}

/** The workspace's gadgets, and its chats' worktrees. */
export async function listWorkpieces(workspace: RpcStub<Overseer>): Promise<WorkpieceSummary[]> {
  const summaries = new Map<number, WorkpieceSummary>();
  const { promise: ready, resolve } = Promise.withResolvers<void>();
  class Recorder extends RpcTarget implements WorkpiecesSubscriber {
    entry(summary: WorkpieceSummary): void { summaries.set(summary.id, summary); }
    removed(id: number): void { summaries.delete(id); }
    ready(): void { resolve(); }
  }
  using _subscription = await workspace.subscribeToWorkpieces(stubFor(new Recorder()));
  await ready;
  return [...summaries.values()];
}

/** The files of a workpiece: as chat `chatId`'s draft has them, or, without one, as committed. */
export async function openFiles(
    workspace: RpcStub<Overseer>, workpieceId: number, chatId?: number): Promise<Files> {
  if (chatId === undefined) return { workpieceId, base: await headOf(workspace, workpieceId), changes: [] };

  // Subscribed before anything is read, so a change is in the history, among these, or both.
  const unrecorded: { generation: number; revision: number; change: CodeChange }[] = [];
  class Recorder extends RpcTarget implements AiChatSubscriber {
    streamGeneration(): void {}
    metadata(): void {}
    deleted(): void {}
    message(): void {}
    stream(): void {}
    changeApplied(id: number, generation: number, revision: number, _author: unknown, change: CodeChange): void {
      if (id === chatId) unrecorded.push({ generation, revision, change });
    }
  }
  using _subscription = await workspace.subscribeToChat(stubFor(new Recorder()));
  const before = await workspace.getChatMetadata(chatId);
  if (before === undefined) throw new Error(`No chat ${chatId} in this workspace.`);
  // Between the two reads of the generation, as accepting the draft moves the head with it.
  const head = await headOf(workspace, workpieceId, chatId);
  const recorded = await epochChanges(workspace, chatId, before.codeBase?.epoch);
  const codeBase = (await workspace.getChatMetadata(chatId))?.codeBase;
  const generation = codeBase?.generation ?? 0;

  // Revisions restart with each generation, so only this one's watermarks say what is recorded.
  let revision = Math.max(0, ...recorded.map(({ watermark }) =>
      watermark?.changesGeneration === generation ? watermark.throughRevision : 0));
  const batches: { change?: CodeChange; pins?: readonly { gadgetId: number }[] }[] = [...recorded];
  for (const row of unrecorded) {
    if (row.generation !== generation || row.revision <= revision) continue;
    batches.push(row);
    revision = row.revision;
  }
  if (generation !== (before.codeBase?.generation ?? 0) || revision < (codeBase?.revision ?? 0)) {
    throw new Error(`Chat ${chatId}'s changes were accepted or discarded while they were read. Try again.`);
  }
  const pin = codeBase?.pins.find(({ gadgetId }) => gadgetId === workpieceId);
  return {
    workpieceId,
    base: pin?.baseCommit ?? head,
    changes: composeEpochChanges(batches)?.[workpieceId] ?? [],
    position: { chatId, generation, revision, pinned: pin !== undefined },
  };
}

/** The commit a workpiece's accepted files are at: none for a gadget still pending in chat `chatId`. */
async function headOf(workspace: RpcStub<Overseer>, workpieceId: number, chatId?: number): Promise<string | undefined> {
  const workpiece = (await listWorkpieces(workspace)).find(({ id }) => id === workpieceId);
  if (workpiece === undefined) throw new Error(`No gadget or worktree ${workpieceId} in this workspace.`);
  if (workpiece.chatId !== undefined && workpiece.chatId !== chatId) {
    throw new Error(`${workpiece.title} exists only in chat ${workpiece.chatId}: pass it as chat_id.`);
  }
  return workpiece.type === "gadget" ? workpiece.commitId : workpiece.pinBase;
}

/** The `changes` messages of the chat's current epoch that no later revert discarded, oldest first. */
async function epochChanges(workspace: RpcStub<Overseer>, chatId: number, epoch = 0) {
  // Small pages, as a message holds its tools' output too, and one page is one RPC message.
  let page = await workspace.getChatHistory(chatId, undefined, 50);
  const messages = page.messages;
  while (page.nextBeforeSequence !== undefined && page.nextBeforeSequence > epoch) {
    page = await workspace.getChatHistory(chatId, page.nextBeforeSequence, 50);
    messages.unshift(...page.messages);
  }
  let changes: Extract<AiChatMessage, { type: "changes" }>[] = [];
  for (const message of messages) {
    if (message.sequence < epoch) continue;
    if (message.type === "changes") changes.push(message);
    else if (message.type === "revert") changes = changes.filter(({ sequence }) => sequence < message.revertFrom);
  }
  return changes;
}

/** The path of every file, sorted. */
export async function listPaths(workspace: RpcStub<Overseer>, files: Files): Promise<string[]> {
  const paths = new Set<string>();
  const walk = (nodes: TreeNode[], prefix: string): void => {
    for (const node of nodes) {
      if (node.kind === "dir") walk(node.children, `${prefix}${node.name}/`);
      else paths.add(prefix + node.name);
    }
  };
  if (files.base !== undefined) walk(await workspace.listTree(files.base), "");
  for (const [path, change] of files.changes) {
    if ("remove" in change) paths.delete(path);
    else paths.add(path);
  }
  return [...paths].toSorted();
}

/** One file's text. Throws for a path with no file, and for a file that is not text. */
export async function readText(workspace: RpcStub<Overseer>, files: Files, path: string): Promise<string> {
  const change = files.changes.find(([changed]) => changed === path)?.[1];
  const content = new Map<string, string>();
  if (files.base !== undefined && (change === undefined || "edit" in change)) {
    const [[, file]] = await workspace.readFilesAtCommit(files.base, [path]);
    if (file.kind === "blob") throw new Error(`${path} is not text, or is too large to read here.`);
    if (file.kind === "unreadable") throw new Error(file.message);
    if (file.kind === "text") content.set(path, file.text);
  }
  const id = files.workpieceId;
  const text = change === undefined ? content.get(path)
    : applyCodeChange(new Map([[id, content]]), { [id]: [[path, change]] }).get(id)?.get(path);
  if (text === undefined) throw new Error(`No file ${path}.`);
  if (typeof text !== "string") throw new Error(`${path} is not text.`);
  return text;
}

/** Adds one file's change to the chat's draft that `files` was opened from. */
export async function changeFile(
    workspace: RpcStub<Overseer>, files: Files, path: string, change: FileChange): Promise<void> {
  const { workpieceId: gadgetId, base, position } = files;
  if (position === undefined) throw new Error("Files are changed in a chat's draft only.");
  const { chatId, generation, revision, pinned } = position;
  await workspace.submitCodeChange(chatId, {
    generation, revision, clientId: randomUUID(), seq: 1,
    ...pinned || base === undefined ? {} : { pins: [{ gadgetId, baseCommit: base }] },
    change: { [gadgetId]: [[path, change]] },
  });
}

/** `target` as the stub the API's types ask a client's callback to be passed as. */
function stubFor<T extends RpcTarget>(target: T): RpcStub<T> {
  return new RpcStub(target) as unknown as RpcStub<T>;
}
