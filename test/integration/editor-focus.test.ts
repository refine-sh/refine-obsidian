// @vitest-environment jsdom

import { EditorView } from "@codemirror/view";
import { onTestFinished, expect, it, vi } from "vitest";
import { createRefineIntegration } from "../../src/integration/refine-integration";
import type { PresentationSnapshot } from "../../src/integration/types";
import { ObsidianWritingHost } from "../../src/obsidian/host";
import type { RefineTransportSession } from "../../src/transport/refine-transport";
import { FakeEngine, suggestionPresentation } from "../helpers/fake-engine";

const capability = "com.runjuu.refine.editor-focus.v1";
const intent = { selection: { sourceId: "document", range: { location: 1, length: 3 } }, forcedLanguageTag: "en" };

async function editor(firstReconnect?: Pick<RefineTransportSession, "activatedCapabilities" | "runResumed">) {
  const view = new EditorView({ parent: document.body, doc: "She go to school." });
  view.focus();
  view.dispatch({ selection: { anchor: 1, head: 4 } });
  const engine = new FakeEngine();
  const presentations: PresentationSnapshot[] = [];
  const host = new ObsidianWritingHost(view, { sessionId: "doc", onPresentation: p => presentations.push(p) });
  const controller = new AbortController();
  let connects = 0;
  const run = createRefineIntegration({
    enginePort: { connect: async () => ({
      ...await engine.connect(), activatedCapabilities: [capability], runResumed: connects > 0,
      ...(connects++ === 1 ? firstReconnect : undefined),
    }) },
    reconnectDelayMs: 5,
  }).run({ host, signal: controller.signal });
  onTestFinished(async () => {
    controller.abort();
    await run;
    host.close();
    view.destroy();
    document.body.replaceChildren();
  });
  const open = await engine.waitForCommand("openDocument");
  const accept = (id = open.id, revision = "doc:0") => engine.emit({ type: "documentAccepted", revision }, id);
  const challenge = (visitId: string, challengeId = "challenge", revision = "doc:0") =>
    engine.emit({ type: "checkFocus", phase: "challenge", visitId, revision, challengeId });
  const grant = (visitId: string, grantId = "grant", revision = "doc:0") =>
    engine.emit({ type: "checkFocus", phase: "granted", visitId, revision, grantId });
  return { view, host, engine, accept, challenge, grant, presentations };
}

it.each([true, false])("reserves the exact selection, renews without replay and interrupts once (checkId=%s)", async withCheckId => {
  const { host, engine, accept, challenge, grant, presentations } = await editor();
  host.requestCheck(intent);
  accept();
  const { command: claim } = await engine.waitForCommand("editorFocus");
  expect(claim).toMatchObject({ phase: "claim", revision: "doc:0" });
  expect(engine.commands.map(c => c.command.type)).toEqual(["openDocument", "updateAttention", "editorFocus"]);
  challenge(claim.visitId);
  const { command, id } = await engine.waitForCommand("editorFocus", 2);
  if (command.phase !== "confirm") throw new Error("missing confirmation");
  expect(command.reservedCommandId).toBeTruthy();
  expect(command.reservedCommandId).not.toBe(id);
  expect(engine.commandsOfType("requestCheck")).toHaveLength(0);
  grant(claim.visitId);
  const manual = await engine.waitForCommand("requestCheck");
  expect(manual.id).toBe(command.reservedCommandId);
  expect(manual.command).toEqual({ type: "requestCheck", revision: "doc:0", intent, grantId: "grant" });
  challenge(claim.visitId, "renewal");
  const renewal = await engine.waitForCommand("editorFocus", 3);
  expect(renewal.command).not.toHaveProperty("reservedCommandId");
  grant(claim.visitId);
  const result = suggestionPresentation("check", "old");
  engine.emit({ ...result, grantId: "grant", content: { ...result.content, status: "checking" } }, manual.id);
  await vi.waitFor(() => expect(presentations.at(-1)?.state.type).toBe("checking"));
  engine.emit({ type: "checkFocus", phase: "interrupted", visitId: claim.visitId, grantId: "grant", requestId: manual.id,
    ...(withCheckId ? { checkId: "check" } : {}) });
  await vi.waitFor(() => expect(presentations.at(-1)?.state.type).toBe("paused"));
  engine.emit({ ...result, grantId: "grant" });
  challenge(claim.visitId, "after-interruption");
  await engine.waitForCommand("editorFocus", 4);
  expect(presentations.at(-1)?.state.type).toBe("paused");
  expect(engine.commandsOfType("requestCheck")).toHaveLength(1);
  host.requestCheck(intent);
  expect((await engine.waitForCommand("requestCheck", 2)).id).not.toBe(manual.id);
});

