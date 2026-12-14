import { ModifierGestureRecognizer } from "../integration/modifier-gesture-recognizer";
import { isModifierGesture, isPhysicalModifier, type PhysicalModifier } from "../integration/suggestion-binding";
import { effectiveSuggestionShortcut, suggestionShortcutsConflict } from "../integration/suggestion-shortcut";
import {
  autoUpdate,
  computePosition,
  flip,
  offset,
  shift,
  type ReferenceElement,
  type VirtualElement,
} from "@floating-ui/dom";
import {
  type EditorSelection,
  StateEffect,
  StateField,
  type ChangeDesc,
  type Extension,
  type Range,
  type Text,
  type Transaction,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  Direction,
  EditorView,
  type PluginValue,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";

import type {
  PresentedSuggestion,
  PresentationAppearance,
  PresentationSnapshot,
  SuggestionActions,
} from "../integration/types";
import { graphemeBoundaries } from "../shared/grapheme-boundaries";
import { createElIn } from "./dom";
import {
  disposeSuggestionCard,
  plainExplanationRenderer,
  rebindSuggestionCard,
  renderSuggestionCard,
  suggestionCardApplyControl,
  suggestionCardDismissControl,
  type ExplanationRenderer,
} from "./suggestion-card";
import {
  bestQuickApplySuggestion,
  isQuickApplyCandidate,
  matchesSuggestionActionKey,
  suggestionActionKeyLabel,
} from "./quick-apply";

export type { ExplanationRenderer } from "./suggestion-card";

interface LivePresentationInput {
  readonly type: "live";
  readonly snapshot: PresentationSnapshot;
  readonly actions: SuggestionActions;
  readonly renderExplanation: ExplanationRenderer;
}

interface InstalledPresentation extends LivePresentationInput {
  readonly decorations: DecorationSet;
  readonly activeQuickApplySuggestionId: string | undefined;
  readonly canAutoActivateQuickApply: boolean;
}

interface ProvisionalSuggestion {
  readonly style: PresentationAppearance["highlight"]["style"];
  readonly color: string;
  readonly highlightRanges: readonly {
    readonly location: number;
    readonly length: number;
  }[];
}

interface ProvisionalPresentation {
  // Deliberately retains neither suggestion IDs nor action closures from the
  // retired document revision.
  readonly type: "provisional";
  readonly decorations: DecorationSet;
  readonly suggestions: readonly ProvisionalSuggestion[];
}

type PresentationState = InstalledPresentation | ProvisionalPresentation;

interface SuggestionHit {
  readonly suggestionId: string;
  readonly match?: SuggestionRangeMatch;
  readonly trigger?: HTMLElement;
}

interface ManualSuggestionTrigger {
  readonly element: HTMLElement;
  readonly suggestionId: string;
  readonly position: number | undefined;
}

interface SuggestionRangeMatch {
  readonly suggestion: PresentedSuggestion;
  readonly from: number;
  readonly to: number;
}

interface HoverCandidate {
  readonly match: SuggestionRangeMatch;
  readonly lineage: PresentationLineage;
}

type PresentationLineage = Pick<
  PresentationSnapshot,
  "documentRevision" | "checkGeneration"
>;

interface PointerPoint {
  readonly x: number;
  readonly y: number;
}

interface HoverBridge {
  readonly origin: PointerPoint;
  previous: PointerPoint;
  readonly target: "card" | "suggestion";
}

type SuggestionCardMode = "hover" | "manual";

const suggestionHoverOpenDelayMs = 100;
const suggestionHoverCloseDelayMs = 120;
const suggestionHoverBridgeBufferPx = 6;
const suggestionCardViewportGutterPx = 16;
const suggestionCardGapPx = 4;
const graphemeBoundaryCache = new WeakMap<Text, readonly number[]>();

const replacePresentation = StateEffect.define<LivePresentationInput | undefined>();
const clearLivePresentationEffect = StateEffect.define<null>();
const clearQuickApplyActivationEffect = StateEffect.define<null>();

const presentationField = StateField.define<PresentationState | undefined>({
  create: () => undefined,
  update(value, transaction) {
    const documentTextChanged = transaction.docChanged &&
      !transaction.startState.doc.eq(transaction.newDoc);
    let next = documentTextChanged
      ? provisionalPresentation(value, transaction.changes, transaction.newDoc)
      : value;
    if (!documentTextChanged && transaction.selection !== undefined) {
      next = selectionUpdatedPresentation(next, transaction);
    }
    for (const effect of transaction.effects) {
      if (effect.is(replacePresentation)) {
        // Pending is lifecycle state only. While an automatic check is due,
        // keep inert mapped pixels until its first authoritative presentation
        // arrives. Manual-only pending has no promised replacement, so clear.
        next =
          effect.value !== undefined &&
          effect.value.snapshot.state.type === "pending" &&
          effect.value.snapshot.suggestions.length === 0 &&
          effect.value.snapshot.interaction.automaticChecksEnabled &&
          next?.type === "provisional"
            ? next
            : effect.value === undefined
              ? undefined
              : installedPresentation(
                  effect.value,
                  livePresentation(next),
                  transaction.newSelection,
                  transaction.newDoc,
                );
      } else if (
        effect.is(clearLivePresentationEffect) &&
        next?.type === "live"
      ) {
        next = undefined;
      } else if (
        effect.is(clearQuickApplyActivationEffect) &&
        next?.type === "live"
      ) {
        next = presentationWithQuickApply(
          next,
          undefined,
          false,
          transaction.newDoc,
        );
      }
    }
    return next;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (value) => value?.decorations ?? Decoration.none),
});

function installedPresentation(
  input: LivePresentationInput,
  previous: InstalledPresentation | undefined,
  selection: EditorSelection,
  document: Text,
): InstalledPresentation {
  const sameCheckGeneration =
    previous?.snapshot.documentRevision === input.snapshot.documentRevision &&
    previous.snapshot.checkGeneration === input.snapshot.checkGeneration;
  let canAutoActivate = sameCheckGeneration
    ? previous?.canAutoActivateQuickApply ?? false
    : input.snapshot.interaction.quickApply.enabled;
  let activeSuggestionId: string | undefined;

  if (input.snapshot.interaction.quickApply.enabled) {
    const previousActive = sameCheckGeneration
      ? previous?.activeQuickApplySuggestionId
      : undefined;
    const previousSuggestion = previousActive === undefined
      ? undefined
      : input.snapshot.suggestions.find((suggestion) =>
          suggestion.id === previousActive &&
          isQuickApplyCandidate(selection, suggestion)
        );
    if (previousSuggestion) {
      activeSuggestionId = previousSuggestion.id;
      canAutoActivate = false;
    } else if (canAutoActivate) {
      const candidate = bestQuickApplySuggestion(
        selection,
        input.snapshot.suggestions,
      );
      activeSuggestionId = candidate?.id;
      canAutoActivate = candidate === undefined;
    }
  } else {
    canAutoActivate = false;
  }

  return {
    ...input,
    activeQuickApplySuggestionId: activeSuggestionId,
    canAutoActivateQuickApply: canAutoActivate,
    decorations: buildDecorations(
      document,
      input.snapshot,
      activeSuggestionId,
    ),
  };
}

function selectionUpdatedPresentation(
  presentation: PresentationState | undefined,
  transaction: Transaction,
): PresentationState | undefined {
  if (presentation?.type !== "live") {
    return presentation;
  }
  if (
    transaction.isUserEvent("select.pointer") ||
    !presentation.snapshot.interaction.quickApply.enabled
  ) {
    return presentationWithQuickApply(
      presentation,
      undefined,
      false,
      transaction.newDoc,
    );
  }
  const candidate = bestQuickApplySuggestion(
    transaction.newSelection,
    presentation.snapshot.suggestions,
  );
  return presentationWithQuickApply(
    presentation,
    candidate?.id,
    candidate === undefined &&
      transaction.newSelection.ranges.length === 1 &&
      transaction.newSelection.main.empty,
    transaction.newDoc,
  );
}

function presentationWithQuickApply(
  presentation: InstalledPresentation,
  activeSuggestionId: string | undefined,
  canAutoActivate: boolean,
  document: Text,
): InstalledPresentation {
  if (
    presentation.activeQuickApplySuggestionId === activeSuggestionId &&
    presentation.canAutoActivateQuickApply === canAutoActivate
  ) {
    return presentation;
  }
  return {
    ...presentation,
    activeQuickApplySuggestionId: activeSuggestionId,
    canAutoActivateQuickApply: canAutoActivate,
    decorations: buildDecorations(
      document,
      presentation.snapshot,
      activeSuggestionId,
    ),
  };
}

class InsertionAnchorWidget extends WidgetType {
  constructor(
    private readonly suggestionId: string | undefined,
    private readonly style: PresentationAppearance["highlight"]["style"],
    private readonly color: string,
    private readonly isQuickApplyActive = false,
  ) {
    super();
  }

  eq(other: InsertionAnchorWidget): boolean {
    return (
      other.suggestionId === this.suggestionId &&
      other.style === this.style &&
      other.color === this.color &&
      other.isQuickApplyActive === this.isQuickApplyActive
    );
  }

  ignoreEvent(): boolean {
    return false;
  }

  toDOM(view: EditorView): HTMLElement {
    const anchor = createElIn(view.dom.ownerDocument, "span", {
      cls: ["refine-insertion-anchor", `refine-insertion-anchor--${this.style}`],
    });
    anchor.setCssProps({ "--no-tooltip": "true" });
    anchor.style.setProperty("--refine-suggestion-color", this.color);
    if (this.suggestionId === undefined) {
      anchor.classList.add("refine-insertion-anchor--provisional");
      anchor.setAttribute("aria-hidden", "true");
    } else {
      anchor.dataset.refineSuggestionId = this.suggestionId;
      if (this.isQuickApplyActive) {
        anchor.classList.add("refine-insertion-anchor--quick-apply-active");
      }
      anchor.setAttribute("aria-label", "Refine insertion suggestion");
      anchor.setAttribute("role", "button");
      anchor.tabIndex = 0;
    }
    return anchor;
  }
}

function livePresentation(
  presentation: PresentationState | undefined,
): InstalledPresentation | undefined {
  return presentation?.type === "live" ? presentation : undefined;
}

function provisionalPresentation(
  presentation: PresentationState | undefined,
  changes: ChangeDesc,
  document: Text,
): ProvisionalPresentation | undefined {
  if (!presentation) {
    return undefined;
  }
  const candidates = presentation.type === "provisional"
    ? presentation.suggestions
    : provisionalSuggestions(
      presentation.snapshot,
      changes.length,
    );
  const changedRanges: Array<{ readonly from: number; readonly to: number }> = [];
  changes.iterChangedRanges((from, to) => {
    changedRanges.push({ from, to });
  }, true);
  const suggestions = candidates.flatMap((suggestion) => {
    if (suggestion.highlightRanges.some((range) =>
      changedRanges.some((change) => rangesTouch(range, change))
    )) {
      return [];
    }
    return [{
      ...suggestion,
      highlightRanges: suggestion.highlightRanges.map((range) => {
        const location = changes.mapPos(range.location, 1);
        const end = range.length === 0
          ? location
          : changes.mapPos(range.location + range.length, -1);
        return { location, length: end - location };
      }),
    }];
  });
  if (suggestions.length === 0) {
    return undefined;
  }
  return {
    type: "provisional",
    suggestions,
    decorations: buildProvisionalDecorations(document, suggestions),
  };
}

function provisionalSuggestions(
  snapshot: PresentationSnapshot,
  documentLength: number,
): ProvisionalSuggestion[] {
  const style = snapshot.appearance.highlight.style;
  return snapshot.suggestions.flatMap((suggestion) => {
    if (
      suggestion.sourceId !== "document" ||
      suggestion.highlightRanges.length === 0 ||
      suggestion.highlightRanges.some(({ location, length }) =>
        location < 0 || length < 0 || location + length > documentLength
      )
    ) {
      return [];
    }
    return [{
      style,
      color: suggestionColor(snapshot.appearance, suggestion.kind),
      highlightRanges: suggestion.highlightRanges,
    }];
  });
}

function rangesTouch(
  range: { readonly location: number; readonly length: number },
  change: { readonly from: number; readonly to: number },
): boolean {
  const end = range.location + range.length;
  // Treat shared boundaries as touched so insertion anchors and replacement
  // edges fail closed instead of acquiring ambiguous ownership.
  return change.from <= end && range.location <= change.to;
}

class PresentationInteractionController implements PluginValue {
  private cardBindingEpoch = 0;
  private cardPositionEpoch = 0;
  private element: HTMLElement | undefined;
  private cardMatch: SuggestionRangeMatch | undefined;
  private cardEngaged = false;
  private cardMode: SuggestionCardMode | undefined;
  private floatingCleanup: (() => void) | undefined;
  private hoverBridge: HoverBridge | undefined;
  private hoverCloseTimer: number | undefined;
  private hoverOpenTimer: number | undefined;
  private hoverReference: ReferenceElement | undefined;
  private manualTrigger: ManualSuggestionTrigger | undefined;
  private pendingHover: HoverCandidate | undefined;
  private pointerInsideCard = false;
  private primaryPointerDownInEditor = false;
  private gestureOwner: string | undefined;
  private gestureApply: ModifierGestureRecognizer | undefined;
  private gestureDismiss: ModifierGestureRecognizer | undefined;
  private gesturePressed = new Set<PhysicalModifier>();
  private gestureAwaitingNeutral = false;
  private quickApplyTip: HTMLElement | undefined;
  private quickApplyTipCleanup: (() => void) | undefined;
  private quickApplyTipIdentity: string | undefined;
  private selectionStartedOnSuggestion = false;
  private suppressHoverUntilMove = false;

  constructor(private readonly view: EditorView) {
    view.dom.ownerDocument.addEventListener("keydown", this.handleModifierGesture, true);
    view.dom.ownerDocument.addEventListener("keyup", this.handleModifierGesture, true);
    view.dom.ownerDocument.addEventListener("pointerdown", this.resetModifierGestures, true);
    view.dom.ownerDocument.addEventListener("compositionstart", this.resetModifierGestures, true);
    view.dom.ownerDocument.addEventListener("focusout", this.resetModifierGestures, true);
    view.dom.ownerDocument.defaultView?.addEventListener("blur", this.resetModifierGestures);
    view.dom.addEventListener("keydown", this.handleSuggestionActionKeyDown, true);
    view.contentDOM.addEventListener("mousedown", this.handleMouseDown, true);
    view.contentDOM.addEventListener("mousemove", this.handleMouseMove, true);
    view.contentDOM.addEventListener("dragstart", this.handleDragStart, true);
    view.contentDOM.addEventListener("click", this.handleClick, true);
    view.contentDOM.addEventListener("mouseleave", this.handleEditorMouseLeave);
    view.dom.ownerDocument.addEventListener("mouseup", this.handleMouseUp, true);
    view.dom.ownerDocument.addEventListener("dragend", this.handleMouseUp, true);
    view.dom.ownerDocument.addEventListener("pointercancel", this.handlePointerCancel, true);
    view.dom.ownerDocument.defaultView?.addEventListener("blur", this.handlePointerCancel);
  }

  get hasCard(): boolean {
    return this.element !== undefined;
  }

  ownsFocus(target: Element): boolean {
    return this.element?.contains(target) === true ||
      (this.view.contentDOM.contains(target) && suggestionTarget(target) !== undefined);
  }

  update(update: ViewUpdate): void {
    const activeElement = this.view.dom.ownerDocument.activeElement;
    const presentation = this.view.state.field(presentationField, false);
    const shouldRestoreEditorFocus =
      presentation?.type !== "live" &&
      activeElement !== null &&
      this.view.contentDOM.contains(activeElement) &&
      activeElement.matches(
        ".refine-suggestion, .refine-insertion-anchor",
      );
    const replacedPresentation = update.transactions.some((transaction) =>
      transaction.effects.some((effect) => effect.is(replacePresentation))
    );
    const clearedLivePresentation = update.transactions.some((transaction) =>
      transaction.effects.some((effect) => effect.is(clearLivePresentationEffect))
    );
    if (update.docChanged || update.selectionSet || replacedPresentation || clearedLivePresentation) this.resetModifierGestures();
    if (update.docChanged || clearedLivePresentation) {
      // Presentation freshness and pointer lifecycle are independent. Closing
      // the card here is enough; clearing gesture state could let a pending
      // hover timer reopen while the user is still selecting text.
      this.close();
    } else if (replacedPresentation) {
      this.reconcileCardReplacement(
        livePresentation(update.startState.field(presentationField, false)),
        livePresentation(update.state.field(presentationField, false)),
      );
    }
    if (shouldRestoreEditorFocus) {
      // CodeMirror may reuse the focused live mark DOM node for an inert
      // provisional decoration. Move focus back to the editor while leaving
      // its already-mapped selection untouched.
      this.view.focus();
    }
    this.syncQuickApplyTip();
  }

  destroy(): void {
    this.view.dom.ownerDocument.removeEventListener("keydown", this.handleModifierGesture, true);
    this.view.dom.ownerDocument.removeEventListener("keyup", this.handleModifierGesture, true);
    this.view.dom.ownerDocument.removeEventListener("pointerdown", this.resetModifierGestures, true);
    this.view.dom.ownerDocument.removeEventListener("compositionstart", this.resetModifierGestures, true);
    this.view.dom.ownerDocument.removeEventListener("focusout", this.resetModifierGestures, true);
    this.view.dom.ownerDocument.defaultView?.removeEventListener("blur", this.resetModifierGestures);
    this.resetModifierGestures();
    this.view.dom.removeEventListener(
      "keydown",
      this.handleSuggestionActionKeyDown,
      true,
    );
    this.view.contentDOM.removeEventListener("mousedown", this.handleMouseDown, true);
    this.view.contentDOM.removeEventListener("mousemove", this.handleMouseMove, true);
    this.view.contentDOM.removeEventListener("dragstart", this.handleDragStart, true);
    this.view.contentDOM.removeEventListener("click", this.handleClick, true);
    this.view.contentDOM.removeEventListener("mouseleave", this.handleEditorMouseLeave);
    this.view.dom.ownerDocument.removeEventListener("mouseup", this.handleMouseUp, true);
    this.view.dom.ownerDocument.removeEventListener("dragend", this.handleMouseUp, true);
    this.view.dom.ownerDocument.removeEventListener(
      "pointercancel",
      this.handlePointerCancel,
      true,
    );
    this.view.dom.ownerDocument.defaultView?.removeEventListener(
      "blur",
      this.handlePointerCancel,
    );
    this.primaryPointerDownInEditor = false;
    this.selectionStartedOnSuggestion = false;
    this.suppressHoverUntilMove = false;
    this.close(false);
    this.closeQuickApplyTip();
  }

  open(target: HTMLElement, suggestionId: string): void {
    const match = this.suggestionMatchForTarget(target, suggestionId);
    const needsDurableReference = target.classList.contains(
      "refine-insertion-anchor--quick-apply-active",
    );
    this.openCard(
      suggestionId,
      needsDurableReference && match ? this.rangeReference(match) : target,
      "manual",
      this.manualSuggestionTrigger(target, suggestionId, match),
      match,
    );
  }

  dismiss(): void {
    if (this.cardMode === "manual") {
      this.closeAndRestoreTrigger();
    } else {
      this.close();
    }
  }

  private openCard(
    suggestionId: string,
    reference: ReferenceElement,
    mode: SuggestionCardMode,
    trigger?: ManualSuggestionTrigger,
    match?: SuggestionRangeMatch,
  ): void {
    const presentation = livePresentation(
      this.view.state.field(presentationField, false),
    );
    const suggestion = presentation?.snapshot.suggestions.find(
      (candidate) => candidate.id === suggestionId,
    );
    if (
      !presentation ||
      !isSuggestionBearingPresentation(presentation.snapshot) ||
      !suggestion
    ) {
      this.close();
      return;
    }

    this.clearQuickApplyActivation();
    this.close(false);
    this.closeQuickApplyTip();
    this.cardMode = mode;
    this.cardEngaged = false;
    this.pointerInsideCard = false;
    this.hoverReference = mode === "hover" ? reference : undefined;
    this.manualTrigger = trigger;
    this.cardMatch = match;
    const bindingEpoch = ++this.cardBindingEpoch;
    let card: HTMLElement | undefined;
    card = renderSuggestionCard(
      this.view.dom.ownerDocument,
      {
        suggestion,
        appearance: presentation.snapshot.appearance,
        actions: presentation.actions,
        renderExplanation: presentation.renderExplanation,
        lifecycle: this.cardLifecycle(() => card, mode, bindingEpoch),
      },
    );
    card.classList.add(
      "refine-tooltip--floating",
      "refine-tooltip--measuring",
      `refine-tooltip--${mode}`,
    );
    this.syncCardShortcuts(card, presentation.snapshot.interaction.quickApply);
    card.dataset.refineSuggestionId = suggestionId;
    card.addEventListener("keydown", this.handleSuggestionActionKeyDown, true);
    this.element = card;
    const ownerDocument = this.view.dom.ownerDocument;
    ownerDocument.body.append(card);
    this.updateCardReference(reference, card, mode);
    if (mode === "hover") {
      card.addEventListener("mouseenter", this.handleCardMouseEnter);
      card.addEventListener("mouseleave", this.handleCardMouseLeave);
      card.addEventListener("focusin", this.handleCardFocusIn);
      card.addEventListener("focusout", this.handleCardFocusOut);
      ownerDocument.addEventListener("mousemove", this.handleDocumentMouseMove, true);
    } else {
      card.querySelector<HTMLElement>("button")?.focus();
    }
  }

  close(restoreEditorFocus = true): void {
    const shouldRestoreEditorFocus =
      restoreEditorFocus &&
      this.element?.contains(this.view.dom.ownerDocument.activeElement) === true;
    this.cardBindingEpoch += 1;
    this.cardPositionEpoch += 1;
    this.cancelPendingHover();
    this.cancelHoverClose();
    this.floatingCleanup?.();
    this.floatingCleanup = undefined;
    this.view.dom.ownerDocument.removeEventListener(
      "mousemove",
      this.handleDocumentMouseMove,
      true,
    );
    this.view.dom.ownerDocument.removeEventListener(
      "mousedown",
      this.handleEngagedOutsideMouseDown,
      true,
    );
    if (this.element) {
      this.element.removeEventListener(
        "keydown",
        this.handleSuggestionActionKeyDown,
        true,
      );
      disposeSuggestionCard(this.element);
      this.element.remove();
    }
    this.element = undefined;
    this.cardEngaged = false;
    this.cardMode = undefined;
    this.cardMatch = undefined;
    this.hoverBridge = undefined;
    this.hoverReference = undefined;
    this.manualTrigger = undefined;
    this.pointerInsideCard = false;
    if (shouldRestoreEditorFocus && this.view.dom.isConnected) {
      this.view.focus();
    }
  }

  private reconcileCardReplacement(
    previous: InstalledPresentation | undefined,
    current: InstalledPresentation | undefined,
  ): void {
    const card = this.element;
    const mode = this.cardMode;
    const suggestionId = card?.dataset.refineSuggestionId;
    const previousSuggestion = previous?.snapshot.suggestions.find(
      (suggestion) => suggestion.id === suggestionId,
    );
    const currentSuggestion = current?.snapshot.suggestions.find(
      (suggestion) =>
        suggestion.id === suggestionId &&
        suggestion.sourceId === previousSuggestion?.sourceId,
    );
    if (
      !card ||
      !mode ||
      !previous ||
      !current ||
      !previousSuggestion ||
      !currentSuggestion ||
      !isSuggestionBearingPresentation(current.snapshot) ||
      !samePresentationLineage(previous.snapshot, current.snapshot)
    ) {
      if (card) {
        this.close();
      }
      return;
    }

    const activeElement = card.ownerDocument.activeElement;
    const cardHadFocus =
      activeElement instanceof HTMLElement && card.contains(activeElement);
    const focusedAction = cardHadFocus
      ? activeElement.dataset.refineAction
      : undefined;
    const replacementMatch = this.cardMatch === undefined
      ? undefined
      : replacementSuggestionMatch(
          this.cardMatch,
          currentSuggestion,
          this.view.state.doc.length,
        );
    if (this.cardMatch !== undefined && replacementMatch === undefined) {
      this.close();
      return;
    }
    const replacementManualTrigger =
      mode === "manual" && this.manualTrigger && replacementMatch
        ? { ...this.manualTrigger, position: replacementMatch.from }
        : this.manualTrigger;
    const replacementReference = replacementMatch
      ? this.rangeReference(replacementMatch)
      : mode === "manual" && replacementManualTrigger
        ? this.resolveManualSuggestionTrigger(replacementManualTrigger)
        : undefined;
    if (!replacementReference) {
      this.close();
      return;
    }
    const bindingEpoch = ++this.cardBindingEpoch;
    rebindSuggestionCard(
      card,
      {
        suggestion: currentSuggestion,
        appearance: current.snapshot.appearance,
        actions: current.actions,
        renderExplanation: current.renderExplanation,
        lifecycle: this.cardLifecycle(() => card, mode, bindingEpoch),
      },
    );
    this.syncCardShortcuts(card, current.snapshot.interaction.quickApply);
    this.cardMatch = replacementMatch;
    this.manualTrigger = replacementManualTrigger;
    this.updateCardReference(
      replacementReference,
      card,
      mode,
    );
    if (cardHadFocus) {
      const focusTarget = focusedAction === undefined
        ? card
        : card.querySelector<HTMLElement>(
            `[data-refine-action="${focusedAction}"]`,
          ) ?? card;
      focusTarget.focus({ preventScroll: true });
    }
  }

  private syncCardShortcuts(
    card: HTMLElement,
    configuration: PresentationSnapshot["interaction"]["quickApply"],
  ): void {
    for (const action of ["apply", "dismiss"] as const) {
      const control = action === "apply" ? suggestionCardApplyControl(card) : suggestionCardDismissControl(card);
      const label = suggestionActionKeyLabel(effectiveSuggestionShortcut(configuration, action));
      if (control) control.title = `${action === "apply" ? "Apply" : "Dismiss"} (${label})`;
    }
    card.querySelector(".refine-shortcut-conflict")?.remove();
    if (suggestionShortcutsConflict(configuration)) {
      card.append(createElIn(card.ownerDocument, "p", {
        cls: "refine-shortcut-conflict",
        text: "Apply and dismiss shortcuts conflict. Choose different shortcuts in Refine.",
      }));
    }
  }

  private updateCardReference(
    reference: ReferenceElement,
    card: HTMLElement,
    mode: SuggestionCardMode,
  ): void {
    this.floatingCleanup?.();
    this.hoverReference = mode === "hover" ? reference : undefined;
    const positionEpoch = ++this.cardPositionEpoch;
    this.floatingCleanup = autoUpdate(reference, card, () => {
      void this.positionCard(reference, card, positionEpoch);
    });
  }

  private cardLifecycle(
    card: () => HTMLElement | undefined,
    mode: SuggestionCardMode,
    bindingEpoch: number,
  ): { readonly close: () => void; readonly engage: () => void } {
    return {
      close: () => {
        const element = card();
        if (
          !element ||
          this.element !== element ||
          this.cardBindingEpoch !== bindingEpoch
        ) {
          return;
        }
        mode === "manual" ? this.closeAndRestoreTrigger() : this.close();
      },
      engage: () => {
        const element = card();
        if (element && this.cardBindingEpoch === bindingEpoch) {
          this.engageCard(element);
        }
      },
    };
  }

  private engageCard(card: HTMLElement): void {
    if (
      this.element !== card ||
      this.cardMode !== "hover" ||
      this.cardEngaged ||
      !this.element
    ) {
      return;
    }
    this.cardEngaged = true;
    this.element.classList.add("refine-tooltip--engaged");
    this.hoverBridge = undefined;
    this.cancelPendingHover();
    this.cancelHoverClose();
    this.view.dom.ownerDocument.addEventListener(
      "mousedown",
      this.handleEngagedOutsideMouseDown,
      true,
    );
  }

  private closeAndRestoreTrigger(): void {
    const trigger = this.manualTrigger;
    this.close(false);
    const liveTrigger = trigger && this.resolveManualSuggestionTrigger(trigger);
    if (liveTrigger) {
      liveTrigger.focus();
    } else if (this.view.dom.isConnected) {
      this.view.focus();
    }
  }

  private manualSuggestionTrigger(
    element: HTMLElement,
    suggestionId: string,
    match?: SuggestionRangeMatch,
  ): ManualSuggestionTrigger {
    return {
      element,
      suggestionId,
      position: match?.from,
    };
  }

  private resolveManualSuggestionTrigger(
    trigger: ManualSuggestionTrigger,
  ): HTMLElement | undefined {
    const candidates = [
      trigger.element,
      ...this.view.contentDOM.querySelectorAll<HTMLElement>(
        "[data-refine-suggestion-id]",
      ),
    ];
    return candidates.find((candidate) => {
      if (!candidate.isConnected) {
        return false;
      }
      if (candidate.dataset.refineSuggestionId !== trigger.suggestionId) {
        return false;
      }
      if (trigger.position === undefined) {
        return true;
      }
      try {
        return this.view.posAtDOM(candidate, 0) === trigger.position;
      } catch {
        return false;
      }
    });
  }

  private async positionCard(
    reference: ReferenceElement,
    card: HTMLElement,
    positionEpoch: number,
  ): Promise<void> {
    if (this.element !== card || this.cardPositionEpoch !== positionEpoch) {
      return;
    }
    const { x, y, placement } = await computePosition(reference, card, {
      strategy: "fixed",
      placement: "top-end",
      middleware: [
        offset(suggestionCardGapPx),
        flip({
          padding: suggestionCardViewportGutterPx,
          fallbackPlacements: ["bottom-end"],
        }),
        shift({ padding: suggestionCardViewportGutterPx }),
      ],
    });
    if (this.element !== card || this.cardPositionEpoch !== positionEpoch) {
      return;
    }
    const ownerWindow = this.view.dom.ownerDocument.defaultView;
    card.style.left = `${roundByDevicePixelRatio(x, ownerWindow)}px`;
    card.style.top = `${roundByDevicePixelRatio(y, ownerWindow)}px`;
    card.classList.remove("refine-tooltip--measuring");
    card.dataset.refinePlacement = placement;
  }

  private readonly resetModifierGestures = (): void => {
    this.gestureApply?.cancel();
    this.gestureDismiss?.cancel();
    this.gestureOwner = undefined;
    this.gestureAwaitingNeutral ||= this.gesturePressed.size > 0;
  };

  private readonly handleModifierGesture = (event: KeyboardEvent): void => {
    if (event.repeat) return;
    if (event.isComposing || !isPhysicalModifier(event.code)) {
      this.resetModifierGestures();
      return;
    }
    if (this.gestureAwaitingNeutral) {
      if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        this.gestureAwaitingNeutral = false;
        this.gesturePressed.clear();
      }
      return;
    }
    const wasHeld = this.gesturePressed.size > 0;
    if (event.type === "keydown") this.gesturePressed.add(event.code);
    else this.gesturePressed.delete(event.code);
    const has = (prefix: string) => [...this.gesturePressed].some((key) => key.startsWith(prefix));
    if (has("Alt") !== event.altKey || has("Control") !== event.ctrlKey ||
        has("Shift") !== event.shiftKey || has("Meta") !== event.metaKey) {
      // A modifier held before focus/attachment must not join a fresh gesture.
      this.resetModifierGestures();
      this.gestureAwaitingNeutral = true;
      return;
    }
    const presentation = livePresentation(this.view.state.field(presentationField, false));
    const card = this.element;
    const cardOwns = card !== undefined && this.cardOwnsShortcutEvent(card, event);
    const suggestionId = cardOwns ? card.dataset.refineSuggestionId : presentation?.activeQuickApplySuggestionId;
    const configuration = presentation?.snapshot.interaction.quickApply;
    if (!presentation || !configuration || !suggestionId || suggestionShortcutsConflict(configuration) ||
        (!cardOwns && (event.target !== this.view.contentDOM || !configuration.enabled))) {
      this.resetModifierGestures();
      return;
    }
    const owner = JSON.stringify([presentation.snapshot.documentRevision, presentation.snapshot.checkGeneration,
      suggestionId, cardOwns ? this.cardBindingEpoch : "cursor", configuration]);
    if (owner !== this.gestureOwner) {
      const apply = effectiveSuggestionShortcut(configuration, "apply");
      const dismiss = effectiveSuggestionShortcut(configuration, "dismiss");
      this.gestureApply = typeof apply !== "string" && isModifierGesture(apply) ? new ModifierGestureRecognizer(apply) : undefined;
      this.gestureDismiss = typeof dismiss !== "string" && isModifierGesture(dismiss) ? new ModifierGestureRecognizer(dismiss) : undefined;
      this.gestureOwner = owner;
      if (wasHeld) {
        this.gestureAwaitingNeutral = this.gesturePressed.size > 0;
        return;
      }
    }
    const apply = this.gestureApply?.update(this.gesturePressed, event.timeStamp) === true;
    const dismiss = this.gestureDismiss?.update(this.gesturePressed, event.timeStamp) === true;
    if (!apply && !dismiss) return;
    this.resetModifierGestures();
    if (cardOwns) {
      const control = apply ? suggestionCardApplyControl(card) : suggestionCardDismissControl(card);
      if (control && !control.disabled && control.getAttribute("aria-disabled") !== "true") control.click();
    } else if (dismiss) {
      this.clearQuickApplyActivation();
    } else {
      const suggestion = presentation.snapshot.suggestions.find((candidate) => candidate.id === suggestionId &&
        candidate.sourceId === "document" && candidate.availableActions.includes("apply"));
      if (suggestion) {
        this.clearQuickApplyActivation();
        void presentation.actions.apply(suggestion.id).catch(() => undefined);
      }
    }
  };

  private readonly handleSuggestionActionKeyDown = (
    event: KeyboardEvent,
  ): void => {
    const presentation = livePresentation(
      this.view.state.field(presentationField, false),
    );
    const card = this.element;
    if (card && this.cardOwnsShortcutEvent(card, event)) {
      this.activateCardShortcut(card, event, presentation);
      return;
    }

    // Cursor Quick Apply owns only keystrokes directed at CodeMirror's editing
    // surface. Focused marks, Live Preview links, and editor widgets retain
    // their own keyboard behavior when no suggestion card owns the shortcut.
    if (event.target !== this.view.contentDOM) {
      return;
    }
    const suggestionId = presentation?.activeQuickApplySuggestionId;
    const configuration = presentation?.snapshot.interaction.quickApply;
    if (!presentation || !suggestionId || !configuration?.enabled || suggestionShortcutsConflict(configuration)) {
      return;
    }

    if (matchesSuggestionActionKey(event, effectiveSuggestionShortcut(configuration, "dismiss"))) {
      this.consumeSuggestionActionKey(event);
      this.clearQuickApplyActivation();
      return;
    }
    if (!matchesSuggestionActionKey(event, effectiveSuggestionShortcut(configuration, "apply"))) {
      return;
    }
    const suggestion = presentation.snapshot.suggestions.find((candidate) =>
      candidate.id === suggestionId &&
      candidate.sourceId === "document" &&
      candidate.availableActions.includes("apply")
    );
    if (!suggestion) {
      return;
    }

    this.consumeSuggestionActionKey(event);
    this.clearQuickApplyActivation();
    void presentation.actions.apply(suggestion.id).catch(() => undefined);
  };

  private cardOwnsShortcutEvent(
    card: HTMLElement,
    event: KeyboardEvent,
  ): boolean {
    const target = event.target;
    const ownerWindow = this.view.dom.ownerDocument.defaultView;
    return ownerWindow !== null &&
      target instanceof ownerWindow.Node &&
      (card.contains(target) || this.view.contentDOM.contains(target));
  }

  private activateCardShortcut(
    card: HTMLElement,
    event: KeyboardEvent,
    presentation: InstalledPresentation | undefined,
  ): void {
    if (!presentation) {
      return;
    }
    const configuration = presentation.snapshot.interaction.quickApply;
    if (suggestionShortcutsConflict(configuration)) return;
    const control = matchesSuggestionActionKey(event, effectiveSuggestionShortcut(configuration, "apply"))
      ? suggestionCardApplyControl(card)
      : matchesSuggestionActionKey(event, effectiveSuggestionShortcut(configuration, "dismiss"))
        ? suggestionCardDismissControl(card)
        : undefined;
    if (!control) {
      return;
    }

    this.consumeSuggestionActionKey(event);
    if (!control.disabled && control.getAttribute("aria-disabled") !== "true") {
      control.click();
    }
  }

  private consumeSuggestionActionKey(event: KeyboardEvent): void {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  private clearQuickApplyActivation(): void {
    const presentation = livePresentation(
      this.view.state.field(presentationField, false),
    );
    if (
      !presentation ||
      (
        presentation.activeQuickApplySuggestionId === undefined &&
        !presentation.canAutoActivateQuickApply
      )
    ) {
      return;
    }
    this.view.dispatch({ effects: clearQuickApplyActivationEffect.of(null) });
  }

  private syncQuickApplyTip(): void {
    const presentation = livePresentation(
      this.view.state.field(presentationField, false),
    );
    const suggestionId = presentation?.activeQuickApplySuggestionId;
    const configuration = presentation?.snapshot.interaction.quickApply;
    if (
      this.element ||
      !presentation ||
      !suggestionId ||
      !configuration?.enabled ||
      configuration.activationStyle !== "showTipAndHighlight"
    ) {
      this.closeQuickApplyTip();
      return;
    }
    const suggestion = presentation.snapshot.suggestions.find(
      (candidate) => candidate.id === suggestionId,
    );
    if (!suggestion) {
      this.closeQuickApplyTip();
      return;
    }
    const cursor = this.view.state.selection.main.head;
    const identity = [
      presentation.snapshot.presentationRevision,
      suggestionId,
      JSON.stringify(effectiveSuggestionShortcut(configuration, "apply")),
      cursor,
    ].join(":");
    if (this.quickApplyTipIdentity === identity && this.quickApplyTip) {
      return;
    }

    this.closeQuickApplyTip();
    const binding = effectiveSuggestionShortcut(configuration, "apply");
    const label = suggestionActionKeyLabel(binding);
    const instruction = typeof binding !== "string" && isModifierGesture(binding)
      ? binding.kind === "modifierChord" ? `Hold ${label}, then release to apply` : `${label} to apply`
      : `Press ${label} to apply`;
    const tip = this.view.dom.ownerDocument.body.createDiv({
      cls: ["refine-quick-apply-tip", "refine-quick-apply-tip--measuring"],
      text: suggestionShortcutsConflict(configuration)
        ? "Apply and dismiss shortcuts conflict. Choose different shortcuts in Refine."
        : instruction,
      attr: { "aria-hidden": "true" },
    });
    this.quickApplyTip = tip;
    this.quickApplyTipIdentity = identity;
    const target = quickApplyTipTarget(suggestion, cursor);
    const reference = this.rangeReference({
      suggestion,
      from: target.location,
      to: target.location + target.length,
    });
    this.quickApplyTipCleanup = autoUpdate(reference, tip, () => {
      void this.positionQuickApplyTip(reference, tip);
    });
  }

  private closeQuickApplyTip(): void {
    this.quickApplyTipCleanup?.();
    this.quickApplyTipCleanup = undefined;
    this.quickApplyTip?.remove();
    this.quickApplyTip = undefined;
    this.quickApplyTipIdentity = undefined;
  }

  private async positionQuickApplyTip(
    reference: ReferenceElement,
    tip: HTMLElement,
  ): Promise<void> {
    // `autoUpdate` may already have queued one last measurement when the
    // presentation or editor is torn down. Avoid asking CodeMirror for DOM
    // geometry after that reference stops belonging to this popover.
    if (this.quickApplyTip !== tip) {
      return;
    }
    const { x, y, placement } = await computePosition(reference, tip, {
      strategy: "fixed",
      placement: "bottom-end",
      middleware: [
        offset(suggestionCardGapPx),
        flip({
          padding: suggestionCardViewportGutterPx,
          fallbackPlacements: ["top-end"],
        }),
        shift({ padding: suggestionCardViewportGutterPx }),
      ],
    });
    if (this.quickApplyTip !== tip) {
      return;
    }
    const ownerWindow = this.view.dom.ownerDocument.defaultView;
    tip.style.left = `${roundByDevicePixelRatio(x, ownerWindow)}px`;
    tip.style.top = `${roundByDevicePixelRatio(y, ownerWindow)}px`;
    tip.classList.remove("refine-quick-apply-tip--measuring");
    tip.dataset.refinePlacement = placement;
  }

  private readonly handleMouseDown = (event: MouseEvent): void => {
    this.primaryPointerDownInEditor = event.button === 0;
    this.selectionStartedOnSuggestion = false;
    if (this.primaryPointerDownInEditor) {
      // Keep hover gated until a later button-free pointer move so a quick
      // click cannot become a delayed card after mouseup.
      this.suppressHoverUntilMove = true;
      this.clearQuickApplyActivation();
    }
    this.close(false);
    if (
      event.button !== 0 ||
      event.detail > 1 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }

    const hit = this.suggestionHit(event);
    if (!hit) {
      return;
    }
    this.selectionStartedOnSuggestion = true;
  };

  private readonly handleMouseMove = (event: MouseEvent): void => {
    if ((event.buttons & 1) !== 0) {
      // The press may have started outside the editor, so derive this state
      // from every captured move rather than relying only on mousedown.
      this.primaryPointerDownInEditor = true;
      this.suppressHoverUntilMove = true;
      this.cancelPendingHover();
      return;
    }
    this.primaryPointerDownInEditor = false;
    this.selectionStartedOnSuggestion = false;
    this.suppressHoverUntilMove = false;
    if (
      this.cardMode === "manual" ||
      this.cardEngaged ||
      this.cardContainsFocus()
    ) {
      return;
    }

    const match = this.hoverMatch(event);
    if (!match) {
      this.cancelPendingHover();
      if (this.cardMode === "hover") {
        this.beginHoverClose(event, "card");
      }
      return;
    }
    this.clearQuickApplyActivation();
    if (
      this.cardMode === "hover" &&
      this.element &&
      this.element.dataset.refineSuggestionId === match.suggestion.id &&
      this.cardMatch?.suggestion.sourceId === match.suggestion.sourceId
    ) {
      this.cancelPendingHover();
      this.cancelHoverClose();
      if (
        this.cardMatch.from !== match.from ||
        this.cardMatch.to !== match.to
      ) {
        this.cardMatch = match;
        this.updateCardReference(
          this.rangeReference(match),
          this.element,
          "hover",
        );
      }
      this.hoverBridge = undefined;
      return;
    }
    this.scheduleHoverOpen(match);
  };

  private readonly handleDragStart = (event: DragEvent): void => {
    if (!this.selectionStartedOnSuggestion) {
      return;
    }
    const candidate = event.target as {
      closest?: (selector: string) => Element | null;
    } | null;
    if (candidate?.closest?.("a, [draggable='true']")) {
      // Live Preview link labels are draggable DOM links. Cancel only that
      // browser drag operation so CodeMirror can keep extending text selection.
      event.preventDefault();
    }
  };

  private readonly handleMouseUp = (): void => {
    this.primaryPointerDownInEditor = false;
    this.selectionStartedOnSuggestion = false;
  };

  private readonly handlePointerCancel = (): void => {
    this.primaryPointerDownInEditor = false;
    this.selectionStartedOnSuggestion = false;
    this.suppressHoverUntilMove = true;
    this.clearQuickApplyActivation();
    this.close(false);
  };

  private readonly handleClick = (event: MouseEvent): void => {
    if (event.detail !== 0) {
      return;
    }

    const hit = this.suggestionHit(event);
    if (!hit) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    const reference = hit.trigger ??
      (hit.match ? this.rangeReference(hit.match) : pointerReference(event));
    this.openCard(
      hit.suggestionId,
      reference,
      "manual",
      hit.trigger
        ? this.manualSuggestionTrigger(
            hit.trigger,
            hit.suggestionId,
            hit.match,
          )
        : undefined,
      hit.match,
    );
  };

  private suggestionHit(event: MouseEvent): SuggestionHit | undefined {
    const directTarget = suggestionTarget(event.target);
    const directSuggestionId = directTarget?.dataset.refineSuggestionId;
    if (directTarget && directSuggestionId) {
      const match = this.suggestionMatchForTarget(
        directTarget,
        directSuggestionId,
      );
      return match ? {
        suggestionId: directSuggestionId,
        match,
        trigger: directTarget,
      } : {
        suggestionId: directSuggestionId,
        trigger: directTarget,
      };
    }

    const match = this.hoverMatch(event);
    return match
      ? { suggestionId: match.suggestion.id, match }
      : undefined;
  }

  private suggestionMatchForTarget(
    target: HTMLElement,
    suggestionId: string,
  ): SuggestionRangeMatch | undefined {
    const presentation = livePresentation(
      this.view.state.field(presentationField, false),
    );
    const suggestion = presentation?.snapshot.suggestions.find(
      (candidate) => candidate.id === suggestionId,
    );
    if (!suggestion || suggestion.sourceId !== "document") {
      return undefined;
    }
    let position: number;
    try {
      position = this.view.posAtDOM(target, 0);
    } catch {
      return undefined;
    }
    const range = suggestion.highlightRanges.find(
      (candidate) => candidate.location === position,
    ) ?? suggestion.highlightRanges.find(
      (candidate) =>
        position >= candidate.location &&
        position <= candidate.location + candidate.length,
    );
    return range
      ? {
          suggestion,
          from: range.location,
          to: range.location + range.length,
        }
      : undefined;
  }

  private hoverMatch(event: MouseEvent): SuggestionRangeMatch | undefined {
    const presentation = livePresentation(
      this.view.state.field(presentationField, false),
    );
    const position = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (!presentation || position === null) {
      return undefined;
    }
    const directTarget = suggestionTarget(event.target);
    const coordinates = this.view.coordsAtPos(position);
    if (
      !directTarget &&
      coordinates &&
      (
        event.clientY < coordinates.top ||
        event.clientY > coordinates.bottom ||
        event.clientX < coordinates.left - this.view.defaultCharacterWidth ||
        event.clientX > coordinates.right + this.view.defaultCharacterWidth
      )
    ) {
      return undefined;
    }
    return suggestionAtPosition(
      presentation.snapshot,
      position,
      pointerSide(this.view, event.clientX, coordinates),
    );
  }

  private scheduleHoverOpen(match: SuggestionRangeMatch): void {
    const presentation = livePresentation(
      this.view.state.field(presentationField, false),
    );
    const ownerWindow = this.view.dom.ownerDocument.defaultView;
    if (!presentation || !ownerWindow || this.cardContainsFocus()) {
      return;
    }
    this.cancelPendingHover();
    const candidate: HoverCandidate = {
      match,
      lineage: {
        documentRevision: presentation.snapshot.documentRevision,
        checkGeneration: presentation.snapshot.checkGeneration,
      },
    };
    this.pendingHover = candidate;
    this.hoverOpenTimer = ownerWindow.setTimeout(() => {
      this.hoverOpenTimer = undefined;
      if (this.pendingHover !== candidate) {
        return;
      }
      const current = livePresentation(
        this.view.state.field(presentationField, false),
      );
      const currentMatch = current
        ? this.reconcileHoverCandidate(candidate, current)
        : undefined;
      if (
        !currentMatch ||
        this.primaryPointerDownInEditor ||
        this.suppressHoverUntilMove ||
        this.cardEngaged ||
        this.cardContainsFocus() ||
        this.cardMode === "manual"
      ) {
        this.pendingHover = undefined;
        return;
      }
      this.openCard(
        currentMatch.suggestion.id,
        this.rangeReference(currentMatch),
        "hover",
        undefined,
        currentMatch,
      );
    }, suggestionHoverOpenDelayMs);
  }

  private reconcileHoverCandidate(
    candidate: HoverCandidate,
    presentation: InstalledPresentation,
  ): SuggestionRangeMatch | undefined {
    if (
      !isSuggestionBearingPresentation(presentation.snapshot) ||
      !samePresentationLineage(candidate.lineage, presentation.snapshot)
    ) {
      return undefined;
    }
    const suggestion = presentation.snapshot.suggestions.find(
      (current) =>
        current.id === candidate.match.suggestion.id &&
        current.sourceId === candidate.match.suggestion.sourceId,
    );
    return suggestion
      ? replacementSuggestionMatch(
          candidate.match,
          suggestion,
          this.view.state.doc.length,
        )
      : undefined;
  }

  private cancelPendingHover(): void {
    const ownerWindow = this.view.dom.ownerDocument.defaultView;
    if (this.hoverOpenTimer !== undefined) {
      ownerWindow?.clearTimeout(this.hoverOpenTimer);
    }
    this.hoverOpenTimer = undefined;
    this.pendingHover = undefined;
  }

  private beginHoverClose(
    event: Pick<MouseEvent, "clientX" | "clientY">,
    target: HoverBridge["target"],
  ): void {
    if (this.cardMode !== "hover" || this.cardEngaged) {
      return;
    }
    const origin = { x: event.clientX, y: event.clientY };
    this.hoverBridge = { origin, previous: origin, target };
    this.scheduleHoverClose(true);
  }

  private scheduleHoverClose(reset = false): void {
    if (!this.canCloseHoverCard()) {
      return;
    }
    const ownerWindow = this.view.dom.ownerDocument.defaultView;
    if (!ownerWindow || (this.hoverCloseTimer !== undefined && !reset)) {
      return;
    }
    this.cancelHoverClose();
    this.hoverCloseTimer = ownerWindow.setTimeout(() => {
      this.hoverCloseTimer = undefined;
      if (this.canCloseHoverCard()) {
        this.close();
      }
    }, suggestionHoverCloseDelayMs);
  }

  private cancelHoverClose(): void {
    if (this.hoverCloseTimer !== undefined) {
      this.view.dom.ownerDocument.defaultView?.clearTimeout(this.hoverCloseTimer);
    }
    this.hoverCloseTimer = undefined;
  }

  private canCloseHoverCard(): boolean {
    return (
      this.cardMode === "hover" &&
      !this.cardEngaged &&
      !this.pointerInsideCard &&
      !this.cardContainsFocus()
    );
  }

  private cardContainsFocus(): boolean {
    return this.element?.contains(this.view.dom.ownerDocument.activeElement) === true;
  }

  private rangeReference(match: SuggestionRangeMatch): VirtualElement {
    return {
      contextElement: this.view.contentDOM,
      getBoundingClientRect: () => {
        const documentLength = this.view.state.doc.length;
        if (
          match.from < 0 ||
          match.to < match.from ||
          match.to > documentLength
        ) {
          return zeroClientRect();
        }
        let coordinates: ReturnType<EditorView["coordsAtPos"]>;
        try {
          // Browser-backed Obsidian provides Range geometry. Returning a
          // neutral rect keeps presentation teardown and non-layout DOMs
          // (including jsdom) fail-closed without affecting the action path.
          coordinates = this.view.coordsAtPos(match.to, -1) ??
            this.view.coordsAtPos(match.from, 1);
        } catch {
          return zeroClientRect();
        }
        if (!coordinates) {
          return zeroClientRect();
        }
        const right = Math.max(coordinates.left, coordinates.right);
        return clientRect(
          right,
          coordinates.top,
          0,
          Math.max(0, coordinates.bottom - coordinates.top),
        );
      },
    };
  }

  private readonly handleEditorMouseLeave = (event: MouseEvent): void => {
    this.cancelPendingHover();
    if (
      this.cardMode === "hover" &&
      this.element &&
      event.relatedTarget instanceof Node &&
      this.element.contains(event.relatedTarget)
    ) {
      this.pointerInsideCard = true;
      this.cancelHoverClose();
      return;
    }
    this.pointerInsideCard = false;
    this.beginHoverClose(event, "card");
  };

  private readonly handleCardMouseEnter = (): void => {
    this.pointerInsideCard = true;
    this.hoverBridge = undefined;
    this.cancelHoverClose();
  };

  private readonly handleCardMouseLeave = (event: MouseEvent): void => {
    this.pointerInsideCard = false;
    this.beginHoverClose(event, "suggestion");
  };

  private readonly handleCardFocusIn = (): void => {
    this.hoverBridge = undefined;
    this.cancelPendingHover();
    this.cancelHoverClose();
  };

  private readonly handleCardFocusOut = (event: FocusEvent): void => {
    if (
      this.element &&
      event.relatedTarget instanceof Node &&
      this.element.contains(event.relatedTarget)
    ) {
      return;
    }
    this.scheduleHoverClose(true);
  };

  private readonly handleDocumentMouseMove = (event: MouseEvent): void => {
    if (this.cardMode !== "hover" || this.cardEngaged || !this.element) {
      return;
    }
    const target = event.target;
    if (target instanceof Node && this.element.contains(target)) {
      this.pointerInsideCard = true;
      this.hoverBridge = undefined;
      this.cancelHoverClose();
      return;
    }
    this.pointerInsideCard = false;
    if (target instanceof Node && this.view.contentDOM.contains(target)) {
      return;
    }
    if (!this.hoverBridge) {
      this.scheduleHoverClose();
      return;
    }
    const point = { x: event.clientX, y: event.clientY };
    const bridge = this.hoverBridge;
    const targetBounds = bridge.target === "card"
      ? this.element.getBoundingClientRect()
      : this.hoverReference?.getBoundingClientRect();
    const safelyBridging = targetBounds && pointerWithinSafeBridge(
      point,
      bridge.previous,
      bridge.origin,
      targetBounds,
    );
    bridge.previous = point;
    this.scheduleHoverClose(Boolean(safelyBridging));
  };

  private readonly handleEngagedOutsideMouseDown = (event: MouseEvent): void => {
    if (
      !this.cardEngaged ||
      !this.element ||
      !(event.target instanceof Node) ||
      this.element.contains(event.target)
    ) {
      return;
    }
    this.close();
  };
}

export function suggestionOwnsFocus(view: EditorView, target: Element): boolean {
  return view.plugin(presentationInteraction)?.ownsFocus(target) === true;
}

const presentationInteraction = ViewPlugin.fromClass(
  PresentationInteractionController,
  {
    eventHandlers: {
      keydown(event): boolean {
        if (
          event.key === "Escape" &&
          this.hasCard
        ) {
          event.preventDefault();
          this.dismiss();
          return true;
        }
        if (event.key !== "Enter" && event.key !== " ") {
          return false;
        }
        const target = suggestionTarget(event.target);
        const suggestionId = target?.dataset.refineSuggestionId;
        if (!target || !suggestionId) {
          return false;
        }
        event.preventDefault();
        this.open(target, suggestionId);
        return true;
      },
    },
  },
);

export function refinePresentationExtension(_ownerDocument: Document): Extension {
  return [
    presentationField,
    presentationInteraction,
  ];
}

export function installPresentation(
  view: EditorView,
  snapshot: PresentationSnapshot,
  actions: SuggestionActions,
  renderExplanation: ExplanationRenderer = plainExplanationRenderer,
): void {
  view.dispatch({
    effects: replacePresentation.of({
      type: "live",
      snapshot,
      actions,
      renderExplanation,
    }),
  });
}

export function clearPresentation(view: EditorView): void {
  view.dispatch({ effects: replacePresentation.of(undefined) });
}

export function clearLivePresentationPreservingProvisional(
  view: EditorView,
): void {
  view.dispatch({ effects: clearLivePresentationEffect.of(null) });
}

function replacementSuggestionMatch(
  previous: Pick<SuggestionRangeMatch, "from" | "to">,
  suggestion: PresentedSuggestion,
  documentLength: number,
): SuggestionRangeMatch | undefined {
  const validRanges = suggestion.highlightRanges.filter(
    ({ location, length }) =>
      location >= 0 && length >= 0 && location + length <= documentLength,
  );
  const exact = validRanges.find(
    ({ location, length }) =>
      location === previous.from && location + length === previous.to,
  );
  const range = exact ?? [...validRanges].sort((left, right) => {
    const distance = distanceFromRange(previous.from, left) -
      distanceFromRange(previous.from, right);
    return distance !== 0
      ? distance
      : left.length !== right.length
        ? left.length - right.length
        : left.location - right.location;
  })[0];
  return range
    ? {
        suggestion,
        from: range.location,
        to: range.location + range.length,
      }
    : undefined;
}

function isSuggestionBearingPresentation(
  snapshot: PresentationSnapshot,
): boolean {
  return snapshot.state.type === "checking" || snapshot.state.type === "complete";
}

function samePresentationLineage(
  left: PresentationLineage,
  right: PresentationLineage,
): boolean {
  return left.documentRevision === right.documentRevision &&
    left.checkGeneration === right.checkGeneration;
}

function pointerSide(
  view: EditorView,
  pointerX: number,
  coordinates: { readonly left: number; readonly right: number } | null,
): -1 | 1 {
  if (!coordinates) {
    return 1;
  }
  const before = pointerX < (coordinates.left + coordinates.right) / 2;
  const leftToRight = view.textDirection === Direction.LTR;
  return before
    ? leftToRight ? -1 : 1
    : leftToRight ? 1 : -1;
}

function quickApplyTipTarget(
  suggestion: PresentedSuggestion,
  cursor: number,
): { readonly location: number; readonly length: number } {
  return [...suggestion.highlightRanges].sort((left, right) => {
    const distance = distanceFromRange(cursor, left) -
      distanceFromRange(cursor, right);
    if (distance !== 0) {
      return distance;
    }
    if (left.length !== right.length) {
      return left.length - right.length;
    }
    return left.location - right.location;
  })[0] ?? { location: cursor, length: 0 };
}

function distanceFromRange(
  cursor: number,
  range: { readonly location: number; readonly length: number },
): number {
  const end = range.location + range.length;
  return cursor < range.location
    ? range.location - cursor
    : cursor > end
      ? cursor - end
      : 0;
}

function pointerReference(point: Pick<MouseEvent, "clientX" | "clientY">): VirtualElement {
  const bounds = clientRect(point.clientX, point.clientY, 0, 0);
  return { getBoundingClientRect: () => bounds };
}

function clientRect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return new DOMRect(left, top, width, height);
}

