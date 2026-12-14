import type { CheckingProgress } from "../integration/types";
import type { ProtocolVersion } from "../transport/refine-transport";
import { incompatibleProtocolStatus } from "./compatibility";
import { REFINE_MENU_BAR_ICON_ID } from "./icons";
import type { ObsidianSessionState } from "./session-manager";

export type RefineStatusBarState = (
  | { readonly type: "noEditor" }
  | { readonly type: "paused"; readonly partial?: boolean }
  | { readonly type: "idle" }
  | { readonly type: "connecting" }
  | { readonly type: "refreshing" }
  | { readonly type: "changesNotChecked" }
  | { readonly type: "disconnected" }
  | {
      readonly type: "checking";
      readonly count: number;
      readonly progress?: CheckingProgress;
    }
  | { readonly type: "suggestions"; readonly count: number }
  | { readonly type: "partial"; readonly count: number; readonly uncheckedPassageCount?: number }
  | { readonly type: "checkFailed" }
  | {
      readonly type: "incompatible";
      readonly clientProtocol: ProtocolVersion;
      readonly serverProtocol: ProtocolVersion;
    }
  | { readonly type: "error" }
) & { readonly automaticChecksEnabled?: boolean };

export type RefineStatusBarActivationEvent = MouseEvent | KeyboardEvent;

export interface RefineStatusBarController {
  setState(state: RefineStatusBarState): void;
  dispose(): void;
}

export interface RefineStatusBarControllerOptions {
  readonly element: HTMLElement;
  readonly renderIcon: (element: HTMLElement, icon: string) => void;
  readonly onActivate: (event: RefineStatusBarActivationEvent) => void;
}

export function statusMenuShowsCheckControls(
  state: RefineStatusBarState,
): boolean {
  return state.type !== "disconnected";
}

export function statusMenuShowsManualCheck(
  state: RefineStatusBarState,
): boolean {
  return statusMenuShowsCheckControls(state) &&
    (
      state.type === "refreshing" ||
      state.type === "paused" ||
      state.type === "partial" ||
      state.type === "checkFailed" ||
      state.automaticChecksEnabled === false
    );
}

export function statusMenuCheckLabel(state: RefineStatusBarState): string {
  return state.type === "partial" || state.type === "checkFailed" || (state.type === "paused" && state.partial)
    ? "Retry current note"
    : "Check current note";
}

export function statusMenuShowsAutomaticCheckNotice(
  state: RefineStatusBarState,
): boolean {
  return statusMenuShowsCheckControls(state) &&
    !statusMenuShowsManualCheck(state) &&
    state.automaticChecksEnabled !== false;
}

const NO_EDITOR_LABEL = "Refine: No editable Markdown note. Open Refine menu";
const IDLE_LABEL = "Refine: Ready. Open Refine menu";
const REFRESHING_LABEL =
  "Refine: Waiting to check current note. Open Refine menu";
const CHANGES_NOT_CHECKED_LABEL =
  "Refine: Changes not checked. Open Refine menu";
const CHECKING_LABEL = "Refine: Checking current note. Open Refine menu";

