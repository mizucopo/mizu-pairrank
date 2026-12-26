import { getVersion } from "@tauri-apps/api/app";
import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { api } from "./lib/api.js";
import { localizeUpdateError } from "./lib/backend-i18n.js";
import {
  getLanguagePreference,
  getLocale,
  initializeLanguage,
  isLanguagePreference,
  setLanguagePreference,
  t,
} from "./lib/i18n.js";
import { AppController, answers } from "./lib/controller.js";
import type { AppState, Modal } from "./lib/controller.js";
import type { AppApi, SearchProvider } from "./lib/types.js";
import { startUpdater } from "./lib/updater.js";
import { mountGui } from "./lib/tauri-gui.js";
import { destructiveConfirmation, mountHints, renderApp, settingsView } from "./lib/view.js";

function draftField(value: string | undefined): value is keyof AppState["drafts"] {
  return (
    value === "name" ||
    value === "items" ||
    value === "query" ||
    value === "braveKey" ||
    value === "openaiKey"
  );
}
function searchProvider(value: string | undefined): SearchProvider | null {
  return value === "brave" || value === "openai" ? value : null;
}
export function mountApp(
  root: HTMLElement,
  backend: AppApi,
  assetUrl = convertFileSrc,
): AppController {
  initializeLanguage();
  root.tabIndex = -1;
  const appVersion = isTauri() ? getVersion().catch(() => null) : null;
  let refreshUpdater: (() => void) | undefined;
  const controller = new AppController(backend, render, (status) => {
    if (isTauri()) void invoke("settings_write_status", { status }).catch(() => {});
  });
  // Keep the shared dialog mounted across edits so its native focus and scroll survive.
  const surface = document.createElement("div");
  surface.className = "app-content";
  root.replaceChildren(surface);
  const settings = document.createElement("div");
  settings.className = "gui-sections settings-grid";
  const gui = mountGui({
    main: root,
    header: document.createElement("header"),
    settings,
    version: "",
    translate: t,
  });
  const gear = gui.settingsButton!;
  const panel = gui.settingsDialog!;
  const close = panel.querySelector<HTMLButtonElement>(".gui-close")!;
  const version = panel.querySelector<HTMLElement>(".gui-version")!;
  version.hidden = true;
  gear.dataset.view = "settings";
  // The shared button calls showModal on click. Attach it within our delegated event tree first.
  gear.addEventListener("click", () => root.append(panel), true);
  panel.addEventListener("cancel", (event) => {
    if (close.disabled) event.preventDefault();
  });
  panel.addEventListener("close", () => {
    if (!panel.open) controller.closeSettings();
  });
  function syncSettings(): void {
    const state = controller.state;
    const header = surface.querySelector(".page-header");
    const title = t("設定");
    gear.setAttribute("aria-label", title);
    gear.title = title;
    gear.disabled = state.busy && state.readPending !== "settings";
    header?.append(gear);
    if (state.view !== "settings" || state.modal) {
      if (panel.open) panel.close();
      panel.remove();
      settings.replaceChildren();
      return;
    }
    const top = panel.scrollTop;
    if (!panel.isConnected) root.append(panel);
    panel.setAttribute("aria-label", title);
    panel.setAttribute("aria-busy", String(state.busy));
    panel.querySelector(".gui-title")!.textContent = title;
    close.setAttribute("aria-label", t("設定を閉じる"));
    close.disabled = gear.disabled;
    settings.innerHTML = settingsView(state);
    if (!panel.open) panel.showModal();
    panel.scrollTop = top;
  }
  type ButtonFocus = {
    key: string;
    listId: number | null;
    modal: Modal;
    index: number;
  };
  let modalOpener: ButtonFocus | null = null;
  let pendingButtonFocus: ButtonFocus | null = null;
  let pendingFieldFocus: {
    key: string;
    listId: number | null;
    dialog: boolean;
    selection: readonly [number | null, number | null] | null;
  } | null = null;
  let renderedListId: number | null = null;
  let renderedModal: Modal = null;
  let prompt: HTMLDialogElement | null = null;
  let tagConfirmation: HTMLDialogElement | undefined;
  let restoreModalFocus = false;

  function syncPrompt(): void {
    const state = controller.state;
    const modal = state.modal;
    if (prompt && renderedModal === modal) return;
    prompt?.close();
    prompt = null;
    if (!modal || state.busy) return;

    const confirmation = destructiveConfirmation(state);
    if (confirmation) {
      prompt = gui.confirm({
        ...confirmation,
        danger: true,
        onConfirm() {
          if (state.modal !== modal) return;
          prompt = null;
          if (modal.kind === "reset-comparisons") void controller.resetComparisons();
          else void controller.confirmDelete();
        },
      });
      if (state.error) {
        const error = document.createElement("p");
        error.className = "error";
        error.setAttribute("role", "alert");
        error.textContent = state.error;
        prompt.querySelector("footer")!.before(error);
      }
    } else if (modal.kind === "bulk-image" && state.bulkRun) {
      prompt = gui.notify({
        title: t("未登録画像を一括登録"),
        message: [state.notice, state.error].filter(Boolean).join(" "),
      });
    } else return;

    const dialog = prompt;
    // The shared component closes before onConfirm. Only a dismissal of the
    // current dialog should cancel the controller's pending operation.
    dialog.addEventListener("close", () => {
      queueMicrotask(() => {
        if (prompt !== dialog) return;
        prompt = null;
        controller.closeModal();
      });
    });
  }
  function buttonKey(button: HTMLButtonElement): string {
    // Keep focus when one logical control changes action after an async read.
    if (button.dataset.focus) return JSON.stringify(["focus", button.dataset.focus]);
    const { action, view, answer, id, provider } = button.dataset;
    return JSON.stringify([
      action,
      view,
      answer,
      id,
      provider,
      button.form?.dataset.form,
      button.form?.dataset.provider,
    ]);
  }
  function matchingButtons(key: string): HTMLButtonElement[] {
    return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).filter(
      (button) => buttonKey(button) === key,
    );
  }
  function listActionsTrigger(): HTMLButtonElement | null {
    return root.querySelector<HTMLButtonElement>('.list-link[aria-expanded="true"]');
  }
  function rememberButton(button: HTMLButtonElement): ButtonFocus {
    // The menu disappears on each render. Keep the row as the focus target.
    if (button.closest("#list-actions")) button = listActionsTrigger() ?? button;
    const key = buttonKey(button);
    const isGlobal =
      button.closest(".sidebar") ||
      button.dataset.action === "create-list" ||
      button.closest(".settings-card") !== null;
    return {
      key,
      listId: isGlobal ? null : renderedListId,
      modal: button.closest("dialog") ? renderedModal : null,
      index: matchingButtons(key).indexOf(button),
    };
  }
  function restoreButton(target: ButtonFocus | null): void {
    let button: HTMLButtonElement | undefined;
    if (
      target &&
      target.modal === controller.state.modal &&
      (target.listId === null || target.listId === controller.state.active?.id)
    ) {
      const matches = matchingButtons(target.key);
      button = matches[target.index] ?? matches.find((candidate) => candidate.closest(".tabs"));
    }
    if (button && !button.disabled) button.focus({ preventScroll: true });
    else {
      const fallback =
        root.querySelector<HTMLElement>('dialog [data-action="close-modal"]') ?? root;
      fallback.focus({ preventScroll: true });
    }
  }
  async function openModal(modal: Exclude<Modal, null>, button: HTMLButtonElement): Promise<void> {
    if (controller.state.busy && controller.state.readPending !== "settings") return;
    modalOpener = rememberButton(button);
    restoreModalFocus = false;
    await controller.openModal(modal);
  }
  function render(): void {
    // A late settings update must not mount a fresh editor above its confirmation.
    if (tagConfirmation?.open) {
      if (renderedModal === controller.state.modal) return;
      tagConfirmation.close();
    }
    tagConfirmation = undefined;
    document.documentElement.lang = getLocale();
    const lists = root.querySelector<HTMLElement>(".lists");
    const listScroll = { top: lists?.scrollTop ?? 0, left: lists?.scrollLeft ?? 0 };
    const tagEditor = root.querySelector<HTMLElement>(".tag-editor-list");
    const tagScroll = { top: tagEditor?.scrollTop ?? 0, left: tagEditor?.scrollLeft ?? 0 };
    const tagModal = renderedModal;
    const tagListId = renderedListId;
    const focus = document.activeElement;
    if (!pendingButtonFocus && focus instanceof HTMLButtonElement && root.contains(focus)) {
      pendingButtonFocus = rememberButton(focus);
      pendingFieldFocus = null;
    }
    const focusKey = focus instanceof HTMLElement ? focus.dataset.focus : undefined;
    if (!pendingButtonFocus && focusKey && root.contains(focus)) {
      pendingFieldFocus = {
        key: focusKey,
        listId: [
          "app-language",
          "braveKey",
          "openaiKey",
          "openaiModel",
          "openai-auth-mode",
        ].includes(focusKey)
          ? null
          : renderedListId,
        dialog: Boolean(focus?.closest("dialog")),
        selection:
          (focus instanceof HTMLInputElement || focus instanceof HTMLTextAreaElement) &&
          focus.selectionStart !== null &&
          focus.selectionEnd !== null
            ? [focus.selectionStart, focus.selectionEnd]
            : null,
      };
    }
    surface.innerHTML = renderApp(controller.state, (path) =>
      assetUrl(
        path,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/.test(path)
          ? "pairrank-image"
          : "asset",
      ),
    );
    syncSettings();
    mountHints(root);
    // Keep a partially entered password editable across renders, without ever
    // interpolating a secret into HTML or reading a saved key back from the OS.
    for (const field of ["braveKey", "openaiKey"] as const) {
      const input = root.querySelector<HTMLInputElement>(`#${field}`);
      if (!input) continue;
      input.value =
        focus instanceof HTMLInputElement && focus.id === field
          ? focus.value
          : controller.state.drafts[field];
      // A focused field can still contain typed text after auto-save clears the draft.
      if (input.value) input.dataset.hadValue = "true";
    }
    const languageSelect = root.querySelector<HTMLSelectElement>("#app-language");
    if (languageSelect) languageSelect.value = getLanguagePreference();
    const models = settings.querySelector<HTMLSelectElement>("#openaiModel");
    if (models) {
      const selected = controller.state.drafts.openaiModel;
      models.value = [...models.options].some((option) => option.value === selected)
        ? selected
        : "";
    }
    syncPrompt();
    if (renderedModal && !controller.state.modal) restoreModalFocus = true;
    renderedListId = controller.state.active?.id ?? null;
    renderedModal = controller.state.modal;
    const dialog = surface.querySelector("dialog");
    if (prompt) {
      pendingButtonFocus = null;
      pendingFieldFocus = null;
    }
    if (dialog instanceof HTMLDialogElement) {
      if (pendingButtonFocus?.modal !== renderedModal) pendingButtonFocus = null;
      dialog.showModal();
      dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        controller.closeModal();
      });
    }
    if (!controller.state.busy && !restoreModalFocus && pendingFieldFocus) {
      const field = pendingFieldFocus;
      if (
        field.dialog === Boolean(dialog || panel.open) &&
        (field.listId === null || field.listId === controller.state.active?.id)
      ) {
        const element = [...root.querySelectorAll<HTMLElement>("[data-focus]")].find(
          (entry) => entry.dataset.focus === field.key,
        );
        element?.focus({ preventScroll: true });
        if (
          field.selection &&
          (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
        ) {
          element.setSelectionRange(field.selection[0], field.selection[1]);
        }
      }
    }
    if (!controller.state.busy) pendingFieldFocus = null;
    if (!controller.state.busy) {
      if (!dialog && restoreModalFocus) {
        restoreButton(modalOpener);
        modalOpener = null;
        restoreModalFocus = false;
      } else if (pendingButtonFocus) {
        restoreButton(pendingButtonFocus);
      }
      pendingButtonFocus = null;
    }
    // Rendering replaces the clicked button. Keep shortcut events inside the app.
    if (!dialog && !prompt && !panel.open && !root.contains(document.activeElement)) {
      root.focus({ preventScroll: true });
    }
    const renderedLists = root.querySelector<HTMLElement>(".lists");
    if (renderedLists) {
      renderedLists.scrollTop = listScroll.top;
      renderedLists.scrollLeft = listScroll.left;
    }
    if (tagEditor && renderedModal === tagModal && renderedListId === tagListId) {
      const renderedTagEditor = root.querySelector<HTMLElement>(".tag-editor-list");
      if (renderedTagEditor) {
        renderedTagEditor.scrollTop = tagScroll.top;
        renderedTagEditor.scrollLeft = tagScroll.left;
      }
    }
    refreshUpdater?.();
  }
  root.addEventListener("input", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
    if (target instanceof HTMLInputElement && target.hasAttribute("data-tag-draft")) {
      controller.state.tagDraft = target.value;
      return;
    }
    if (target.id === "item-name-query") {
      if (!(event instanceof InputEvent && event.isComposing))
        controller.setItemFilters(target.value, controller.state.itemsMissingImagesOnly);
      return;
    }
    const field = target.dataset.draft;
    if (field === "braveKey" || field === "openaiKey") {
      if (!target.value && !target.dataset.hadValue) return;
      const provider = searchProvider(field.slice(0, -3));
      if (provider) controller.editSearchSetting(provider, target.value);
    } else if (draftField(field)) {
      controller.state.drafts[field] = target.value;
      refreshUpdater?.();
    }
  });
  root.addEventListener("compositionend", (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === "item-name-query")
      controller.setItemFilters(target.value, controller.state.itemsMissingImagesOnly);
  });
  root.addEventListener("change", (event) => {
    const target = event.target;
    if (target instanceof HTMLSelectElement && target.id === "app-language") {
      if (controller.state.busy || !isLanguagePreference(target.value)) return;
      const saved = setLanguagePreference(target.value);
      controller.state.error = saved
        ? ""
        : t("言語設定を保存できませんでした。この起動中のみ適用されます。");
      controller.state.notice = "";
      render();
    } else if (target instanceof HTMLInputElement && target.id === "items-missing-images-only") {
      controller.setItemFilters(controller.state.itemNameQuery, target.checked);
    } else if (target instanceof HTMLSelectElement && target.id === "search-provider") {
      if (controller.state.busy) return;
      const provider = searchProvider(target.value);
      if (!provider || !controller.availableBulkProviders().includes(provider)) return;
      controller.state.provider = provider;
      controller.state.error = "";
      render();
    } else if (target instanceof HTMLSelectElement && target.id === "bulk-provider") {
      if (controller.state.busy) return;
      controller.state.bulkProvider = searchProvider(target.value);
      render();
    } else if (target instanceof HTMLSelectElement && target.id === "openai-auth-mode") {
      if (controller.state.busy) return;
      if (target.value !== "api" && target.value !== "chatgpt") return;
      if (target.value === controller.state.openaiAuthMode) return;
      void controller.changeOpenAiAuthMode(target.value);
    } else if (target instanceof HTMLSelectElement && target.id === "openaiModel") {
      controller.editSearchSetting("model", target.value);
    } else if (target instanceof HTMLInputElement && target.dataset.tagId) {
      void controller.toggleItemTag(Number(target.dataset.tagId), target.checked);
    } else if (target instanceof HTMLInputElement && target.id === "export-include-images") {
      controller.setExportIncludeImages(target.checked);
    } else if (target instanceof HTMLSelectElement && target.id === "report-format") {
      if (target.value === "html" || target.value === "pdf" || target.value === "markdown")
        controller.setReportFormat(target.value);
    }
  });
  root.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (document.activeElement instanceof HTMLElement && document.activeElement.dataset.focus) {
      pendingButtonFocus = null;
    } else if (event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement) {
      pendingButtonFocus = rememberButton(event.submitter);
      pendingFieldFocus = null;
    }
    switch (form.dataset.form) {
      case "add-items":
        void controller.addItems();
        break;
      case "save-name":
        void controller.saveName();
        break;
      case "save-tag":
        void controller.saveTag();
        break;
      case "search-images":
        void controller.searchImages();
        break;
    }
  });
  function refreshAfterClose(): void {
    // Let the closing control restore focus or open its follow-up confirmation first.
    queueMicrotask(() => {
      if (root.isConnected) refreshUpdater?.();
    });
  }
  function closeListActions(): void {
    const trigger = listActionsTrigger();
    if (!trigger) return;
    trigger.setAttribute("aria-expanded", "false");
    root.querySelector<HTMLElement>("#list-actions")!.hidden = true;
    refreshAfterClose();
  }
  function openListActions(trigger: HTMLButtonElement, x: number, y: number): void {
    const actions = root.querySelector<HTMLElement>("#list-actions");
    if (!actions || trigger.disabled || controller.state.modal || panel.open) return;
    closeListActions();
    trigger.setAttribute("aria-expanded", "true");
    actions.hidden = false;
    actions.style.left =
      Math.max(4, Math.min(x, window.innerWidth - actions.offsetWidth - 4)) + "px";
    actions.style.top =
      Math.max(4, Math.min(y, window.innerHeight - actions.offsetHeight - 4)) + "px";
    actions.scrollTop = 0;
    actions.querySelector("button")?.focus({ preventScroll: true });
    refreshUpdater?.();
  }
  root.addEventListener("contextmenu", (event) => {
    const target = event.target;
    const trigger =
      target instanceof Element ? target.closest<HTMLButtonElement>(".list-link") : null;
    if (!trigger) {
      closeListActions();
      return;
    }
    event.preventDefault();
    openListActions(trigger, event.clientX, event.clientY);
  });
  root.addEventListener("focusin", (event) => {
    // WebKit can focus the root on pointer down, before the menu button receives its click.
    const target = event.target;
    if (target !== root && target instanceof Element && !target.closest("#list-actions"))
      closeListActions();
  });
  root.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest("button");
    const trigger = button?.closest("#list-actions") ? listActionsTrigger() : null;
    closeListActions();
    if (!(button instanceof HTMLButtonElement) || button.disabled) return;
    if (!(button.form && button.type === "submit")) {
      pendingButtonFocus = rememberButton(trigger ?? button);
      pendingFieldFocus = null;
    }
    const answer = answers.find((entry) => entry.value === button.dataset.answer);
    if (answer) {
      void controller.answer(answer.value);
      return;
    }
    const view = button.dataset.view;
    if (view === "settings") {
      pendingButtonFocus = null;
      panel.scrollTop = 0;
    }
    if (
      view === "items" ||
      view === "compare" ||
      view === "ranking" ||
      view === "tier" ||
      view === "settings"
    ) {
      void controller.navigate(view);
      return;
    }
    const id = Number(button.dataset.id);
    const provider = searchProvider(button.dataset.provider);
    switch (button.dataset.action) {
      case "clear-item-filters":
        controller.setItemFilters("", false);
        break;
      case "toggle-tag":
        controller.toggleTag(id);
        break;
      case "skip-comparison":
        void controller.skipComparison();
        break;
      case "undo-answer":
        void controller.undoAnswer();
        break;
      case "continue-comparison":
        void controller.startComparison();
        break;
      case "resume-skipped-comparisons":
        void controller.resumeSkippedComparisons();
        break;
      case "select-list":
        void controller.selectList(id);
        break;
      case "create-list":
        void openModal({ kind: "create-list" }, button);
        break;
      case "duplicate-list":
        if (trigger) void controller.duplicateList(Number(trigger.dataset.id));
        break;
      case "export-list":
      case "rename-list":
      case "delete-list":
      case "reset-comparisons":
        if (trigger)
          void openModal(
            { kind: button.dataset.action, listId: Number(trigger.dataset.id) },
            trigger,
          );
        break;
      case "export-report":
        if (controller.state.view === "ranking" || controller.state.view === "tier")
          void openModal({ kind: "export-report", view: controller.state.view }, button);
        break;
      case "confirm-report-export":
        void controller.exportReport();
        break;
      case "import-list":
        void openModal({ kind: "import-list" }, button);
        break;
      case "confirm-export":
        void controller.exportList();
        break;
      case "confirm-import":
        void controller.importList();
        break;
      case "rename-item":
        void openModal({ kind: "rename-item", itemId: id }, button);
        break;
      case "delete-item":
        void openModal({ kind: "delete-item", itemId: id }, button);
        break;
      case "image":
        void openModal({ kind: "image", itemId: id }, button);
        break;
      case "tags":
        void openModal({ kind: "tags", itemId: id }, button);
        break;
      case "manage-tags":
        void openModal({ kind: "tags" }, button);
        break;
      case "edit-tag":
        controller.editTag(id);
        if (controller.state.tagEditingId === id) {
          root.querySelector<HTMLInputElement>("#tag-name")?.focus({ preventScroll: true });
        }
        break;
      case "cancel-tag-edit": {
        const tagId = controller.state.tagEditingId;
        controller.editTag(null);
        if (tagId !== null) {
          root
            .querySelector<HTMLButtonElement>(`[data-action="edit-tag"][data-id="${tagId}"]`)
            ?.focus({ preventScroll: true });
        }
        break;
      }
      case "delete-tag": {
        const { active, modal } = controller.state;
        const tag = active?.tags.find((entry) => entry.id === id);
        if (!tag || modal?.kind !== "tags") break;
        pendingButtonFocus = null;
        // WebKit does not focus buttons on pointer clicks. Keep the editor
        // mounted so cancelling also preserves the draft and scroll position.
        button.focus({ preventScroll: true });
        tagConfirmation = gui.confirm({
          title: t("「{name}」を削除しますか？項目からも外れます。", { name: tag.name }),
          confirmLabel: t("削除する"),
          danger: true,
          onConfirm() {
            if (controller.state.modal === modal) void controller.confirmTagDelete(id);
          },
        });
        break;
      }
      case "bulk-images":
        modalOpener = rememberButton(button);
        restoreModalFocus = false;
        controller.openBulkImages();
        break;
      case "check-search-settings":
        void controller.checkSearchSettings();
        break;
      case "start-bulk-images":
        void controller.runBulkImages();
        break;
      case "stop-bulk-images":
        controller.stopBulkImages();
        break;
      case "close-modal":
        controller.closeModal();
        break;
      case "local-image":
        void controller.changeImage("local");
        break;
      case "no-image":
        void controller.changeImage("none");
        break;
      case "choose-image": {
        const candidate = controller.state.candidates[Number(button.dataset.index)];
        if (candidate) void controller.changeImage(candidate);
        break;
      }
      case "test-search-connection":
        if (provider) void controller.testSearchConnection(provider);
        break;
      case "refresh-openai-models":
        void controller.refreshOpenAiModels();
        break;
      case "resume-image-search":
        controller.resumeImageSearch();
        break;
      case "connect-chatgpt":
        void controller.connectChatGpt();
        break;
      case "disconnect-chatgpt":
        void controller.disconnectChatGpt();
        break;
      case "chatgpt-usage":
        void controller.openChatGptUsage();
        break;
    }
  });
  root.addEventListener("keydown", (event) => {
    const target = event.target;
    if (
      target instanceof HTMLButtonElement &&
      target.matches(".list-link") &&
      (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
    ) {
      event.preventDefault();
      const bounds = target.getBoundingClientRect();
      openListActions(target, bounds.left, bounds.bottom);
      return;
    }
    const trigger = listActionsTrigger();
    if (trigger) {
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        closeListActions();
        trigger.focus({ preventScroll: true });
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const items = Array.from(root.querySelectorAll<HTMLButtonElement>("#list-actions button"));
        const index = items.findIndex((button) => button === document.activeElement);
        const step = event.key === "ArrowUp" ? -1 : 1;
        items[(index + step + items.length) % items.length]?.focus();
      }
      return;
    }
    if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || controller.state.modal)
      return;
    // A saved key is a placeholder. Deleting it cannot fire a native input event.
    if (
      target instanceof HTMLInputElement &&
      !target.value &&
      !target.disabled &&
      !event.isComposing &&
      (event.key === "Backspace" || event.key === "Delete")
    ) {
      const provider = searchProvider(target.dataset.storedKey);
      if (provider) {
        event.preventDefault();
        controller.editSearchSetting(provider, "");
      }
    }
    if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]"))
      return;
    const answer = answers.find((entry) => entry.key === event.key);
    if (answer && controller.state.view === "compare") {
      event.preventDefault();
      void controller.answer(answer.value);
    }
  });
  root.addEventListener(
    "error",
    (event) => {
      const target = event.target;
      if (target instanceof HTMLImageElement) {
        target.hidden = true;
        const fallback = target.nextElementSibling;
        if (fallback instanceof HTMLElement && fallback.classList.contains("image-fallback"))
          fallback.hidden = false;
      }
    },
    true,
  );
  render();
  if (appVersion) {
    void appVersion.then((value) => {
      if (value) {
        gui.version = value;
        version.hidden = false;
      }
      const state = controller.state;
      refreshUpdater = startUpdater(
        () =>
          state.busy ||
          state.modal !== null ||
          listActionsTrigger() !== null ||
          state.drafts.items.length > 0 ||
          state.testingProviders.length > 0 ||
          state.pendingSettings.size > 0 ||
          Object.keys(state.settingErrors).length > 0 ||
          !!document.querySelector(".gui-confirm[open], .gui-notice[open]"),
        { ...(value ? { gui } : {}), getLocale, translate: t, formatError: localizeUpdateError },
      );
      // Native dialog close events do not bubble.
      document.addEventListener("close", refreshAfterClose, true);
      window.addEventListener(
        "pagehide",
        () => document.removeEventListener("close", refreshAfterClose, true),
        { once: true },
      );
    });
  }
  return controller;
}
initializeLanguage();
document.documentElement.lang = getLocale();
const root = document.querySelector<HTMLElement>("#app");
if (root) {
  if (isTauri()) {
    const controller = mountApp(root, api);
    window.addEventListener("blur", () => void controller.flushSettings());
    void controller.initialize();
  } else
    root.innerHTML = `<main class="startup"><h1>Mizu Pairrank</h1><p>${t("デスクトップアプリで起動してください。")}</p><code>npm run tauri dev</code></main>`;
}