function zeroClientRect(): DOMRect {
  return clientRect(0, 0, 0, 0);
}

function roundByDevicePixelRatio(value: number, ownerWindow: Window | null): number {
  const ratio = ownerWindow?.devicePixelRatio || 1;
  return Math.round(value * ratio) / ratio;
}

function pointerWithinSafeBridge(
  point: PointerPoint,
  previous: PointerPoint,
  origin: PointerPoint,
  target: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
): boolean {
  const expanded = {
    left: target.left - suggestionHoverBridgeBufferPx,
    right: target.right + suggestionHoverBridgeBufferPx,
    top: target.top - suggestionHoverBridgeBufferPx,
    bottom: target.bottom + suggestionHoverBridgeBufferPx,
  };
  if (pointInsideRect(point, expanded)) {
    return true;
  }
  const [edgeStart, edgeEnd] = bridgeTargetEdge(origin, expanded);
  return pointInsideTriangle(point, origin, edgeStart, edgeEnd) &&
    distanceToRect(point, expanded) <= distanceToRect(previous, expanded) + 0.5;
}

function bridgeTargetEdge(
  origin: PointerPoint,
  target: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
): readonly [PointerPoint, PointerPoint] {
  if (origin.y >= target.bottom) {
    return [
      { x: target.left, y: target.bottom },
      { x: target.right, y: target.bottom },
    ];
  }
  if (origin.y <= target.top) {
    return [
      { x: target.left, y: target.top },
      { x: target.right, y: target.top },
    ];
  }
  if (origin.x <= target.left) {
    return [
      { x: target.left, y: target.top },
      { x: target.left, y: target.bottom },
    ];
  }
  return [
    { x: target.right, y: target.top },
    { x: target.right, y: target.bottom },
  ];
}