export function createRefineStatusBarController(
  options: RefineStatusBarControllerOptions,
): RefineStatusBarController {
  const { element, renderIcon } = options;
  element.classList.add("refine-status-bar");
  element.role = "button";
  element.tabIndex = 0;
  element.setAttribute("aria-live", "polite");
  renderState(element, renderIcon, "noEditor", NO_EDITOR_LABEL, REFINE_MENU_BAR_ICON_ID);
  const activateFromPointer = (event: MouseEvent): void => options.onActivate(event);
  const activateFromKeyboard = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" && event.key !== " ") {
      return;
    }
    event.preventDefault();
    options.onActivate(event);
  };
  element.addEventListener("click", activateFromPointer);
  element.addEventListener("keydown", activateFromKeyboard);

  return {
    setState: (state) => {
      if (state.type === "noEditor") {
        renderState(
          element,
          renderIcon,
          "noEditor",
          NO_EDITOR_LABEL,
          REFINE_MENU_BAR_ICON_ID,
        );
      } else if (state.type === "paused") {
        renderState(element, renderIcon, "paused", "Refine: Checking paused. Focus the note to resume. Open Refine menu", REFINE_MENU_BAR_ICON_ID);
      } else if (state.type === "idle") {
        renderState(element, renderIcon, "idle", IDLE_LABEL, REFINE_MENU_BAR_ICON_ID);
      } else if (state.type === "connecting") {
        renderState(
          element,
          renderIcon,
          "connecting",
          "Refine: Connecting. Open Refine menu",
          "loader-circle",
          true,
        );
      } else if (state.type === "refreshing") {
        renderState(
          element,
          renderIcon,
          "refreshing",
          REFRESHING_LABEL,
          "loader-circle",
          true,
        );
      } else if (state.type === "changesNotChecked") {
        renderState(
          element,
          renderIcon,
          "changesNotChecked",
          CHANGES_NOT_CHECKED_LABEL,
          REFINE_MENU_BAR_ICON_ID,
        );
      } else if (state.type === "disconnected") {
        renderState(
          element,
          renderIcon,
          "disconnected",
          "Refine: Disconnected. Open Refine menu",
          REFINE_MENU_BAR_ICON_ID,
        );
      } else if (state.type === "checking") {
        renderState(
          element,
          renderIcon,
          "checking",
          checkingLabel(state),
          "loader-circle",
          state.progress === undefined,
        );
        if (state.progress !== undefined) {
          appendCheckingProgress(element, state.progress);
        }
        appendSuggestionCount(element, state.count, state.progress !== undefined);
      } else if (state.type === "suggestions") {
        if (state.count === 0) {
          renderState(
            element,
            renderIcon,
            "idle",
            IDLE_LABEL,
            REFINE_MENU_BAR_ICON_ID,
          );
          return;
        }
        const suffix = state.count === 1 ? "suggestion" : "suggestions";
        renderState(
          element,
          renderIcon,
          "suggestions",
          `Refine: ${state.count} ${suffix}. Open Refine menu`,
          REFINE_MENU_BAR_ICON_ID,
        );
        appendSuggestionCount(element, state.count);
      } else if (state.type === "partial") {
        const suggestionText =
          state.count === 0
            ? "Partial check"
            : `${state.count} ${state.count === 1 ? "suggestion" : "suggestions"}, partial check`;
        renderState(
          element,
          renderIcon,
          "partial",
          `Refine: ${suggestionText}${state.uncheckedPassageCount === undefined ? "" : `, ${state.uncheckedPassageCount} incomplete ${state.uncheckedPassageCount === 1 ? "check" : "checks"}`}. Open Refine menu`,
          REFINE_MENU_BAR_ICON_ID,
        );
        appendSuggestionCount(element, state.count);
      } else if (state.type === "error") {
        renderState(
          element,
          renderIcon,
          "error",
          "Refine: Check unavailable. Open Refine menu",
          REFINE_MENU_BAR_ICON_ID,
        );
      } else if (state.type === "checkFailed") {
        renderState(
          element,
          renderIcon,
          "checkFailed",
          "Refine: Check failed. Open Refine menu",
          REFINE_MENU_BAR_ICON_ID,
        );
      } else if (state.type === "incompatible") {
        renderState(
          element,
          renderIcon,
          "incompatible",
          incompatibleProtocolStatus(state.clientProtocol, state.serverProtocol),
          REFINE_MENU_BAR_ICON_ID,
        );
      }
    },
    dispose: () => {
      element.removeEventListener("click", activateFromPointer);
      element.removeEventListener("keydown", activateFromKeyboard);
    },
  };
}

