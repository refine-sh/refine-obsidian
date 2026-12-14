import {
  addIcon,
  Component,
  MarkdownRenderer,
  MarkdownView,
  Menu,
  Notice,
  Plugin,
  setIcon,
  setTooltip,
  type TFile,
} from "obsidian";
import type { EditorView } from "@codemirror/view";

import { OFFERED_CAPABILITIES } from "./integration/offered-capabilities";
import { createRefineIntegration } from "./integration/refine-integration";
import type { PresentationSnapshot } from "./integration/types";
import { partialCheckPassages, partialCheckReport } from "./obsidian/partial-check";
import { integrationFailureNotice } from "./obsidian/compatibility";
import { ObsidianEditorRegistry } from "./obsidian/editor-registry";
import {
  REFINE_MENU_BAR_ICON_ID,
  REFINE_MENU_BAR_ICON_SVG,
} from "./obsidian/icons";
import {
  documentSourceSyntax,
  onLineBreakSettingChange,
} from "./obsidian/line-break-setting";
import { ObsidianSessionManager } from "./obsidian/session-manager";
import { plainExplanationRenderer } from "./obsidian/suggestion-card";
import {
  createRefineStatusBarController,
  type RefineStatusBarActivationEvent,
  type RefineStatusBarController,
  type RefineStatusBarState,
  statusBarStateForSession,
  statusMenuShowsAutomaticCheckNotice,
  statusMenuShowsCheckControls,
  statusMenuShowsManualCheck,
  statusMenuCheckLabel,
} from "./obsidian/status-bar";
import { RefineTransport } from "./transport/refine-transport";

export default class RefinePlugin extends Plugin {
  private sessions: ObsidianSessionManager | undefined;
  private editors: ObsidianEditorRegistry | undefined;
  private statusBar: RefineStatusBarController | undefined;
  private statusItem: HTMLElement | undefined;
  private statusState: RefineStatusBarState = { type: "noEditor" };
  private presentation: PresentationSnapshot | undefined;

  onload(): void {
    addIcon(REFINE_MENU_BAR_ICON_ID, REFINE_MENU_BAR_ICON_SVG);
    const statusItem = this.addStatusBarItem();
    this.statusItem = statusItem;
    this.statusBar = createRefineStatusBarController({
      element: statusItem,
      renderIcon: setIcon,
      onActivate: (event) => this.openStatusMenu(event),
    });
    this.refreshStatusTooltip();
    this.registerDomEvent(statusItem, "contextmenu", (event) => {
      event.preventDefault();
      this.openStatusMenu(event);
    });

    const enginePort = new RefineTransport({
      capabilities: OFFERED_CAPABILITIES,
      client: {
        id: "refine-obsidian",
        version: this.manifest.version,
        host: "obsidian",
      },
    });
    const integration = createRefineIntegration({
      enginePort,
      onErrorDiagnostic: (diagnostic) => {
        console.error(`[IntegrationTransportDiagnostic] ${JSON.stringify(diagnostic)}`);
      },
    });
    this.sessions = new ObsidianSessionManager({
      integration,
      isActiveEditor: (view, file) => {
        const editor = this.activeEditor();
        return editor?.view === view && editor.file === file;
      },
      resolveSourceSyntax: () => documentSourceSyntax(this.app.vault),
      renderExplanation: (markdown, element) => {
        const component = new Component();
        let active = true;
        component.load();
        const sourcePath = this.app.workspace.getActiveFile()?.path ?? "";
        void MarkdownRenderer.render(
          this.app,
          markdown,
          element,
          sourcePath,
          component,
        ).catch(() => {
          if (active) {
            plainExplanationRenderer(markdown, element);
          }
        });
        return () => {
          active = false;
          component.unload();
        };
      },
      onError: (error) => {
        console.error("Refine integration stopped");
        new Notice(integrationFailureNotice(error));
      },
      onStateChange: (state) => {
        this.presentation = state.type === "presented" ? state.snapshot : undefined;
        this.statusState = statusBarStateForSession(state);
        this.statusBar?.setState(this.statusState);
        this.refreshStatusTooltip();
      },
    });
    this.editors = new ObsidianEditorRegistry(() => {
      queueMicrotask(() => this.synchronizeActiveEditor());
    });
    this.registerEditorExtension(this.editors.extension);

    const synchronize = (): void => this.synchronizeActiveEditor();
    this.app.workspace.onLayoutReady(synchronize);
    this.registerEvent(this.app.workspace.on("active-leaf-change", synchronize));
    this.registerEvent(this.app.workspace.on("file-open", synchronize));
    this.registerEvent(this.app.workspace.on("layout-change", synchronize));
    this.registerEvent(this.app.workspace.on("editor-change", synchronize));
    const lineBreakSetting = onLineBreakSettingChange(this.app.vault, () => {
      this.sessions?.declarationChanged();
    });
    if (lineBreakSetting !== undefined) {
      this.registerEvent(lineBreakSetting);
    }

    this.addCommand({
      id: "check-current-note",
      name: "Check current note",
      editorCallback: () => this.requestCheckForActiveEditor(),
    });
  }