function pointInsideRect(
  point: PointerPoint,
  rect: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
): boolean {
  return point.x >= rect.left && point.x <= rect.right &&
    point.y >= rect.top && point.y <= rect.bottom;
}

function pointInsideTriangle(
  point: PointerPoint,
  first: PointerPoint,
  second: PointerPoint,
  third: PointerPoint,
): boolean {
  const firstSign = triangleSign(point, first, second);
  const secondSign = triangleSign(point, second, third);
  const thirdSign = triangleSign(point, third, first);
  const hasNegative = firstSign < 0 || secondSign < 0 || thirdSign < 0;
  const hasPositive = firstSign > 0 || secondSign > 0 || thirdSign > 0;
  return !(hasNegative && hasPositive);
}

function triangleSign(
  point: PointerPoint,
  first: PointerPoint,
  second: PointerPoint,
): number {
  return (point.x - second.x) * (first.y - second.y) -
    (first.x - second.x) * (point.y - second.y);
}

function distanceToRect(
  point: PointerPoint,
  rect: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
): number {
  const deltaX = Math.max(rect.left - point.x, 0, point.x - rect.right);
  const deltaY = Math.max(rect.top - point.y, 0, point.y - rect.bottom);
  return Math.hypot(deltaX, deltaY);
}

function suggestionAtPosition(
  snapshot: PresentationSnapshot,
  position: number,
  side: -1 | 1,
): SuggestionRangeMatch | undefined {
  return snapshot.suggestions
    .filter((suggestion) => suggestion.sourceId === "document")
    .flatMap((suggestion) =>
      suggestion.highlightRanges.map((range) => ({
        suggestion,
        from: range.location,
        to: range.location + range.length,
      })),
    )
    .filter(({ from, to }) => {
      if (from === to) {
        return position === from;
      }
      return (
        position >= from &&
        position <= to &&
        !(position === from && side < 0) &&
        !(position === to && side > 0)
      );
    })
    .sort(compareSuggestionMatches)[0];
}