it("accepts document acknowledgments without a cause and ignores mismatched IDs or revisions", async () => {
  const { engine, accept } = await editor();
  accept("wrong-command");
  engine.emit({ type: "documentAccepted", revision: "wrong-revision" });
  await vi.waitFor(() => expect(engine.eventsRead).toBe(2));
  expect(engine.commandsOfType("editorFocus")).toHaveLength(0);
  engine.emit({ type: "documentAccepted", revision: "doc:0" });
  expect((await engine.waitForCommand("editorFocus")).command.phase).toBe("claim");
});

it("reopens a missing document once without a cause and ignores a mismatched cause", async () => {
  const { engine } = await editor();
  engine.eventQueue.close();
  await engine.waitForCommand("replaceDocument");
  engine.emit({ type: "resyncRequired", reason: "documentNotOpen" }, "wrong-command");
  await vi.waitFor(() => expect(engine.eventsRead).toBe(1));
  expect(engine.commandsOfType("openDocument")).toHaveLength(1);
  engine.emit({ type: "resyncRequired", reason: "documentNotOpen" });
  await engine.waitForCommand("openDocument", 2);
  engine.emit({ type: "documentAccepted", revision: "doc:0" });
  expect((await engine.waitForCommand("editorFocus")).command.phase).toBe("claim");
});

it("keeps edits local if focus leaves while waiting for document acceptance", async () => {
  const { view, engine, accept, presentations } = await editor();
  document.body.appendChild(document.createElement("input")).focus();
  view.dispatch({ changes: { from: 0, insert: "Hidden " } });
  accept();
  await vi.waitFor(() => expect(presentations.at(-1)).toMatchObject({
    documentRevision: "doc:1", state: { type: "paused" },
  }));
  expect(engine.commands.map(c => c.command.type)).toEqual(["openDocument"]);
  view.focus();
  const latest = await engine.waitForCommand("replaceDocument");
  expect(latest.command.snapshot.sources[0]?.text).toBe("Hidden She go to school.");
  accept(latest.id, "doc:1");
  expect((await engine.waitForCommand("editorFocus")).command).toMatchObject({ phase: "claim", revision: "doc:1" });
});

it("restores an unsent intent with a new reservation and never replays a submitted check", async () => {
  const { host, engine, accept, challenge, grant } = await editor();
  host.requestCheck(intent);
  accept();
  const { command: first } = await engine.waitForCommand("editorFocus");
  challenge(first.visitId);
  const { command: old } = await engine.waitForCommand("editorFocus", 2);
  if (old.phase !== "confirm") throw new Error("missing first confirmation");
  engine.eventQueue.close();
  const resumed = await engine.waitForCommand("replaceDocument");
  engine.emit({ type: "resyncRequired", reason: "documentNotOpen" }, resumed.id);
  const reopened = await engine.waitForCommand("openDocument", 2);
  accept(reopened.id);
  const { command: second } = await engine.waitForCommand("editorFocus", 3);
  challenge(second.visitId);
  const { command: fresh } = await engine.waitForCommand("editorFocus", 4);
  if (fresh.phase !== "confirm") throw new Error("missing second confirmation");
  expect(fresh.reservedCommandId).not.toBe(old.reservedCommandId);
  grant(second.visitId);
  expect((await engine.waitForCommand("requestCheck")).id).toBe(fresh.reservedCommandId);
  engine.eventQueue.close();
  accept((await engine.waitForCommand("replaceDocument", 2)).id);
  const { command: last } = await engine.waitForCommand("editorFocus", 5);
  challenge(last.visitId);
  expect((await engine.waitForCommand("editorFocus", 6)).command).not.toHaveProperty("reservedCommandId");
  grant(last.visitId);
  challenge(last.visitId, "renew");
  await engine.waitForCommand("editorFocus", 7);
  expect(engine.commandsOfType("requestCheck")).toHaveLength(1);
});

it.each([true, false])("rejects a focus downgrade before sending text and recovers (runResumed=%s)", async runResumed => {
  const { engine, accept } = await editor({ activatedCapabilities: [], runResumed });
  engine.eventQueue.close();
  await vi.waitFor(() => expect(engine.commands.length).toBeGreaterThan(1));
  expect(engine.commands.map(c => c.command.type)).toEqual(["openDocument", "replaceDocument"]);
  expect(engine.closes).toBe(2);
  accept((await engine.waitForCommand("replaceDocument")).id);
  expect((await engine.waitForCommand("editorFocus")).command.phase).toBe("claim");
});