export function statusBarStateForSession(
  session: ObsidianSessionState,
): RefineStatusBarState {
  if (session.type === "inactive") {
    return { type: "noEditor" };
  }
  if (session.type === "starting") {
    return { type: "connecting" };
  }
  if (session.type === "failed") {
    return session.reason === "incompatibleProtocol"
      ? {
          type: "incompatible",
          clientProtocol: session.clientProtocol,
          serverProtocol: session.serverProtocol,
        }
      : { type: "error" };
  }

  const { snapshot } = session;
  const automaticChecksEnabled = snapshot.interaction.automaticChecksEnabled;
  switch (snapshot.state.type) {
    case "paused":
      return { type: "paused", automaticChecksEnabled, partial: snapshot.state.partialSuggestionCount !== undefined };
    case "pending":
      return automaticChecksEnabled
        ? { type: "refreshing", automaticChecksEnabled }
        : { type: "changesNotChecked", automaticChecksEnabled };
    case "checking":
      return snapshot.state.progress === undefined
        ? {
            type: "checking",
            count: snapshot.suggestions.length,
            automaticChecksEnabled,
          }
        : {
            type: "checking",
            count: snapshot.suggestions.length,
            progress: snapshot.state.progress,
            automaticChecksEnabled,
          };
    case "complete":
      return snapshot.state.coverage === "partial"
        ? {
            type: "partial",
            count: snapshot.suggestions.length,
            automaticChecksEnabled,
            ...(snapshot.checkDiagnostics === undefined ? {} : {
              uncheckedPassageCount: snapshot.checkDiagnostics.issues.length + snapshot.checkDiagnostics.omittedIssueCount,
            }),
          }
        : {
            type: "suggestions",
            count: snapshot.suggestions.length,
            automaticChecksEnabled,
          };
    case "unavailable":
      if (snapshot.state.reason === "disconnected") {
        return { type: "disconnected", automaticChecksEnabled };
      }
      if (snapshot.state.reason === "checkFailed") {
        return { type: "checkFailed", automaticChecksEnabled };
      }
      return { type: "error", automaticChecksEnabled };
    case "closed":
      return { type: "noEditor", automaticChecksEnabled };
  }
}

function checkingLabel(
  state: Extract<RefineStatusBarState, { type: "checking" }>,
): string {
  const details: string[] = [];
  if (state.progress !== undefined) {
    const { completedUnitCount, totalUnitCount } = state.progress;
    details.push(
      `${completedUnitCount} of ${totalUnitCount} ` +
        `${totalUnitCount === 1 ? "unit" : "units"} complete`,
    );
  }
  if (state.count > 0 || state.progress !== undefined) {
    details.push(`${state.count} ${state.count === 1 ? "suggestion" : "suggestions"}`);
  }
  return details.length === 0
    ? CHECKING_LABEL
    : `Refine: Checking current note, ${details.join(", ")}. Open Refine menu`;
}

function appendCheckingProgress(
  element: HTMLElement,
  progress: CheckingProgress,
): void {
  element.createSpan({
    cls: "refine-status-bar__progress",
    text: `${progress.completedUnitCount}/${progress.totalUnitCount}`,
    attr: { "aria-hidden": "true" },
  });
}

function appendSuggestionCount(
  element: HTMLElement,
  count: number,
  includeZero = false,
): void {
  if (count === 0 && !includeZero) {
    return;
  }
  element.createSpan({
    cls: "refine-status-bar__count",
    text: String(count),
    attr: { "aria-hidden": "true" },
  });
}

function renderState(
  element: HTMLElement,
  renderIcon: (element: HTMLElement, icon: string) => void,
  state: RefineStatusBarState["type"],
  label: string,
  icon: string,
  busy = false,
): void {
  element.replaceChildren();
  element.dataset.refineState = state;
  element.removeAttribute("title");
  element.setAttribute("aria-label", label);
  if (busy) {
    element.setAttribute("aria-busy", "true");
  } else {
    element.removeAttribute("aria-busy");
  }
  renderIcon(element, icon);
}