function compareSuggestionMatches(
  left: SuggestionRangeMatch,
  right: SuggestionRangeMatch,
): number {
  // Highlight fragments are independent hover targets. Their enclosing
  // suggestion may carry a sentence- or paragraph-wide diff and Apply group,
  // so the envelope of every fragment is not a presentation scope.
  const fragmentLength = (left.to - left.from) - (right.to - right.from);
  if (fragmentLength !== 0) {
    return fragmentLength;
  }
  const kind = suggestionKindRank(left.suggestion.kind) -
    suggestionKindRank(right.suggestion.kind);
  if (kind !== 0) {
    return kind;
  }
  return left.suggestion.id < right.suggestion.id
    ? -1
    : left.suggestion.id > right.suggestion.id
      ? 1
      : 0;
}

function suggestionKindRank(kind: PresentedSuggestion["kind"]): number {
  return kind === "grammar" ? 0 : 1;
}

function buildDecorations(
  document: Text,
  snapshot: PresentationSnapshot,
  activeQuickApplySuggestionId?: string,
): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const suggestion of snapshot.suggestions) {
    if (suggestion.sourceId !== "document") {
      continue;
    }
    for (const range of suggestion.highlightRanges) {
      const style = snapshot.appearance.highlight.style;
      const color = suggestionColor(snapshot.appearance, suggestion.kind);
      const originalFrom = range.location;
      const originalTo = originalFrom + range.length;
      if (originalFrom < 0 || originalTo < originalFrom || originalTo > document.length) {
        continue;
      }
      const { from, to } = displayedGraphemeRange(
        originalFrom,
        originalTo,
        range.length === 0 ? [] : displayGraphemeBoundaries(document),
      );
      const isQuickApplyActive =
        suggestion.id === activeQuickApplySuggestionId;
      if (range.length === 0) {
        ranges.push(
          Decoration.widget({
            side: 1,
            widget: new InsertionAnchorWidget(
              suggestion.id,
              style,
              color,
              isQuickApplyActive,
            ),
          }).range(from),
        );
      } else {
        ranges.push(
          Decoration.mark({
            attributes: {
              "aria-label": "Refine writing suggestion",
              "data-refine-suggestion-id": suggestion.id,
              role: "button",
              style: [
                "--no-tooltip: true",
                `--refine-suggestion-color: ${color}`,
              ].join("; "),
              tabindex: "0",
            },
            class: [
              "refine-suggestion",
              `refine-suggestion--${style}`,
              isQuickApplyActive
                ? "refine-suggestion--quick-apply-active"
                : "",
            ].filter(Boolean).join(" "),
            inclusive: false,
          }).range(from, to),
        );
      }
    }
  }
  return Decoration.set(ranges, true);
}

