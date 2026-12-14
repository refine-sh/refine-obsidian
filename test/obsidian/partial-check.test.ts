// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PRESENTATION_APPEARANCE, DEFAULT_PRESENTATION_INTERACTION, type PresentationSnapshot, type WritingHost } from "../../src/integration/types";
import { OFFERED_CAPABILITIES } from "../../src/integration/offered-capabilities";
import { createRefineIntegration } from "../../src/integration/refine-integration";
import { partialCheckPassages, partialCheckReport } from "../../src/obsidian/partial-check";
import { ObsidianSessionManager } from "../../src/obsidian/session-manager";
import { createRefineStatusBarController, statusBarStateForSession, statusMenuCheckLabel } from "../../src/obsidian/status-bar";
import { FakeEngine, suggestionPresentation } from "../helpers/fake-engine";

function presentation(revision: string): PresentationSnapshot {
  return {
    documentRevision: revision, presentationRevision: 1, checkGeneration: 1,
    appearance: DEFAULT_PRESENTATION_APPEARANCE, interaction: DEFAULT_PRESENTATION_INTERACTION,
    state: { type: "complete", coverage: "partial" }, suggestions: [],
    checkDiagnostics: { issues: [{ sourceId: "document", range: { location: 6, length: 6 }, kind: "grammar", reason: "unusableOutput" }], omittedIssueCount: 2 },
  };
}

describe("partial check details", () => {
  it("shows a passage location and finite reason and exports no writing or identities", () => {
    const snapshot = presentation("PRIVATE_REVISION");
    const document = EditorState.create({ doc: "first\nsecond PRIVATE_WRITING" }).doc;
    const passages = partialCheckPassages(snapshot, document);
    expect(passages[0]?.label).toBe("Line 2 · Grammar: Model response could not be used");
    expect(statusBarStateForSession({ type: "presented", snapshot })).toMatchObject({ type: "partial", uncheckedPassageCount: 3 });
    const report = partialCheckReport(snapshot, document);
    expect(JSON.parse(report)).toEqual({ schema: 1, status: "partial", suggestionCount: 0, omittedIssueCount: 2,
      issues: [{ firstLine: 2, lastLine: 2, kind: "grammar", reason: "unusableOutput" }] });
    expect(report).not.toContain("PRIVATE");
    expect(report).not.toContain("sourceId");
  });

  it.each([
    { activation: "click", edited: false },
    { activation: "Enter", edited: false },
    { activation: "click", edited: true },
  ])("keeps partial check details when the status button takes focus ($activation, edited=$edited)", async ({ activation, edited }) => {
    const view = new EditorView({ parent: document.body, doc: "first\nsecond line" });
    const engine = new FakeEngine();
    const status = document.body.appendChild(document.createElement("div"));
    let latest: PresentationSnapshot | undefined;
    let menu: PresentationSnapshot | undefined;
    const controller = createRefineStatusBarController({
      element: status,
      renderIcon: vi.fn(),
      onActivate: () => { menu = latest; },
    });
    const manager = new ObsidianSessionManager({
      integration: createRefineIntegration({
        enginePort: { connect: async () => ({ ...await engine.connect(), activatedCapabilities: OFFERED_CAPABILITIES }) },
      }),
      onStateChange: state => {
        latest = state.type === "presented" ? state.snapshot : undefined;
        controller.setState(statusBarStateForSession(state));
      },
    });
    try {
      view.focus();
      manager.activate(view, view);
      const open = await engine.waitForCommand("openDocument");
      const { revision } = open.command.snapshot;
      engine.emit({ type: "documentAccepted", revision }, open.id);
      const { visitId } = (await engine.waitForCommand("editorFocus")).command;
      engine.emit({ type: "checkFocus", phase: "challenge", visitId, revision, challengeId: "challenge" });
      await engine.waitForCommand("editorFocus", 2);
      engine.emit({ type: "checkFocus", phase: "granted", visitId, revision, grantId: "grant" });
      const result = suggestionPresentation("check", "fix", { revision });
      engine.emit({ ...result, grantId: "grant", content: {
        ...result.content, coverage: "partial", checkDiagnostics: presentation(revision).checkDiagnostics!,
      } });
      await vi.waitFor(() => expect(latest?.checkDiagnostics).toBeDefined());

      status.focus();
      expect((await engine.waitForCommand("editorFocus", 3)).command.phase).toBe("release");
      await vi.waitFor(() => expect(engine.closes).toBeGreaterThan(0));
      if (activation === "click") status.click();
      else status.dispatchEvent(new KeyboardEvent("keydown", { key: activation }));
      expect(menu?.state.type).toBe("paused");
      expect(menu?.suggestions).toEqual([]);
      const passages = partialCheckPassages(menu!, view.state.doc);
      expect(passages[0]?.label).toBe("Line 2 · Grammar: Model response could not be used");
      expect(JSON.parse(partialCheckReport(menu!, view.state.doc))).toMatchObject({ suggestionCount: 1, omittedIssueCount: 2 });
      expect(statusMenuCheckLabel(statusBarStateForSession({ type: "presented", snapshot: menu! }))).toBe("Retry current note");
      if (edited) {
        view.dispatch({ changes: { from: 0, insert: "new " } });
        await vi.waitFor(() => expect(latest?.documentRevision).not.toBe(menu?.documentRevision));
        expect(latest?.checkDiagnostics).toBeUndefined();
        expect(await manager.revealCheckIssue(menu!, passages[0]!.issue)).toBe(false);
        expect(view.hasFocus).toBe(false);
        return;
      }
      expect(await manager.revealCheckIssue(menu!, passages[0]!.issue)).toBe(true);
      expect(view.state.selection.main).toMatchObject({ from: 6, to: 12 });
      expect(view.hasFocus).toBe(true);
    } finally {
      manager.dispose();
      controller.dispose();
      view.destroy();
      document.body.replaceChildren();
    }
  });

  it.each(["current", "edited", "editedDuringValidation", "superseded", "deactivated"] as const)(
    "navigates only the current presentation (%s)", async (condition) => {
      let host: WritingHost | undefined;
      let revision: string | undefined;
      const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: "first\nsecond line" }) });
      const manager = new ObsidianSessionManager({ integration: { run: async (options) => {
        host = options.host;
        for await (const observation of host.observe(options.signal)) {
          if (observation.type === "snapshot") revision = observation.snapshot.revision;
        }
      } } });
      try {
        manager.activate(view, view);
        await vi.waitFor(() => expect(revision).toBeDefined());
        const snapshot = presentation(revision!);
        const actions = { apply: vi.fn(), dismiss: vi.fn(), explain: vi.fn(), report: vi.fn() };
        await host!.present(snapshot, actions);
        if (condition === "edited") view.dispatch({ changes: { from: 0, insert: "new " } });
        if (condition === "superseded") await host!.present({ ...snapshot, presentationRevision: 2 }, actions);
        if (condition === "deactivated") manager.deactivate();
        const navigation = manager.revealCheckIssue(snapshot, snapshot.checkDiagnostics!.issues[0]!);
        if (condition === "editedDuringValidation") view.dispatch({ changes: { from: 0, insert: "new " } });
        expect(await navigation).toBe(condition === "current");
        if (condition === "current") expect(view.state.selection.main).toMatchObject({ from: 6, to: 12 });
      } finally { manager.dispose(); view.destroy(); document.body.replaceChildren(); }
    },
  );
});