it("withdraws a changed selection instead of turning it into a document check", async () => {
  const { view, host, engine, accept, challenge, grant } = await editor();
  host.requestCheck(intent);
  accept();
  const { command: claim } = await engine.waitForCommand("editorFocus");
  challenge(claim.visitId);
  const { command } = await engine.waitForCommand("editorFocus", 2);
  if (command.phase !== "confirm") throw new Error("missing confirmation");
  view.dispatch({ selection: { anchor: 4 } });
  grant(claim.visitId);
  expect((await engine.waitForCommand("editorFocus", 3)).command).toMatchObject({
    phase: "withdraw", reservedCommandId: command.reservedCommandId,
  });
  expect(engine.commandsOfType("requestCheck")).toHaveLength(0);
});

it("releases focus during Apply and finishes the original receipt before going idle", async () => {
  const { view, host, engine, accept, challenge, grant } = await editor();
  const presented = vi.spyOn(host, "present");
  const apply = host.apply.bind(host);
  let finish = (): void => undefined;
  const held = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(host, "apply").mockImplementationOnce(async request => {
    const outcome = await apply(request);
    await held;
    return outcome;
  });
  accept();
  const { command: claim } = await engine.waitForCommand("editorFocus");
  challenge(claim.visitId);
  await engine.waitForCommand("editorFocus", 2);
  grant(claim.visitId);
  engine.emit({ ...suggestionPresentation("check", "fix"), grantId: "grant" });
  await vi.waitFor(() => expect(presented.mock.lastCall?.[0].suggestions[0]?.id).toBe("fix"));
  const actions = presented.mock.lastCall?.[1];
  const applied = actions?.apply("fix");
  const { command } = await engine.waitForCommand("performAction");
  expect(command.grantId).toBe("grant");
  engine.emit({ type: "applyRequested", actionId: command.actionId, transactionId: "transaction",
    request: { expectedRevision: "doc:0", sourceId: "document",
      edits: [{ range: { location: 4, length: 2 }, expectedText: "go", replacement: "goes" }] } });
  await vi.waitFor(() => expect(view.state.doc.toString()).toBe("She goes to school."));
  document.body.appendChild(document.createElement("input")).focus();
  try {
    expect((await engine.waitForCommand("editorFocus", 3)).command.phase).toBe("release");
    expect(engine.closes).toBe(0);
  } finally {
    finish();
  }
  expect((await engine.waitForCommand("completeApply")).command).toMatchObject({
    transactionId: "transaction", outcome: { status: "applied" },
  });
  engine.emit({ type: "actionCompleted", actionId: command.actionId });
  await expect(applied).resolves.toEqual({ status: "completed" });
  await expect(actions?.apply("fix")).resolves.toEqual({ status: "stale" });
  await vi.waitFor(() => expect(engine.closes).toBeGreaterThan(0));
});

it("releases on search focus, ignores hidden edits, and restores only the newest revision", async () => {
  const { view, host, engine, accept, challenge, grant, presentations } = await editor();
  accept();
  const { command: claim } = await engine.waitForCommand("editorFocus");
  challenge(claim.visitId);
  await engine.waitForCommand("editorFocus", 2);
  grant(claim.visitId);
  host.requestCheck(intent);
  await engine.waitForCommand("requestCheck");
  const input = document.body.appendChild(document.createElement("input"));
  input.focus();
  expect((await engine.waitForCommand("editorFocus", 3)).command).toEqual({
    type: "editorFocus", phase: "release", visitId: claim.visitId,
  });
  await vi.waitFor(() => expect(engine.closes).toBeGreaterThan(0));
  view.dispatch({ changes: { from: 0, insert: "Hidden " } });
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(engine.commandsOfType("replaceDocument")).toHaveLength(0);
  view.focus();
  const replacement = await engine.waitForCommand("replaceDocument");
  expect(replacement.command.snapshot.sources[0]?.text).toBe("Hidden She go to school.");
  view.dispatch({ changes: { from: 0, insert: "New " } });
  accept(replacement.id, "doc:1");
  const newer = await engine.waitForCommand("replaceDocument", 2);
  accept(newer.id, "doc:2");
  const { command: fresh } = await engine.waitForCommand("editorFocus", 4);
  expect(fresh.visitId).not.toBe(claim.visitId);
  expect(fresh).toMatchObject({ phase: "claim", revision: "doc:2" });
  challenge(fresh.visitId, "new", "doc:2");
  await engine.waitForCommand("editorFocus", 5);
  grant(fresh.visitId, "new", "doc:2");
  engine.emit({ ...suggestionPresentation("stale", "bad", { revision: "doc:2" }), grantId: "grant" });
  engine.emit({ ...suggestionPresentation("ok", "new", { revision: "doc:2" }), grantId: "new" });
  await vi.waitFor(() => expect(presentations.at(-1)?.suggestions[0]?.id).toBe("new"));
  expect(presentations.some(p => p.suggestions[0]?.id === "bad")).toBe(false);
  expect(engine.commandsOfType("requestCheck")).toHaveLength(1);
});