function buildProvisionalDecorations(
  document: Text,
  suggestions: readonly ProvisionalSuggestion[],
): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const suggestion of suggestions) {
    for (const range of suggestion.highlightRanges) {
      const originalFrom = range.location;
      const originalTo = originalFrom + range.length;
      if (originalFrom < 0 || originalTo < originalFrom || originalTo > document.length) {
        continue;
      }
      const { from, to } = displayedGraphemeRange(
        originalFrom,
        originalTo,
        range.length === 0 ? [] : displayGraphemeBoundaries(document),
      );
      if (range.length === 0) {
        ranges.push(
          Decoration.widget({
            side: 1,
            widget: new InsertionAnchorWidget(
              undefined,
              suggestion.style,
              suggestion.color,
            ),
          }).range(from),
        );
      } else {
        ranges.push(
          Decoration.mark({
            attributes: {
              style: [
                "--no-tooltip: true",
                `--refine-suggestion-color: ${suggestion.color}`,
              ].join("; "),
            },
            class:
              `refine-suggestion refine-suggestion--${suggestion.style} ` +
              "refine-suggestion--provisional",
            inclusive: false,
          }).range(from, to),
        );
      }
    }
  }
  return Decoration.set(ranges, true);
}

function displayGraphemeBoundaries(document: Text): readonly number[] {
  const cached = graphemeBoundaryCache.get(document);
  if (cached !== undefined) {
    return cached;
  }
  const boundaries = [...graphemeBoundaries(document.toString())].sort(
    (left, right) => left - right,
  );
  graphemeBoundaryCache.set(document, boundaries);
  return boundaries;
}