  onunload(): void {
    this.sessions?.dispose();
    this.statusBar?.dispose();
    this.sessions = undefined;
    this.editors = undefined;
    this.statusBar = undefined;
    this.statusItem = undefined;
  }

  private synchronizeActiveEditor(): void {
    const editor = this.activeEditor();
    if (editor) {
      this.sessions?.activate(editor.view, editor.file);
    } else {
      this.sessions?.deactivate();
    }
  }

  private editorViewIn(container: HTMLElement): EditorView | undefined {
    return this.editors?.findIn(container);
  }

  private activeEditor():
    | { readonly view: EditorView; readonly file: TFile }
    | undefined {
    const markdown = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (markdown?.getMode() !== "source" || !markdown.file) {
      return undefined;
    }
    const view = this.editorViewIn(markdown.containerEl);
    return view ? { view, file: markdown.file } : undefined;
  }

  private requestCheckForActiveEditor(editor = this.activeEditor()): void {
    if (!editor) {
      new Notice("Open a Markdown note in edit mode to use Refine.");
      return;
    }
    if (this.activeEditor()?.view !== editor.view || this.activeEditor()?.file !== editor.file) return;
    editor.view.focus();
    const active = this.activeEditor();
    if (active?.view === editor.view && active.file === editor.file && editor.view.hasFocus) {
      this.sessions?.requestCheck(editor.view, editor.file);
    }
  }

  private openStatusMenu(event: RefineStatusBarActivationEvent): void {
    const menu = new Menu();
    const status =
      this.statusItem?.getAttribute("aria-label")
        ?.replace(/\. Open Refine menu$/, "") ?? "Refine";
    menu.addItem((item) => item.setTitle(status).setIsLabel(true));
    const presentation = this.presentation;
    const editor = this.activeEditor();
    if (presentation?.checkDiagnostics !== undefined && editor !== undefined) {
      menu.addSeparator();
      for (const passage of partialCheckPassages(presentation, editor.view.state.doc)) {
        menu.addItem((item) => item.setTitle(passage.label).setIcon("text-select").onClick(async () => {
          if (!await this.sessions?.revealCheckIssue(presentation, passage.issue)) {
            new Notice("The note changed. Check it again to locate this passage.");
          }
        }));
      }
      const omitted = presentation.checkDiagnostics.omittedIssueCount;
      if (omitted > 0) menu.addItem((item) => item.setTitle(`${omitted} more incomplete ${omitted === 1 ? "check" : "checks"}`).setIsLabel(true));
      const report = partialCheckReport(presentation, editor.view.state.doc);
      menu.addItem((item) => item.setTitle("Copy check details (no note text)").setIcon("copy").onClick(async () => {
        try {
          await navigator.clipboard.writeText(report);
          new Notice("Check details copied.");
        } catch {
          new Notice("Check details could not be copied.");
        }
      }));
    }
    if (statusMenuShowsCheckControls(this.statusState)) {
      menu.addSeparator();
      if (statusMenuShowsManualCheck(this.statusState)) {
        menu.addItem((item) =>
          item
            .setTitle(statusMenuCheckLabel(this.statusState))
            .setIcon("spell-check-2")
            .setDisabled(this.activeEditor() === undefined)
            .onClick(() => { if (editor) this.requestCheckForActiveEditor(editor); }),
        );
      }
      if (statusMenuShowsAutomaticCheckNotice(this.statusState)) {
        menu.addItem((item) =>
          item
            .setTitle("Automatic checks follow Refine settings")
            .setIcon("settings-2")
            .setDisabled(true),
        );
      }
    }

    if (event instanceof MouseEvent) {
      menu.showAtMouseEvent(event);
      return;
    }
    const bounds = this.statusItem?.getBoundingClientRect();
    menu.showAtPosition({
      x: bounds?.right ?? 0,
      y: bounds?.top ?? 0,
    });
  }

  private refreshStatusTooltip(): void {
    const statusItem = this.statusItem;
    if (!statusItem) {
      return;
    }
    setTooltip(
      statusItem,
      statusItem.getAttribute("aria-label") ?? "Refine",
      { placement: "top" },
    );
  }
}