function displayedGraphemeRange(
  from: number,
  to: number,
  boundaries: readonly number[],
): { readonly from: number; readonly to: number } {
  if (from === to) {
    return { from, to };
  }
  const fromIndex = lowerBoundBoundaryIndex(boundaries, from);
  const displayedFrom = boundaries[fromIndex] === from
    ? from
    : boundaries[fromIndex - 1] ?? 0;
  const toIndex = lowerBoundBoundaryIndex(boundaries, to);
  const displayedTo = boundaries[toIndex] ?? boundaries.at(-1) ?? to;
  return { from: displayedFrom, to: displayedTo };
}

function lowerBoundBoundaryIndex(
  boundaries: readonly number[],
  target: number,
): number {
  let lower = 0;
  let upper = boundaries.length;
  while (lower < upper) {
    const middle = lower + Math.floor((upper - lower) / 2);
    if ((boundaries[middle] ?? Number.POSITIVE_INFINITY) < target) {
      lower = middle + 1;
    } else {
      upper = middle;
    }
  }
  return lower;
}

function suggestionColor(
  appearance: PresentationAppearance,
  kind: PresentedSuggestion["kind"],
): string {
  return kind === "grammar"
    ? appearance.highlight.grammarColor
    : appearance.highlight.fluencyColor;
}

function suggestionTarget(target: EventTarget | null): HTMLElement | undefined {
  const candidate = target as { closest?: (selector: string) => Element | null } | null;
  return (candidate?.closest?.("[data-refine-suggestion-id]") as HTMLElement | null) ??
    undefined;
}
